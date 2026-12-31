/**
 * The connector contract, in one place. Read connectors/README.md first.
 *
 * A connector turns ONE verified, currently authorized Workspace member into
 * a sign-in to ONE builder app. That is all it does.
 *
 *   {
 *     name:      string                 // "base44"; lowercase, shown in audit events
 *     appOrigin: string                 // the builder app's origin; the adapter frames nothing else
 *     launch(access) -> Promise<LaunchAnswer>
 *     deprovision?(entry) -> Promise<{ ok: boolean, reason?: string }>
 *                                       // OPTIONAL: only for a builder that documents
 *                                       // removing a user. Base44 does not (yet).
 *   }
 *
 *   LaunchAnswer =
 *       { ok: true,  launchUrl, expiresInSeconds?, provision? }
 *     | { ok: false, reason, kind?, provision? }
 *
 *   launchUrl         on appOrigin, single use
 *   expiresInSeconds  how long the link lives, as the builder said (1..600)
 *   provision         { status: "created"|"exists", heldRole, wantedRole }:
 *                     what the builder now holds for this member, for the
 *                     provisioning ledger. Include it whenever you know it,
 *                     on success and on failure.
 *   kind              why it failed, when the member should read something
 *                     other than "could not sign you in":
 *                       rate_limited    429, "try again in a minute"
 *                       pending_access  the builder has the member's access
 *                                       request waiting for approval
 *                       role_change     the builder holds a role the member
 *                                       no longer has; fix it in the builder
 *                       operator        the app or the adapter's credentials
 *                                       are set up wrong; never retried
 *
 * `access` is the RECONCILED Workspace authorization from authorize.mjs
 * (`{ email, companyId, orgRole, isAdmin, … , expiresAtMs }`), never anything
 * the browser sent. The adapter calls `launch` only after the token verified
 * and the workspace said, just now, that this member may use the app.
 *
 * A connector must NEVER:
 *   - log, store or return anything but the launch URL it was given (the link
 *     is a credential in a URL), its lifetime and the provision report;
 *   - take an email, a role or an org from the request; it gets `access`;
 *   - follow, or hand back, a link on any origin but `appOrigin`;
 *   - succeed on a failure: timeouts, non-2xx, bodies of the wrong shape and
 *     redirects are all `{ ok: false }`.
 *
 * `reason` is for the audit log and must not contain the URL, the key or the
 * email.
 *
 * @typedef {{status: "created"|"exists", heldRole: string, wantedRole: string}} Provision
 * @typedef {{ok: true, launchUrl: string, expiresInSeconds?: number, provision?: Provision}
 *   | {ok: false, reason: string, kind?: "rate_limited"|"pending_access"|"role_change"|"operator", provision?: Provision}} LaunchAnswer
 */
/**
 * Identity providers whose sign in pages refuse to be framed (they send
 * X-Frame-Options: DENY or an equivalent CSP; secondary sources, 2026). A
 * builder app that redirects to one of these to sign in can only be signed in
 * BEFORE the frame loads, or in a top level window: never inside the frame.
 * Tenant-configurable providers (Okta, Auth0 and the like) are not listed:
 * whether they frame depends on each tenant's settings.
 */
export const IDENTITY_PROVIDER_HOSTS = Object.freeze([
  "accounts.google.com",
  "login.microsoftonline.com",
  "login.microsoft.com",
  "login.live.com",
  "login.windows.net",
  "appleid.apple.com",
  "github.com",
]);

/** True for a listed identity provider host or a subdomain of one. */
export function isIdentityProviderHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/\.$/, "");
  return IDENTITY_PROVIDER_HOSTS.some((idp) => host === idp || host.endsWith(`.${idp}`));
}

export const FAILURE_KINDS = Object.freeze(["rate_limited", "pending_access", "role_change", "operator"]);
const ROLE_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

/** A connector's provision report, or undefined if it is missing or off shape. */
function checkProvision(provision) {
  if (!provision || typeof provision !== "object") return undefined;
  const { status, heldRole, wantedRole } = provision;
  if (status !== "created" && status !== "exists") return undefined;
  if (typeof heldRole !== "string" || !ROLE_PATTERN.test(heldRole)) return undefined;
  if (typeof wantedRole !== "string" || !ROLE_PATTERN.test(wantedRole)) return undefined;
  return Object.freeze({ status, heldRole, wantedRole });
}
import { createBase44Connector } from "./base44.mjs";

/** The names a connector's `reason` may be built from: short, lowercase, no data. */
const REASON_PATTERN = /^[a-z0-9_]{1,64}$/;

/**
 * Throw at startup if `connector` does not keep the contract's static half,
 * or points at a different origin than the adapter frames.
 */
export function assertConnector(connector, builderOrigin) {
  if (!connector || typeof connector !== "object") throw new Error("connector: missing");
  if (typeof connector.name !== "string" || !/^[a-z0-9]{2,32}$/.test(connector.name)) {
    throw new Error("connector: name must be 2-32 lowercase letters or digits");
  }
  if (typeof connector.launch !== "function") throw new Error("connector: launch must be a function");
  if (connector.deprovision !== undefined && typeof connector.deprovision !== "function") {
    throw new Error("connector: deprovision, when given, must be a function");
  }
  let appOrigin;
  try {
    appOrigin = new URL(connector.appOrigin).origin;
  } catch {
    throw new Error("connector: appOrigin is not a URL");
  }
  if (appOrigin !== new URL(builderOrigin).origin) {
    throw new Error("adapter: the connector's app origin must be the configured builder origin");
  }
  return connector;
}

/**
 * Check a connector's ANSWER at runtime, so a buggy connector still fails
 * closed. Returns a normalized answer; anything off is a refusal.
 */
export function checkLaunchAnswer(answer, builderOrigin) {
  if (!answer || typeof answer !== "object") return { ok: false, reason: "connector_bad_answer" };
  if (answer.ok !== true) {
    const reason = typeof answer.reason === "string" && REASON_PATTERN.test(answer.reason)
      ? answer.reason
      : "connector_refused";
    const provision = checkProvision(answer.provision);
    return {
      ok: false,
      reason,
      ...(FAILURE_KINDS.includes(answer.kind) ? { kind: answer.kind } : {}),
      ...(provision ? { provision } : {}),
    };
  }
  if (typeof answer.launchUrl !== "string" || answer.launchUrl.length > 2048) {
    return { ok: false, reason: "connector_bad_answer" };
  }
  let url;
  try {
    url = new URL(answer.launchUrl);
  } catch {
    return { ok: false, reason: "connector_bad_answer" };
  }
  // Belt and braces with the connector's own check: the adapter never frames
  // a link on any origin but the one its CSP allows.
  if (url.origin !== new URL(builderOrigin).origin) return { ok: false, reason: "connector_foreign_origin" };
  const expires = answer.expiresInSeconds;
  if (expires !== undefined && !(Number.isInteger(expires) && expires >= 1 && expires <= 600)) {
    return { ok: false, reason: "connector_bad_answer" };
  }
  const provision = checkProvision(answer.provision);
  return {
    ok: true,
    launchUrl: url.href,
    ...(expires !== undefined ? { expiresInSeconds: expires } : {}),
    ...(provision ? { provision } : {}),
  };
}

/** Build the configured builder's connector from a parsed config (config.mjs). */
export function connectorFromConfig(config, { fetchImpl } = {}) {
  const builder = config.builder;
  if (builder?.name === "base44") {
    return createBase44Connector({
      apiBase: builder.apiBase,
      appId: builder.appId,
      apiKey: builder.apiKey,
      credential: builder.credential,
      workspaceId: builder.workspaceId,
      appOrigin: config.builderOrigin,
      target: builder.target,
      roles: builder.roles,
      fetchImpl,
    });
  }
  throw new Error(`adapter: no connector for builder ${String(builder?.name)}`);
}
