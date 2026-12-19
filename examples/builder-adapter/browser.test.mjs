/**
 * The adapter in a real browser, across three real sites.
 *
 *   https://workspace.test  stands in for XRAY Workspace (frames the adapter, mints tokens)
 *   https://adapter.test     the adapter (this example)
 *   https://builder.test    stands in for a Base44 app (keeps its session in a cookie)
 *
 * Three different sites matter: a cookie set inside a frame on another site
 * is a third party cookie, and that is exactly where hosted builder apps can
 * break inside a workspace. The test runs Chromium with third party cookies
 * allowed and then blocked (Safari blocks them by default; Chrome lets users
 * block them).
 *
 *   node --test examples/builder-adapter/browser.test.mjs
 *
 * Needs `openssl` (for a throwaway certificate) and full Chromium
 * (`npx playwright install chromium`). To use another Chromium build, point
 * PLAYWRIGHT_CHROMIUM_EXECUTABLE at it; a headless shell build will not do.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import { mintExampleToken } from "../embedded-team-app/test-support.mjs";
import { createAdapterHandler } from "./adapter.mjs";
import { createBase44Connector } from "./connectors/base44.mjs";
import { createFakeBase44 } from "./stand-ins/fake-base44.mjs";

const SLUG = "builderadapter";
const EMBED_KEY = "adapter-embed-key-for-tests-not-a-secret";
const API_KEY = "adapter-service-api-key-for-tests-only";
const B44_KEY = "base44-api-key-for-tests-only";
const COMPANY = "org-0000aaaa1111bbbb";
const MEMBER = "member@example.com";

let chromium;
let browser;
let server;
const launchOptions = {
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  // Full Chromium, not the headless shell: the shell ignores the profile's
  // "Block third-party cookies" setting, which would make the blocked cases
  // pass or fail for the wrong reason. Install it with
  // `npx playwright install chromium` (not `--only-shell`).
  channel: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? undefined : "chromium",
  // Every *.test host is this machine, and nothing goes through a proxy.
  args: ["--no-proxy-server", "--proxy-bypass-list=*", "--host-resolver-rules=MAP *.test 127.0.0.1"],
  env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(https?|all|no)_proxy$/i.test(name))),
};
let certDir;
let port;
let fake;
const origin = (host) => `https://${host}:${port}`;

/** The Workspace's embed frame, as embedded-team-app's browser test models it. */
function workspacePage(adapterOrigin) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Workspace</title></head><body>
<iframe id="frame" title="App" sandbox="allow-scripts allow-forms allow-same-origin allow-popups"
        style="width:100%;height:600px;border:0" src="${adapterOrigin}/embed"></iframe>
<script>
  const token = new URLSearchParams(location.search).get("token");
  const frame = document.getElementById("frame");
  window.addEventListener("message", (event) => {
    if (event.origin !== ${JSON.stringify(adapterOrigin)}) return;
    if (event.data?.type !== "xray:embed:ready") return;
    frame.contentWindow.postMessage({ type: "xray:embed:token", token }, ${JSON.stringify(adapterOrigin)});
  });
</script></body></html>`;
}

/** What the Workspace's authorize callback answers for an active member. */
function authorizeAnswer(body) {
  const now = Date.now();
  return {
    data: {
      active: true,
      subject: { email: MEMBER, companyId: COMPANY },
      access: { orgRole: "MEMBER", deptSlugs: [], roleSlugs: [], permissions: [] },
      expiresAt: new Date(now + 60_000).toISOString(),
      asOf: new Date(now).toISOString(),
    },
    echo: typeof body,
  };
}

before(async () => {
  certDir = mkdtempSync(join(tmpdir(), "builder-adapter-"));
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=builder-adapter-test",
    "-keyout", join(certDir, "key.pem"), "-out", join(certDir, "cert.pem"),
    "-addext", "subjectAltName=DNS:workspace.test,DNS:adapter.test,DNS:builder.test,DNS:evil.test",
  ], { stdio: "ignore" });

  server = https.createServer({ key: readFileSync(join(certDir, "key.pem")), cert: readFileSync(join(certDir, "cert.pem")) });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;

  fake = createFakeBase44({ apiKey: B44_KEY, appId: "app123", publicOrigin: origin("builder.test") });

  // The adapter's server side calls: the Workspace callback and the Base44 API,
  // routed in process so no test reaches the network.
  const serverFetch = async (url, init) => {
    const u = new URL(url);
    if (u.hostname === "workspace.test" && u.pathname === `/api/v1/registry/${SLUG}/authorize`) {
      assert.equal(init.headers["X-Workspace-Api-Key"] ?? init.headers["x-workspace-api-key"], API_KEY);
      return new Response(JSON.stringify(authorizeAnswer(init.body)), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (u.hostname === "builder.test") {
      const answer = await fake.api(init.method, u.pathname, init.headers, init.body);
      return new Response(answer.body, { status: answer.status });
    }
    throw new Error(`unexpected server side fetch to ${u.hostname}`);
  };

  const adapter = createAdapterHandler({
    config: {
      slug: SLUG,
      embedKeys: [EMBED_KEY],
      workspaceOrigin: origin("workspace.test"),
      workspaceApiKey: API_KEY,
      authorizeTimeoutMs: 2_000,
      builderOrigin: origin("builder.test"),
      displayName: "Order tracker",
    },
    connector: createBase44Connector({
      apiBase: origin("builder.test"),
      appId: "app123",
      apiKey: B44_KEY,
      appOrigin: origin("builder.test"),
      fetchImpl: serverFetch,
    }),
    fetchImpl: serverFetch,
  });

  server.on("request", (req, res) => {
    const host = (req.headers.host ?? "").split(":")[0];
    if (host === "adapter.test") return adapter(req, res);
    if (host === "builder.test") return fake.handleApp(req, res);
    if (host === "workspace.test" || host === "evil.test") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(workspacePage(origin("adapter.test")));
    }
    res.writeHead(404);
    res.end();
  });

  ({ chromium } = await import("@playwright/test"));
  browser = await chromium.launch(launchOptions);
});

after(async () => {
  await browser?.close();
  await new Promise((r) => (server ? server.close(r) : r()));
  if (certDir) rmSync(certDir, { recursive: true, force: true });
});

const freshToken = () =>
  mintExampleToken(EMBED_KEY, { aud: SLUG, sub: MEMBER, companyId: COMPANY, scope: ["embed"] });

/**
 * Open the workspace page and report what the builder app shows: whether the
 * first page load was signed in, and whether a LATER request (what a click
 * would make) still carried the session.
 */
async function openApp({ blockThirdPartyCookies, host = "workspace.test" }) {
  let context;
  let profileDir;
  if (blockThirdPartyCookies) {
    // The browser's own "Block third-party cookies" setting, in a throwaway
    // profile. (DevTools' Network.setCookieControls was tried first: it does
    // not reach a frame nested two sites deep, so it let the cookie through.)
    profileDir = mkdtempSync(join(tmpdir(), "builder-adapter-profile-"));
    mkdirSync(join(profileDir, "Default"));
    writeFileSync(
      join(profileDir, "Default", "Preferences"),
      JSON.stringify({ profile: { cookie_controls_mode: 1, block_third_party_cookies: true } }),
    );
    context = await chromium.launchPersistentContext(profileDir, { ...launchOptions, ignoreHTTPSErrors: true });
  } else {
    context = await browser.newContext({ ignoreHTTPSErrors: true });
  }
  const page = await context.newPage();
  await page.goto(`${origin(host)}/?token=${freshToken()}`);
  const deadline = Date.now() + 8_000;
  let result = { firstLoad: null, laterRequest: null };
  while (Date.now() < deadline) {
    const app = page.frames().find((f) => f.url().startsWith(`${origin("builder.test")}/app`));
    if (app) {
      const later = await app.locator("#later").textContent().catch(() => null);
      if (later && later !== "checking…") {
        result = { firstLoad: await app.locator("#first").textContent(), laterRequest: later };
        break;
      }
    }
    await page.waitForTimeout(100);
  }
  const adapterStatus = await page
    .frames()
    .find((f) => f.url().startsWith(`${origin("adapter.test")}/embed`))
    ?.locator("#status")
    .textContent()
    .catch(() => null);
  await context.close();
  if (profileDir) rmSync(profileDir, { recursive: true, force: true });
  return { ...result, adapterStatus };
}

describe("a hosted builder app inside the workspace, through the adapter", () => {
  test("with third party cookies allowed, the member is signed in and stays signed in", async () => {
    fake.settings.cookieMode = "plain";
    fake.settings.frameAncestors = [origin("adapter.test"), origin("workspace.test")];
    const seen = await openApp({ blockThirdPartyCookies: false });
    assert.deepEqual([seen.firstLoad, seen.laterRequest], ["Signed in", `session:${MEMBER}`]);
  });

  test("with third party cookies blocked, a builder that uses an ordinary session cookie signs the member OUT", async () => {
    // This is the risk to test on every real builder, in Safari first.
    fake.settings.cookieMode = "plain";
    fake.settings.frameAncestors = [origin("adapter.test"), origin("workspace.test")];
    const seen = await openApp({ blockThirdPartyCookies: true });
    assert.deepEqual([seen.firstLoad, seen.laterRequest], ["Signed out", "session:none"]);
  });

  test("with third party cookies blocked, a builder that uses a partitioned cookie keeps the member signed in", async () => {
    fake.settings.cookieMode = "partitioned";
    fake.settings.frameAncestors = [origin("adapter.test"), origin("workspace.test")];
    const seen = await openApp({ blockThirdPartyCookies: true });
    assert.deepEqual([seen.firstLoad, seen.laterRequest], ["Signed in", `session:${MEMBER}`]);
  });

  test("the builder app must allow the workspace AND the adapter to frame it; the adapter alone is not enough", async () => {
    fake.settings.cookieMode = "plain";
    fake.settings.frameAncestors = [origin("adapter.test")];
    const before = fake.calls.whoami ?? 0;
    const seen = await openApp({ blockThirdPartyCookies: false });
    assert.equal(seen.laterRequest, null, "the browser should refuse to render the builder app");
    assert.equal(fake.calls.whoami ?? 0, before);
  });

  test("a site other than the workspace cannot frame the adapter, so it never gets a launch", async () => {
    fake.settings.frameAncestors = [origin("adapter.test"), origin("workspace.test")];
    const minted = fake.calls.embedUrls;
    const seen = await openApp({ blockThirdPartyCookies: false, host: "evil.test" });
    assert.equal(seen.laterRequest, null);
    assert.equal(fake.calls.embedUrls, minted);
  });
});
