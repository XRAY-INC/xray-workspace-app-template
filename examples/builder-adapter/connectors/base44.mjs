/**
 * Base44 connector: signs a Workspace member into a Base44 app that the
 * adapter frames.
 *
 * Base44 documents a server side sign in for apps framed on another site
 * (docs read 2026-12-19:
 * https://docs.base44.com/developers/white-label/embed-the-app,
 * https://docs.base44.com/api-reference/provision-an-app-user,
 * https://docs.base44.com/api-reference/create-an-embed-sign-in-token):
 *
 *   1. POST /api/apps/{app_id}/users/provisions  { email, role }
 *        -> { status: "created" | "exists", email, role }
 *      For a user who already exists, `role` is the role they ALREADY HAD:
 *      provisioning never changes a role. A pending access request stays
 *      pending.
 *   2. POST /api/apps/{app_id}/embed-url  { email, target }
 *        -> { token, expires_in, embed_url }
 *      Single use; `expires_in` is read from the answer, never assumed.
 *
 * Provision runs before EVERY mint. Both paths are pinned in PATHS and in a
 * contract test: Base44 renamed `/embed-tokens` to `/embed-url` and the old
 * path is to stop working (changelog; not re-verified verbatim here).
 *
 * Credentials (both also send X-Active-Workspace-Id):
 *   personal_access_token  Authorization: Bearer <token>  (Builder plan and up)
 *   workspace_api_key      api_key: <key>                 (Enterprise)
 *
 * Errors come as { error: { code, message, details } }. The codes this file
 * acts on:
 *   privileged_user (403 on mint)  the app's owner, an editor, or a service
 *       account. Never retried: an operator error, flagged in the ledger.
 *   unknown_user (404 on mint)     the member's access request is pending in
 *       the app. They are told so.
 *   429                            rate limited (the docs say 60 embedded
 *       sign ins a minute in one place and 300 mint requests a minute in
 *       another; 120 provisions a minute).
 *   anything else                  a refusal; codes that mean the app is set
 *       up wrong (invalid_role, app_not_deployed, app_has_no_slug,
 *       multi_tenant_app, workspace_api_key_superagent_refused,
 *       workflow_project_has_no_app_users, not_available_in_region, and any
 *       401 or 403) are reported as operator errors.
 *
 * Roles. The member's role is decided from the RECONCILED Workspace role at
 * every launch. Because Base44 keeps an existing user's role:
 *   - same role held: sign in;
 *   - member role held, admin wanted (a promotion): sign in with the LOWER
 *     role and flag the ledger, so an operator raises it in the app;
 *   - anything else (a demotion, or a role this adapter does not know):
 *     refuse, flag the ledger. Never sign anyone in with more than they have.
 * No Base44 endpoint to remove a user or change a role was found; the
 * provisioning ledger (../ledger.mjs) is how those changes get done by hand.
 *
 * NOT YET CONFIRMED against the live API (no Base44 account was used):
 *   - the API host (`apiBase`; the config has no default on purpose);
 *   - the role names in a given app (`admin` and `user` by default);
 *   - how a framed Base44 session behaves when third party cookies are
 *     blocked (its SDK keeps tokens in local storage; untested in a frame);
 *   - how long a Base44 session lives once Workspace access ends: the adapter
 *     decides at every launch, but an open session is Base44's to end.
 *
 * Base44's docs also say an app that requires MFA cannot use embedded sign in.
 * Such an app answers with an error here and the adapter fails closed; turn
 * MFA off for the app, or use Base44's app SSO instead (connectors/README.md).
 * New Base44 apps refuse to be framed (`prevent_iframe_embedding` defaults to
 * true): set it false and allow the Workspace and adapter origins
 * (health-check.mjs checks this).
 *
 * Rules this file keeps, whatever the live API turns out to be:
 *   - The API key never leaves the server.
 *   - The email comes from the VERIFIED Workspace identity, never from the
 *     browser (Base44's docs say the same).
 *   - Every failure is a refusal: timeout, network error, non-2xx, a body
 *     that is not the documented shape, or an embed URL on any origin other
 *     than the app's own.
 */

/** The two Base44 paths this connector calls, relative to /api/apps/{app_id}. Pinned by a contract test. */
export const PATHS = Object.freeze({ provision: "/users/provisions", mint: "/embed-url" });
export const CREDENTIAL_TYPES = Object.freeze(["personal_access_token", "workspace_api_key"]);

/** Base44 error codes that mean the app or its credentials are set up wrong, not the member. */
const OPERATOR_CODES = new Set([
  "privileged_user",
  "invalid_role",
  "app_not_deployed",
  "app_has_no_slug",
  "multi_tenant_app",
  "workspace_api_key_superagent_refused",
  "workflow_project_has_no_app_users",
  "not_available_in_region",
]);
/** Longest sign in link lifetime this connector will believe, in seconds. */
const MAX_EXPIRES_IN = 600;
const CODE_PATTERN = /^[a-z][a-z0-9_]{0,47}$/;

const MAX_BODY_BYTES = 16 * 1024;

function refuse(reason, kind, provision) {
  return { ok: false, reason, ...(kind ? { kind } : {}), ...(provision ? { provision } : {}) };
}

/**
 * @param {{
 *   apiBase: string,        // e.g. "https://app.base44.com" (to confirm)
 *   appId: string,
 *   apiKey: string,         // personal access token or workspace API key
 *   credential: "personal_access_token" | "workspace_api_key",
 *   workspaceId: string,    // sent as X-Active-Workspace-Id
 *   appOrigin: string,      // the only origin an embed URL may point at
 *   target?: "live_site" | "latest_preview" | "live_preview",
 *   roles?: {admin: string, member: string},   // the Base44 role for a Workspace admin, and for everyone else
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 * }} options
 */
export function createBase44Connector(options) {
  const {
    apiBase,
    appId,
    apiKey,
    credential,
    workspaceId,
    appOrigin,
    target = "live_site",
    roles = { admin: "admin", member: "user" },
    fetchImpl = fetch,
    timeoutMs = 3_000,
  } = options;

  if (typeof appId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(appId)) throw new Error("base44: appId is malformed");
  if (typeof apiKey !== "string" || apiKey.length < 16) throw new Error("base44: apiKey is missing");
  if (!CREDENTIAL_TYPES.includes(credential)) throw new Error("base44: credential must be personal_access_token or workspace_api_key");
  if (typeof workspaceId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(workspaceId)) throw new Error("base44: workspaceId is required");
  for (const role of [roles?.admin, roles?.member]) {
    if (typeof role !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(role)) throw new Error("base44: a role name is malformed");
  }
  // The role comes from the RECONCILED Workspace role (authorize.mjs), never
  // from the token's advisory `orole` claim and never from the browser.
  const roleFor = (access) => (access.isAdmin === true ? roles.admin : roles.member);
  const base = new URL(apiBase);
  const allowedOrigin = new URL(appOrigin).origin;

  const headers = {
    ...(credential === "workspace_api_key" ? { api_key: apiKey } : { authorization: `Bearer ${apiKey}` }),
    "x-active-workspace-id": workspaceId,
    "content-type": "application/json",
    accept: "application/json",
  };

  /** Base44's error code, if the body is its documented envelope and the code is a plain name. */
  function errorCode(text) {
    try {
      const code = JSON.parse(text)?.error?.code;
      return typeof code === "string" && CODE_PATTERN.test(code) ? code : null;
    } catch {
      return null;
    }
  }

  async function post(path, body) {
    const url = new URL(path, base);
    if (url.origin !== base.origin) return refuse("escaped_api_origin");
    let response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return refuse("network");
    }
    // Base44 rate limits per app (see the header for the documented numbers).
    // A 429 is told apart so the member reads "try again in a minute".
    if (response.status === 429) return refuse("status_429", "rate_limited");
    let text;
    try {
      text = await response.text();
    } catch {
      return refuse("network");
    }
    if (Buffer.byteLength(text) > MAX_BODY_BYTES) return refuse("oversized");
    if (response.status < 200 || response.status > 299) {
      const code = errorCode(text);
      if (code === "unknown_user") return refuse(code, "pending_access");
      if ((code && OPERATOR_CODES.has(code)) || response.status === 401 || response.status === 403) {
        return refuse(code ?? `status_${response.status}`, "operator");
      }
      return refuse(code ?? `status_${response.status}`);
    }
    try {
      return { ok: true, json: text ? JSON.parse(text) : {} };
    } catch {
      return refuse("unparseable");
    }
  }

  return {
    name: "base44",
    appOrigin: allowedOrigin,
    /**
     * @param {{email: string, isAdmin: boolean}} access  from the reconciled
     *   Workspace authorization, never from the request
     * @returns {Promise<import("./connector.mjs").LaunchAnswer>}
     */
    async launch(access) {
      const appPath = `/api/apps/${encodeURIComponent(appId)}`;
      const wanted = roleFor(access);
      const provisioned = await post(`${appPath}${PATHS.provision}`, { email: access.email, role: wanted });
      if (!provisioned.ok) return refuse(`provision_${provisioned.reason}`, provisioned.kind);
      const { status, role: held } = provisioned.json ?? {};
      if ((status !== "created" && status !== "exists") || typeof held !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(held)) {
        return refuse("provision_shape");
      }
      // A user Base44 just created holds the role sent; anything else is not the documented API.
      if (status === "created" && held !== wanted) return refuse("provision_shape");
      const provision = { status, heldRole: held, wantedRole: wanted };
      const promotionPending = held === roles.member && wanted === roles.admin;
      if (held !== wanted && !promotionPending) return refuse("role_change_needs_builder", "role_change", provision);

      const minted = await post(`${appPath}${PATHS.mint}`, { email: access.email, target });
      if (!minted.ok) return refuse(`embed_url_${minted.reason}`, minted.kind, provision);

      const raw = minted.json?.embed_url;
      const expiresIn = minted.json?.expires_in;
      if (typeof raw !== "string" || raw.length > 2048) return refuse("embed_url_shape", undefined, provision);
      if (!Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > MAX_EXPIRES_IN) {
        return refuse("embed_url_expiry_shape", undefined, provision);
      }
      let launch;
      try {
        launch = new URL(raw);
      } catch {
        return refuse("embed_url_shape", undefined, provision);
      }
      // Never frame a URL the API chose for us on someone else's origin.
      if (launch.origin !== allowedOrigin) return refuse("embed_url_foreign_origin", undefined, provision);
      return { ok: true, launchUrl: launch.href, expiresInSeconds: expiresIn, provision };
    },
  };
}
