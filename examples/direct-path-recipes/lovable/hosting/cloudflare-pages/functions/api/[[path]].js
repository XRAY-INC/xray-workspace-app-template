/**
 * Cloudflare Pages Function: forwards /api/* on THIS origin to the Supabase
 * edge function, because a Pages `_redirects` rule cannot proxy to another
 * host. Copy to `functions/api/[[path]].js` at the root of the Pages project.
 *
 * Set one environment variable on the Pages project (not a secret: it is
 * the project's public URL):
 *   SUPABASE_FUNCTIONS_ORIGIN = https://YOUR-PROJECT-REF.supabase.co
 *
 * It forwards the method, the headers and the body unchanged, and never
 * follows a redirect (the contract routes must never redirect). It logs
 * nothing: the headers carry the Workspace key and the member's token.
 */
/** Bigger than any request this app's page sends. */
const MAX_BODY_BYTES = 64 * 1024;

export function upstreamUrl(requestUrl, functionsOrigin) {
  const origin = new URL(functionsOrigin);
  if (origin.protocol !== "https:" || origin.origin !== functionsOrigin.replace(/\/$/, "")) {
    throw new Error("SUPABASE_FUNCTIONS_ORIGIN must be exactly an https origin");
  }
  const incoming = new URL(requestUrl);
  return new URL(`/functions/v1/workspace${incoming.pathname}${incoming.search}`, origin.origin);
}

export async function onRequest({ request, env, fetchImpl = fetch }) {
  let target;
  try {
    target = upstreamUrl(request.url, env.SUPABASE_FUNCTIONS_ORIGIN ?? "");
  } catch {
    return new Response(JSON.stringify({ error: { code: "NOT_CONFIGURED", message: "The app's server is not configured." } }), {
      status: 503,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  }
  const init = { method: request.method, headers: request.headers, redirect: "manual" };
  if (request.method !== "GET" && request.method !== "HEAD") {
    // The app's request bodies are small; buffer them so any runtime can forward them.
    const body = await request.arrayBuffer();
    if (body.byteLength > MAX_BODY_BYTES) {
      return new Response(JSON.stringify({ error: { code: "PAYLOAD_TOO_LARGE", message: "That request is too large." } }), {
        status: 413,
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
      });
    }
    init.body = body;
  }
  return fetchImpl(target.toString(), init);
}
