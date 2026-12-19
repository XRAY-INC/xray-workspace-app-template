/**
 * The adapter's rules, without a browser.
 *
 *   node --test examples/builder-adapter/adapter.test.mjs
 *
 * No real workspace, no real Base44, no network: the Workspace callback is a
 * stub and the Base44 API is the in process stand-in.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import { after, describe, test } from "node:test";

import Ajv2020 from "ajv/dist/2020.js";

import { mintExampleToken, stubAuthorize, NOW_MS, NOW_SECONDS } from "../embedded-team-app/test-support.mjs";
import { buildManifest, createAdapterHandler, embedCsp } from "./adapter.mjs";
import { createBase44Connector } from "./connectors/base44.mjs";
import { createFakeBase44 } from "./stand-ins/fake-base44.mjs";

const SLUG = "builderadapter";
const EMBED_KEY = "adapter-embed-key-for-tests-not-a-secret";
const WORKSPACE = "https://workspace.xray.tech";
const BUILDER = "https://builder.example.test";
const B44_KEY = "base44-api-key-for-tests-only";
const COMPANY = "org-0000aaaa1111bbbb";

const config = Object.freeze({
  slug: SLUG,
  embedKeys: [EMBED_KEY],
  workspaceOrigin: WORKSPACE,
  workspaceApiKey: "adapter-service-api-key-for-tests-only",
  authorizeTimeoutMs: 500,
  builderOrigin: BUILDER,
  displayName: "Order tracker",
});

const token = (overrides = {}) =>
  mintExampleToken(overrides.key ?? EMBED_KEY, {
    aud: SLUG,
    sub: "member@example.com",
    companyId: COMPANY,
    scope: ["embed"],
    now: NOW_SECONDS,
    ...overrides,
  });

/** Route the connector's server side fetch into the stand-in. */
function fetchInto(fake) {
  const fn = async (url, init) => {
    fn.requests.push({ url: String(url), headers: init.headers, body: init.body });
    const answer = await fake.api(init.method, new URL(url).pathname, init.headers, init.body);
    return new Response(answer.body, { status: answer.status });
  };
  fn.requests = [];
  return fn;
}

const servers = [];
after(() => Promise.all(servers.map((s) => new Promise((r) => s.close(r)))));

async function start({ authorize = stubAuthorize(), connector, fake } = {}) {
  const base44 = fake ?? createFakeBase44({ apiKey: B44_KEY, appId: "app123", publicOrigin: BUILDER, now: () => NOW_MS });
  const fetchImpl = fetchInto(base44);
  const conn =
    connector ??
    createBase44Connector({ apiBase: BUILDER, appId: "app123", apiKey: B44_KEY, appOrigin: BUILDER, fetchImpl });
  const events = [];
  const handler = createAdapterHandler({ config, connector: conn, authorize, clock: () => NOW_MS, onEvent: (e) => events.push(e) });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, base44, fetchImpl, events, authorize };
}

const launch = (origin, bearer) =>
  fetch(`${origin}/adapter/launch`, { method: "POST", headers: bearer ? { authorization: `Bearer ${bearer}` } : {} });

describe("the adapter as a Workspace app", () => {
  test("its manifest passes the Workspace registration schema", () => {
    const schema = JSON.parse(readFileSync(new URL("../../contract/manifest.schema.json", import.meta.url)));
    const validate = new Ajv2020({ strict: false, useDefaults: true }).compile(schema);
    const manifest = structuredClone(buildManifest(config));
    assert.equal(validate(manifest), true, JSON.stringify(validate.errors));
    assert.equal(manifest.requestedGrants.embed, true);
  });

  test("only the Workspace may frame the adapter, and the adapter may frame only the builder", async () => {
    const { origin } = await start();
    const res = await fetch(`${origin}/embed`);
    assert.equal(res.status, 200);
    const csp = res.headers.get("content-security-policy");
    assert.equal(csp, embedCsp(config));
    assert.match(csp, new RegExp(`frame-ancestors ${WORKSPACE}$`));
    assert.match(csp, new RegExp(`frame-src ${BUILDER};`));
    assert.equal(res.headers.get("x-frame-options"), null, "X-Frame-Options would override frame-ancestors with DENY");
    const html = await res.text();
    assert.ok(!html.includes(B44_KEY), "the builder API key never reaches the page");
  });
});

describe("launching the builder app", () => {
  test("a verified, currently authorized member gets a one time launch URL on the builder origin", async () => {
    const { origin, base44, fetchImpl } = await start();
    const res = await launch(origin, token());
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const { launchUrl } = await res.json();
    assert.equal(new URL(launchUrl).origin, BUILDER);
    assert.equal(base44.calls.provisions, 1);
    assert.equal(base44.calls.embedUrls, 1);
    // The email sent to the builder is the verified one, and the API key travels server side only.
    const provision = JSON.parse(fetchImpl.requests[0].body);
    assert.deepEqual(provision, { email: "member@example.com", role: "user" });
    assert.equal(fetchImpl.requests[0].headers.authorization, `Bearer ${B44_KEY}`);
  });

  test("an admin in the Workspace is provisioned as an admin in the builder app", async () => {
    const { origin, fetchImpl } = await start({ authorize: stubAuthorize({ orgRole: "ADMIN" }) });
    assert.equal((await launch(origin, token())).status, 200);
    assert.equal(JSON.parse(fetchImpl.requests[0].body).role, "admin");
  });

  test("no token, a tampered token, the wrong audience or an expired token: 401, and the builder is never called", async () => {
    const { origin, base44 } = await start();
    const good = token();
    const tampered = `${good.slice(0, -4)}AAAA`;
    for (const bearer of [null, tampered, token({ aud: "someoneelse" }), token({ now: NOW_SECONDS - 400 }), token({ key: "a-different-key-entirely-not-ours" })]) {
      assert.equal((await launch(origin, bearer)).status, 401);
    }
    assert.equal(base44.calls.provisions + base44.calls.embedUrls, 0);
  });

  test("a read scoped token cannot open the app", async () => {
    const { origin } = await start();
    assert.equal((await launch(origin, token({ scope: ["read"] }))).status, 401);
  });

  test("a member the Workspace no longer authorizes is refused before the builder is called", async () => {
    const { origin, base44, events } = await start({ authorize: stubAuthorize({ deny: "inactive" }) });
    assert.equal((await launch(origin, token())).status, 403);
    assert.equal(base44.calls.provisions, 0);
    assert.deepEqual(events.at(-1), { type: "launch_refused", stage: "authorize", reason: "inactive" });
  });

  test("every builder failure fails closed with 502", async () => {
    const failing = [
      async () => new Response("nope", { status: 500 }),
      async () => new Response("{not json", { status: 200 }),
      async () => new Response(JSON.stringify({}), { status: 200 }),
      async () => new Response(JSON.stringify({ embed_url: "https://evil.example/steal" }), { status: 200 }),
      async () => {
        throw new Error("network down");
      },
    ];
    for (const fetchImpl of failing) {
      const connector = createBase44Connector({ apiBase: BUILDER, appId: "app123", apiKey: B44_KEY, appOrigin: BUILDER, fetchImpl });
      const { origin } = await start({ connector });
      assert.equal((await launch(origin, token())).status, 502);
    }
  });

  test("a launch URL works once", async () => {
    const base44 = createFakeBase44({ apiKey: B44_KEY, appId: "app123", publicOrigin: BUILDER, now: () => NOW_MS });
    const { origin } = await start({ fake: base44 });
    const { launchUrl } = await (await launch(origin, token())).json();
    const visit = (u) => new Promise((resolve) => {
      const res = { writeHead: (status, headers) => resolve({ status, headers }), end() {} };
      base44.handleApp({ url: new URL(u).pathname + new URL(u).search, headers: {} }, res);
    });
    assert.match((await visit(launchUrl)).headers["set-cookie"] ?? "", /b44session=/);
    assert.equal((await visit(launchUrl)).headers["set-cookie"], undefined);
    assert.equal(base44.calls.refusedLogins, 1);
  });
});

describe("the connector refuses to be misconfigured", () => {
  test("a malformed app id or a missing key throws at start up", () => {
    assert.throws(() => createBase44Connector({ apiBase: BUILDER, appId: "../x", apiKey: B44_KEY, appOrigin: BUILDER }));
    assert.throws(() => createBase44Connector({ apiBase: BUILDER, appId: "app123", apiKey: "", appOrigin: BUILDER }));
  });

  test("the adapter will not start with a connector for a different origin than it frames", () => {
    const connector = createBase44Connector({ apiBase: BUILDER, appId: "app123", apiKey: B44_KEY, appOrigin: "https://other.example.test" });
    assert.throws(() => createAdapterHandler({ config, connector }));
  });
});
