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
 * build this): the API host, the exact role names, and any field beyond
 * `email`, `role`, `target` and `embed_url`. Everything a live test needs to
 * check is listed in ../README.md, "What the stand-in assumes".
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

function refuse(reason) {
  return { ok: false, reason };
}

/**
 * @param {{
 *   apiBase: string,        // e.g. "https://app.base44.com" (to confirm)
 *   appId: string,
 *   apiKey: string,         // personal access token or workspace API key
 *   workspaceId?: string,   // sent as X-Active-Workspace-Id when given
 *   appOrigin: string,      // the only origin an embed URL may point at
 *   target?: "live_site" | "latest_preview" | "live_preview",
 *   roleFor?: (access: {isAdmin: boolean}) => string,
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
    roleFor = (access) => (access.isAdmin ? "admin" : "user"),
    fetchImpl = fetch,
    timeoutMs = 3_000,
  } = options;

  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(appId))) throw new Error("base44: appId is malformed");
  if (typeof apiKey !== "string" || apiKey.length < 16) throw new Error("base44: apiKey is missing");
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
      const provisioned = await post(`${appPath}/users/provisions`, {
        email: access.email,
        role: roleFor(access),
      });
      if (!provisioned.ok) return refuse(`provision_${provisioned.reason}`);

      const minted = await post(`${appPath}/embed-url`, { email: access.email, target });
      if (!minted.ok) return refuse(`embed_url_${minted.reason}`);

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
