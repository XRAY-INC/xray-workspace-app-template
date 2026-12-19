/**
 * Base44 connector: signs a Workspace member into a Base44 app that the
 * adapter frames.
 *
 * Base44 documents a server side sign in for apps framed on another site
 * (https://docs.base44.com/developers/white-label/embed-the-app.md, read
 * 2026-12-19):
 *
 *   1. POST /api/apps/{app_id}/users/provisions  { email, role }   idempotent
 *   2. POST /api/apps/{app_id}/embed-url         { email, target } -> { embed_url }
 *
 * The embed URL carries a token that lasts 60 seconds and works once, so the
 * adapter mints a new one every time the frame loads.
 *
 * NOT YET CONFIRMED against the live API (no Base44 account was used to
 * build this). Every assumption a live test has to check:
 *   - the API host (`apiBase`; the config has no default on purpose);
 *   - the role names (`admin` and `user` by default; both configurable,
 *     ADAPTER_BASE44_ADMIN_ROLE and ADAPTER_BASE44_MEMBER_ROLE);
 *   - any field beyond `email`, `role`, `target` and `embed_url`;
 *   - that `429` is how the documented limit (60 embedded sign ins per minute
 *     per app) is answered;
 *   - which plan the workspace API keys need;
 *   - whether the app's session cookie is `Partitioned` (see ../README.md:
 *     without it, a member with third party cookies blocked looks signed out);
 *   - whether provisioning an EXISTING user changes their role, and whether
 *     the answer names the role held (`role`). If it names one that is not
 *     the role sent, the launch is refused (`provision_role_not_applied`);
 *   - how long a Base44 session lives. The adapter decides at every launch,
 *     but a session already open in the app is Base44's to end: losing
 *     Workspace access does not sign anyone out of the builder app.
 *
 * Base44's docs also say an app that requires MFA cannot use embedded sign in.
 * Such an app answers with an error here and the adapter fails closed; turn
 * MFA off for the app, or use Base44's app SSO instead (connectors/README.md).
 *
 * Rules this file keeps, whatever the live API turns out to be:
 *   - The API key never leaves the server.
 *   - The email comes from the VERIFIED Workspace identity, never from the
 *     browser (Base44's docs say the same).
 *   - Every failure is a refusal: timeout, network error, non-2xx, a body
 *     that is not the documented shape, or an embed URL on any origin other
 *     than the app's own.
 */

const MAX_BODY_BYTES = 16 * 1024;

function refuse(reason, kind) {
  return kind ? { ok: false, reason, kind } : { ok: false, reason };
}

/**
 * @param {{
 *   apiBase: string,        // e.g. "https://app.base44.com" (to confirm)
 *   appId: string,
 *   apiKey: string,         // personal access token or workspace API key
 *   workspaceId?: string,   // sent as X-Active-Workspace-Id when given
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
    workspaceId,
    appOrigin,
    target = "live_site",
    roles = { admin: "admin", member: "user" },
    fetchImpl = fetch,
    timeoutMs = 3_000,
  } = options;

  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(appId))) throw new Error("base44: appId is malformed");
  if (typeof apiKey !== "string" || apiKey.length < 16) throw new Error("base44: apiKey is missing");
  for (const role of [roles?.admin, roles?.member]) {
    if (typeof role !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(role)) throw new Error("base44: a role name is malformed");
  }
  // The role comes from the RECONCILED Workspace role (authorize.mjs), never
  // from the token's advisory `orole` claim and never from the browser.
  const roleFor = (access) => (access.isAdmin === true ? roles.admin : roles.member);
  const base = new URL(apiBase);
  const allowedOrigin = new URL(appOrigin).origin;

  const headers = {
    authorization: `Bearer ${apiKey}`,
    "content-type": "application/json",
    accept: "application/json",
    ...(workspaceId ? { "x-active-workspace-id": workspaceId } : {}),
  };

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
    // Base44 documents 60 embedded sign ins per minute per app. A 429 is told
    // apart so the member reads "try again in a minute", not "broken".
    if (response.status === 429) return refuse("status_429", "rate_limited");
    if (response.status < 200 || response.status > 299) return refuse(`status_${response.status}`);
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_BODY_BYTES) return refuse("oversized");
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
     * @returns {Promise<{ok: true, launchUrl: string} | {ok: false, reason: string}>}
     */
    async launch(access) {
      const appPath = `/api/apps/${encodeURIComponent(appId)}`;
      const role = roleFor(access);
      const provisioned = await post(`${appPath}/users/provisions`, { email: access.email, role });
      if (!provisioned.ok) return refuse(`provision_${provisioned.reason}`, provisioned.kind);
      // The role must follow the member's CURRENT Workspace role, demotions
      // included. Base44's docs call provisioning idempotent without saying
      // whether that updates an existing user's role. When the answer names
      // the role held and it is not the one sent (a demoted admin who is still
      // an admin in the app), refuse rather than sign them in with more than
      // they now have. An answer that names no role proves nothing either way:
      // a live test has to settle it (README, "Not proven yet").
      const held = provisioned.json?.role;
      if (typeof held === "string" && held !== role) return refuse("provision_role_not_applied");

      const minted = await post(`${appPath}/embed-url`, { email: access.email, target });
      if (!minted.ok) return refuse(`embed_url_${minted.reason}`, minted.kind);

      const raw = minted.json?.embed_url;
      if (typeof raw !== "string" || raw.length > 2048) return refuse("embed_url_shape");
      let launch;
      try {
        launch = new URL(raw);
      } catch {
        return refuse("embed_url_shape");
      }
      // Never frame a URL the API chose for us on someone else's origin.
      if (launch.origin !== allowedOrigin) return refuse("embed_url_foreign_origin");
      return { ok: true, launchUrl: launch.href };
    },
  };
}
