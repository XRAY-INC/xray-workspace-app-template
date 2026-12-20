/**
 * The adapter in a real browser, across three real sites.
 *
 *   https://workspace.test  stands in for XRAY Workspace (frames the adapter, mints tokens)
 *   https://adapter.test    the adapter (this example)
 *   https://builder.test    stands in for a Base44 app (keeps its session in a cookie)
 *
 * Three different sites matter: a cookie set inside a frame on another site
 * is a third party cookie, and that is exactly where hosted builder apps can
 * break inside a workspace.
 *
 *   npm run test:adapter:browser          # full Chromium, cookies allowed and blocked
 *   npm run test:adapter:browser:webkit   # Playwright WebKit (NOT Safari; see README)
 *
 * Needs `openssl` (for a throwaway certificate) and the browser:
 * `npx playwright install chromium` (full Chromium, not `--only-shell`) or
 * `npx playwright install webkit`. To use another Chromium build, point
 * PLAYWRIGHT_CHROMIUM_EXECUTABLE at it; a headless shell build will not do.
 *
 * HONESTY RULE. Every scenario first runs a cookie probe in the same browser
 * context: a frame on builder.test sets an ordinary third party cookie and
 * asks for it back. A scenario that expects cookies blocked fails loudly if
 * the probe says they were kept, and the other way round, so no scenario can
 * pass because the blocking mechanism quietly did not take effect. (It once
 * did not: DevTools' Network.setCookieControls never reached a frame nested
 * two sites deep, and the blocked cases passed for the wrong reason.)
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import { mintExampleToken } from "../embedded-team-app/test-support.mjs";
import { createAdapterHandler } from "./adapter.mjs";
import { createBase44Connector } from "./connectors/base44.mjs";
import { createFakeBase44 } from "./stand-ins/fake-base44.mjs";

const BROWSER = process.env.ADAPTER_BROWSER === "webkit" ? "webkit" : "chromium";
const SLUG = "builderadapter";
const EMBED_KEY = "adapter-embed-key-for-tests-not-a-secret";
const API_KEY = "adapter-service-api-key-for-tests-only";
const SIGNING_KEY = "adapter-registry-signing-key-for-tests-only";
const B44_KEY = "base44-api-key-for-tests-only-not-real";
const COMPANY = "org-0000aaaa1111bbbb";
const MEMBER = "member@example.com";
const HOSTS = ["workspace.test", "adapter.test", "builder.test", "evil.test"];

let playwright;
let browser;
let server;
let proxy;
/** Every socket a CONNECT tunnel opened, so teardown can end them (see after()). */
const tunnels = new Set();
let certDir;
let port;
let fake;
const origin = (host) => `https://${host}:${port}`;

/**
 * How each browser reaches the *.test sites on this machine, bypassing any
 * proxy the environment sets.
 *   Chromium: a host resolver rule maps *.test to loopback.
 *   WebKit has no such switch, so it is pointed at a tiny CONNECT proxy, run
 *   below, that sends every *.test tunnel to the local HTTPS server.
 */
function launchOptions() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(https?|all|no)_proxy$/i.test(name)));
  if (BROWSER === "webkit") return { env, proxy: { server: `http://127.0.0.1:${proxy.address().port}` } };
  return {
    env,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    // Full Chromium, not the headless shell: the shell ignores the profile's
    // "Block third-party cookies" setting.
    channel: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? undefined : "chromium",
    args: ["--no-proxy-server", "--proxy-bypass-list=*", "--host-resolver-rules=MAP *.test 127.0.0.1"],
  };
}

/** The Workspace's embed frame, as embedded-team-app's browser test models it. */
function workspacePage(src) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Workspace</title></head><body>
<iframe id="frame" title="App" sandbox="allow-scripts allow-forms allow-same-origin allow-popups"
        style="width:100%;height:600px;border:0" src="${src}"></iframe>
<script>
  const token = new URLSearchParams(location.search).get("token");
  const frame = document.getElementById("frame");
  const adapter = ${JSON.stringify(origin("adapter.test"))};
  window.addEventListener("message", (event) => {
    if (event.origin !== adapter) return;
    if (event.data?.type !== "xray:embed:ready") return;
    frame.contentWindow.postMessage({ type: "xray:embed:token", token }, adapter);
  });
</script></body></html>`;
}

/** What the Workspace's authorize callback answers for an active member. */
function authorizeAnswer() {
  const now = Date.now();
  return {
    data: {
      active: true,
      subject: { email: MEMBER, companyId: COMPANY },
      access: { orgRole: "MEMBER", deptSlugs: [], roleSlugs: [], permissions: [] },
      expiresAt: new Date(now + 60_000).toISOString(),
      asOf: new Date(now).toISOString(),
    },
  };
}

before(async () => {
  certDir = mkdtempSync(join(tmpdir(), "builder-adapter-"));
  execFileSync(
    "openssl",
    [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=builder-adapter-test",
      "-keyout", join(certDir, "key.pem"), "-out", join(certDir, "cert.pem"),
      "-addext", `subjectAltName=${HOSTS.map((h) => `DNS:${h}`).join(",")}`,
    ],
    { stdio: "ignore" },
  );

  server = https.createServer({ key: readFileSync(join(certDir, "key.pem")), cert: readFileSync(join(certDir, "cert.pem")) });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;

  // The CONNECT proxy WebKit uses. It tunnels *.test to the local server and
  // nothing else, so no test can reach the network through it.
  proxy = http.createServer((req, res) => {
    res.writeHead(403);
    res.end();
  });
  proxy.on("connect", (req, socket, head) => {
    const [host] = String(req.url).split(":");
    if (!HOSTS.includes(host)) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const upstream = net.connect(port, "127.0.0.1", () => {
      for (const s of [socket, upstream]) {
        tunnels.add(s);
        s.on("close", () => tunnels.delete(s));
      }
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));

  fake = createFakeBase44({ apiKey: B44_KEY, workspaceId: "ws_tests_only", appId: "app123", publicOrigin: origin("builder.test") });

  // The adapter's server side calls, routed in process so no test reaches the network.
  const serverFetch = async (url, init) => {
    const u = new URL(url);
    if (u.hostname === "workspace.test" && u.pathname === `/api/v1/registry/${SLUG}/authorize`) {
      assert.equal(init.headers["X-Workspace-Api-Key"] ?? init.headers["x-workspace-api-key"], API_KEY);
      return new Response(JSON.stringify(authorizeAnswer()), { status: 200, headers: { "content-type": "application/json" } });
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
      displayName: "Order tracker",
      embedKeys: [EMBED_KEY],
      workspaceOrigin: origin("workspace.test"),
      workspaceApiKey: API_KEY,
      signingKeys: [SIGNING_KEY],
      authorizeTimeoutMs: 2_000,
      builderOrigin: origin("builder.test"),
    },
    connector: createBase44Connector({
      apiBase: origin("builder.test"),
      appId: "app123",
      apiKey: B44_KEY,
      credential: "personal_access_token",
      workspaceId: "ws_tests_only",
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
      const path = new URL(req.url, "https://x.invalid").pathname;
      const src = path === "/probe" ? `${origin("builder.test")}/probe/set` : `${origin("adapter.test")}/embed`;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(workspacePage(src));
    }
    res.writeHead(404);
    res.end();
  });

  playwright = await import("@playwright/test");
  browser = await playwright[BROWSER].launch(launchOptions());
});

after(async () => {
  // Teardown must end, or the process never exits. On Linux, WebKit leaves
  // its CONNECT tunnels open after the browser closes, and `close()` on a
  // server waits for every connection to end: in CI the job ran for hours
  // after every test had passed. So: a bounded browser close, then end every
  // tunnel and every keep alive connection before closing the servers.
  await Promise.race([browser?.close(), new Promise((r) => setTimeout(r, 15_000).unref())]);
  for (const socket of tunnels) socket.destroy();
  proxy?.closeAllConnections?.();
  server?.closeAllConnections?.();
  await new Promise((r) => (proxy ? proxy.close(r) : r()));
  await new Promise((r) => (server ? server.close(r) : r()));
  if (certDir) rmSync(certDir, { recursive: true, force: true });
});

const freshToken = () => mintExampleToken(EMBED_KEY, { aud: SLUG, sub: MEMBER, companyId: COMPANY, scope: ["embed"] });

/** Poll a frame on `frameOrigin` for `selector` until its text is no longer `pending`. */
async function readFrame(page, frameOrigin, pathPrefix, selector, pending = "checking…", ms = 8_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const frame = page.frames().find((f) => f.url().startsWith(`${frameOrigin}${pathPrefix}`));
    if (frame) {
      const text = await frame.locator(selector).textContent().catch(() => null);
      if (text && text !== pending) return { frame, text };
    }
    await page.waitForTimeout(100);
  }
  return { frame: null, text: null };
}

/**
 * A browser context in the requested cookie mode.
 *   "allowed": Chromium's default profile.
 *   "blocked": Chromium's own "Block third-party cookies" profile setting, in
 *              a throwaway profile (the only mechanism that reaches a frame
 *              two sites deep).
 *   "default": whatever the browser does out of the box (the WebKit run).
 */
async function openContext(cookies) {
  if (cookies === "blocked") {
    const profileDir = mkdtempSync(join(tmpdir(), "builder-adapter-profile-"));
    mkdirSync(join(profileDir, "Default"));
    writeFileSync(
      join(profileDir, "Default", "Preferences"),
      JSON.stringify({ profile: { cookie_controls_mode: 1, block_third_party_cookies: true } }),
    );
    const context = await playwright.chromium.launchPersistentContext(profileDir, { ...launchOptions(), ignoreHTTPSErrors: true });
    return { context, done: () => rmSync(profileDir, { recursive: true, force: true }) };
  }
  return { context: await browser.newContext({ ignoreHTTPSErrors: true }), done: () => {} };
}

/** The cookie probe: does an ordinary third party cookie come back in this context? */
async function probeThirdPartyCookies(context) {
  const saved = [...fake.settings.frameAncestors];
  fake.settings.frameAncestors = [origin("workspace.test")];
  const page = await context.newPage();
  await page.goto(`${origin("workspace.test")}/probe`);
  const { text } = await readFrame(page, origin("builder.test"), "/probe/set", "#probe");
  await page.close();
  fake.settings.frameAncestors = saved;
  if (text !== "cookie:kept" && text !== "cookie:dropped") throw new Error(`the cookie probe did not answer (${text})`);
  return text === "cookie:kept" ? "kept" : "dropped";
}

/**
 * Click the adapter's "Open in a new window" and report what the builder app
 * shows in that top level window, and whether it can reach back through
 * window.opener (it must not).
 */
async function openInNewWindow(context, page) {
  const adapterFrame = page.frames().find((f) => f.url().startsWith(`${origin("adapter.test")}/embed`));
  if (!adapterFrame) return null;
  const [opened] = await Promise.all([
    context.waitForEvent("page", { timeout: 8_000 }),
    adapterFrame.locator("#open-window").click(),
  ]);
  try {
    await opened.waitForURL(`${origin("builder.test")}/app`, { timeout: 8_000 });
  } catch (error) {
    const status = await adapterFrame.locator("#status").textContent().catch(() => "?");
    throw new Error(`the new window stayed at ${opened.url()}; adapter status: ${status}`, { cause: error });
  }
  const deadline = Date.now() + 8_000;
  let later = null;
  while (Date.now() < deadline) {
    later = await opened.locator("#later").textContent().catch(() => null);
    if (later && later !== "checking…") break;
    await opened.waitForTimeout(100);
  }
  const firstLoad = await opened.locator("#first").textContent();
  const openerCut = await opened.evaluate(() => window.opener === null);
  return { firstLoad, laterRequest: later, openerCut };
}

/**
 * Open the workspace page and report what the builder app shows: whether the
 * first page load was signed in, and whether a LATER request (what a click
 * would make) still carried the session. `expectProbe` is the cookie probe's
 * required answer in this context; anything else stops the test.
 */
async function openApp({ cookies, expectProbe, host = "workspace.test", popup = false }) {
  const { context, done } = await openContext(cookies);
  try {
    const probe = await probeThirdPartyCookies(context);
    if (expectProbe && probe !== expectProbe) {
      throw new Error(
        `cookie probe said third party cookies were ${probe}, but this scenario needs them ${expectProbe}: ` +
          "the blocking mechanism did not take effect, so the result would mean nothing",
      );
    }
    const page = await context.newPage();
    await page.goto(`${origin(host)}/?token=${freshToken()}`);
    const { frame, text: later } = await readFrame(page, origin("builder.test"), "/app", "#later");
    const firstLoad = frame ? await frame.locator("#first").textContent() : null;
    const adapterStatus = await page
      .frames()
      .find((f) => f.url().startsWith(`${origin("adapter.test")}/embed`))
      ?.locator("#status")
      .textContent()
      .catch(() => null);
    let inWindow = null;
    if (popup) inWindow = await openInNewWindow(context, page);
    return { probe, firstLoad, laterRequest: later, adapterStatus, inWindow };
  } finally {
    await context.close();
    done();
  }
}

const bothFramers = () => [origin("adapter.test"), origin("workspace.test")];

describe(`a hosted builder app inside the workspace, through the adapter (${BROWSER})`, { skip: BROWSER !== "chromium" }, () => {
  test("with third party cookies allowed, the member is signed in and stays signed in", async () => {
    fake.settings.cookieMode = "plain";
    fake.settings.frameAncestors = bothFramers();
    const seen = await openApp({ cookies: "allowed", expectProbe: "kept" });
    assert.deepEqual([seen.firstLoad, seen.laterRequest], ["Signed in", `session:${MEMBER}`]);
  });

  test("with third party cookies blocked, a builder that uses an ordinary session cookie signs the member OUT", async () => {
    // This is the risk to test on every real builder, in Safari first.
    fake.settings.cookieMode = "plain";
    fake.settings.frameAncestors = bothFramers();
    const seen = await openApp({ cookies: "blocked", expectProbe: "dropped" });
    assert.deepEqual([seen.firstLoad, seen.laterRequest], ["Signed out", "session:none"]);
  });

  test("with third party cookies blocked, a builder that uses a partitioned cookie keeps the member signed in", async () => {
    fake.settings.cookieMode = "partitioned";
    fake.settings.frameAncestors = bothFramers();
    // Without the probe, this is the case that would pass for the wrong reason.
    const seen = await openApp({ cookies: "blocked", expectProbe: "dropped" });
    assert.deepEqual([seen.firstLoad, seen.laterRequest], ["Signed in", `session:${MEMBER}`]);
  });

  test("with third party cookies blocked, 'Open in a new window' signs the member in where the frame could not", async () => {
    // The fallback for every builder whose session is an ordinary cookie. The
    // workspace page frames the adapter with the sandbox the Workspace gives
    // non first party apps: popups allowed, but not escaping the sandbox.
    fake.settings.cookieMode = "plain";
    fake.settings.frameAncestors = bothFramers();
    const mintsBefore = fake.calls.embedUrls;
    const seen = await openApp({ cookies: "blocked", expectProbe: "dropped", popup: true });
    assert.deepEqual([seen.firstLoad, seen.laterRequest], ["Signed out", "session:none"], "the frame is signed out");
    assert.deepEqual(seen.inWindow, { firstLoad: "Signed in", laterRequest: `session:${MEMBER}`, openerCut: true });
    assert.equal(fake.calls.embedUrls - mintsBefore, 2, "the window got its own fresh, single use link");
  });

  test("the builder app must allow the workspace AND the adapter to frame it; the adapter alone is not enough", async () => {
    fake.settings.cookieMode = "plain";
    fake.settings.frameAncestors = [origin("adapter.test")];
    const before = fake.calls.whoami ?? 0;
    const seen = await openApp({ cookies: "allowed", expectProbe: "kept" });
    assert.equal(seen.laterRequest, null, "the browser should refuse to render the builder app");
    assert.equal(fake.calls.whoami ?? 0, before);
  });

  test("a site other than the workspace cannot frame the adapter, so it never gets a launch", async () => {
    fake.settings.frameAncestors = bothFramers();
    const minted = fake.calls.embedUrls;
    const seen = await openApp({ cookies: "allowed", host: "evil.test" });
    assert.equal(seen.laterRequest, null);
    assert.equal(fake.calls.embedUrls, minted);
  });
});

/**
 * Playwright WebKit. The closest automatable thing to Safari, and NOT Safari:
 * Safari's Intelligent Tracking Prevention and its cookie policy are not what
 * this build runs, so a pass here does not replace a real Safari test on a
 * Mac and an iPhone. What it adds is a second engine for the framing rules,
 * and a recorded answer for what WebKit does with each cookie type.
 */
describe("the same scenarios in Playwright WebKit (not Safari)", { skip: BROWSER !== "webkit" }, () => {
  test("framing rules hold: the workspace AND the adapter must be allowed, and a foreign site gets no launch", async () => {
    fake.settings.cookieMode = "partitioned";
    fake.settings.frameAncestors = [origin("adapter.test")];
    assert.equal((await openApp({ cookies: "default" })).laterRequest, null);
    const minted = fake.calls.embedUrls;
    fake.settings.frameAncestors = bothFramers();
    assert.equal((await openApp({ cookies: "default", host: "evil.test" })).laterRequest, null);
    assert.equal(fake.calls.embedUrls, minted);
  });

  test("the cookie outcome agrees with the cookie probe, for an ordinary and a partitioned session cookie", async (t) => {
    fake.settings.frameAncestors = bothFramers();
    const outcomes = {};
    for (const mode of ["plain", "partitioned"]) {
      fake.settings.cookieMode = mode;
      outcomes[mode] = await openApp({ cookies: "default" });
      t.diagnostic(`WebKit, ${mode} cookie: probe ${outcomes[mode].probe}, first load ${outcomes[mode].firstLoad}, later ${outcomes[mode].laterRequest}`);
    }
    const plain = outcomes.plain;
    // The launch itself never depends on cookies: the adapter always got the
    // builder app on screen.
    for (const seen of Object.values(outcomes)) assert.ok(seen.laterRequest?.startsWith("session:"), "the builder app rendered");
    // An ordinary cookie behaves exactly as the probe (also an ordinary cookie) predicts.
    assert.equal(plain.laterRequest, plain.probe === "kept" ? `session:${MEMBER}` : "session:none");
  });

  test("'Open in a new window' signs the member in with an ordinary cookie, whatever the frame did", async () => {
    fake.settings.cookieMode = "plain";
    fake.settings.frameAncestors = bothFramers();
    const seen = await openApp({ cookies: "default", popup: true });
    assert.deepEqual(seen.inWindow, { firstLoad: "Signed in", laterRequest: `session:${MEMBER}`, openerCut: true });
  });
});
