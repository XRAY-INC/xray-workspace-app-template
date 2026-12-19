/**
 * TEST ONLY. A stand-in for Base44: its two documented server side calls and
 * a tiny "app" that keeps a session in a cookie, the way a hosted builder app
 * does. It is not Base44 and proves nothing about Base44 itself; it lets the
 * adapter's own behaviour be tested in a real browser.
 *
 * Switches that model what a real builder might do:
 *   cookieMode:       "plain" (SameSite=None) or "partitioned" (adds Partitioned)
 *   frameAncestors:   the origins the app's CSP lets frame it
 *   provisionRole:    "update" (an existing user gets the role sent) or
 *                     "keep" (an existing user keeps the role they had; the
 *                     answer names the role actually held). Base44's docs
 *                     call provisioning idempotent and say no more, so
 *                     "keep" is the case the connector has to survive.
 */
import { randomBytes } from "node:crypto";

export function createFakeBase44({ apiKey, workspaceId, appId, publicOrigin, cookieMode = "plain", frameAncestors = [], now = Date.now }) {
  const users = new Map();
  const launchTokens = new Map();
  const sessions = new Map();
  const calls = { provisions: 0, embedUrls: 0, logins: 0, refusedLogins: 0 };
  const settings = { cookieMode, frameAncestors, provisionRole: "update" };

  function authorized(headers) {
    return headers.authorization === `Bearer ${apiKey}` && (!workspaceId || headers["x-active-workspace-id"] === workspaceId);
  }

  /** The API, callable in process (the adapter's server side fetch is routed here in tests). */
  async function api(method, path, headers, body) {
    const json = (status, value) => ({ status, body: JSON.stringify(value) });
    if (method !== "POST") return json(405, { error: "method" });
    if (!authorized(headers)) return json(401, { error: "unauthorized" });
    const parsed = body ? JSON.parse(body) : {};
    if (path === `/api/apps/${appId}/users/provisions`) {
      calls.provisions += 1;
      if (typeof parsed.email !== "string" || !parsed.email.includes("@")) return json(400, { error: "email" });
      const existing = users.get(parsed.email);
      if (existing && settings.provisionRole === "keep") return json(200, { email: parsed.email, role: existing.role });
      users.set(parsed.email, { role: parsed.role });
      return json(200, { email: parsed.email, role: parsed.role });
    }
    if (path === `/api/apps/${appId}/embed-url`) {
      calls.embedUrls += 1;
      if (!users.has(parsed.email)) return json(404, { error: "not provisioned" });
      const token = randomBytes(18).toString("base64url");
      launchTokens.set(token, { email: parsed.email, expiresAt: now() + 60_000 });
      return json(200, { embed_url: `${publicOrigin}/embed-login?token=${token}` });
    }
    return json(404, { error: "not found" });
  }

  function cookieFrom(req) {
    const match = /(?:^|;\s*)b44session=([A-Za-z0-9_-]+)/.exec(req.headers.cookie ?? "");
    return match ? sessions.get(match[1]) : undefined;
  }

  function appCsp() {
    return `default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors ${settings.frameAncestors.join(" ") || "'none'"}`;
  }

  /** The "app", served over https by the test. */
  function handleApp(req, res) {
    const url = new URL(req.url, publicOrigin);
    if (url.pathname === "/embed-login") {
      const token = url.searchParams.get("token") ?? "";
      const entry = launchTokens.get(token);
      launchTokens.delete(token); // works once
      if (!entry || entry.expiresAt <= now()) {
        calls.refusedLogins += 1;
        res.writeHead(302, { location: "/app", "cache-control": "no-store" });
        return res.end();
      }
      calls.logins += 1;
      const sid = randomBytes(18).toString("base64url");
      sessions.set(sid, entry.email);
      const partitioned = settings.cookieMode === "partitioned" ? "; Partitioned" : "";
      res.writeHead(302, {
        location: "/app",
        "set-cookie": `b44session=${sid}; Path=/; Secure; HttpOnly; SameSite=None${partitioned}`,
        "cache-control": "no-store",
      });
      return res.end();
    }
    if (url.pathname === "/app") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": appCsp(), "cache-control": "no-store" });
      return res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Builder app</title>
<script type="module" src="/app/check.mjs"></script></head>
<body><h1 id="first">${cookieFrom(req) ? "Signed in" : "Signed out"}</h1><p id="later">checking…</p></body></html>`);
    }
    if (url.pathname === "/app/check.mjs") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      // A later request, as a click in the app would make. This is what breaks
      // when the browser refuses to keep the session cookie.
      return res.end(`fetch("/app/whoami").then(r => r.text()).then(t => { document.getElementById("later").textContent = t; document.title = t; });`);
    }
    // ── the cookie probe (test only) ─────────────────────────────────────
    // Sets an ordinary third party cookie, then asks for it back on a second
    // request. The browser test runs this BEFORE each scenario so that a
    // "cookies blocked" case cannot pass because blocking silently did not
    // take effect (it once did not: see browser.test.mjs).
    if (url.pathname === "/probe/set") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": appCsp(),
        "set-cookie": "b44probe=1; Path=/; Secure; SameSite=None",
        "cache-control": "no-store",
      });
      return res.end(`<!doctype html><html><head><meta charset="utf-8"><title>probe</title>
<script type="module" src="/probe/check.mjs"></script></head><body><p id="probe">checking…</p></body></html>`);
    }
    if (url.pathname === "/probe/check.mjs") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      return res.end(`fetch("/probe/read").then(r => r.text()).then(t => { document.getElementById("probe").textContent = t; });`);
    }
    if (url.pathname === "/probe/read") {
      const sent = /(?:^|;\s*)b44probe=1(?:;|$)/.test(req.headers.cookie ?? "");
      res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
      return res.end(sent ? "cookie:kept" : "cookie:dropped");
    }
    if (url.pathname === "/app/whoami") {
      calls.whoami = (calls.whoami ?? 0) + 1;
      const email = cookieFrom(req);
      res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
      return res.end(email ? `session:${email}` : "session:none");
    }
    res.writeHead(404);
    res.end();
  }

  return { api, handleApp, calls, settings };
}
