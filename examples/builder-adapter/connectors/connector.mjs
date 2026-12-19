/**
 * The connector contract, in one place. Read connectors/README.md first.
 *
 * A connector turns ONE verified, currently authorized Workspace member into
 * a sign-in to ONE builder app. That is all it does.
 *
 *   {
 *     name:      string                 // "base44"; lowercase, shown in audit events
 *     appOrigin: string                 // the builder app's origin; the adapter frames nothing else
 *     launch(access) -> Promise<
 *         { ok: true,  launchUrl: string }                       // on appOrigin, single use
 *       | { ok: false, reason: string, kind?: "rate_limited" }   // every failure; fail closed
 *     >
 *   }
 *
 * `access` is the RECONCILED Workspace authorization from authorize.mjs
 * (`{ email, companyId, orgRole, isAdmin, … , expiresAtMs }`), never anything
 * the browser sent. The adapter calls `launch` only after the token verified
 * and the workspace said, just now, that this member may use the app.
 *
 * A connector must NEVER:
 *   - log, store or return anything but the launch URL it was given (the link
 *     is a credential in a URL);
 *   - take an email, a role or an org from the request; it gets `access`;
 *   - follow, or hand back, a link on any origin but `appOrigin`;
 *   - succeed on a failure: timeouts, non-2xx, bodies of the wrong shape and
 *     redirects are all `{ ok: false }`.
 *
 * `reason` is for the audit log and must not contain the URL, the key or the
 * email. `kind: "rate_limited"` tells the adapter to answer 429 and the page to
 * say "too many sign ins, try again in a minute" instead of a generic failure.
 */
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
    return answer.kind === "rate_limited" ? { ok: false, reason, kind: "rate_limited" } : { ok: false, reason };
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
  return { ok: true, launchUrl: url.href };
}

/** Build the configured builder's connector from a parsed config (config.mjs). */
export function connectorFromConfig(config, { fetchImpl } = {}) {
  const builder = config.builder;
  if (builder?.name === "base44") {
    return createBase44Connector({
      apiBase: builder.apiBase,
      appId: builder.appId,
      apiKey: builder.apiKey,
      workspaceId: builder.workspaceId,
      appOrigin: config.builderOrigin,
      target: builder.target,
      roles: builder.roles,
      fetchImpl,
    });
  }
  throw new Error(`adapter: no connector for builder ${String(builder?.name)}`);
}
