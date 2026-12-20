/**
 * The Lovable recipe's edge function routes (`workspace-routes.mjs`), in Node.
 * The same file runs under Deno in `deno/edge-function.test.mjs`.
 *
 *   node --test examples/direct-path-recipes/lovable-routes.test.mjs
 *
 * 1. Settings: the function refuses to start on a missing or wrong setting,
 *    and never prints a secret.
 * 2. The certification harness, mirrored: one test per check, named after
 *    it, against the real handler, the way `builder-adapter/certification.test.mjs`
 *    does. Requests are built like the harness's probe: the service key, a
 *    freshly minted `read` token for a random canary identity, and an
 *    `?email=&companyId=` hint. 401, 403 and 404 are refusals; 2xx is served.
 * 3. The page's own API: the kit's gate, and the authorize callback before
 *    every write, failing closed and never cached.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { before, describe, test } from "node:test";

import Ajv2020 from "ajv/dist/2020.js";

import {
  buildManifest,
  createWorkspaceHandler,
  readWorkspaceConfig,
  starterRecordId,
} from "./lovable/supabase/functions/_shared/workspace-routes.mjs";
import {
  API_KEY,
  COMPANY_A,
  COMPANY_B,
  EMBED_KEY,
  ENV,
  LISTING,
  MEMBER,
  NEXT_EMBED_KEY,
  SLUG,
  WORKSPACE,
  allowAs,
  createMemoryStore,
  fakeAuthorize,
  mintToken,
  probeIdentity,
  tamper,
} from "./test-support.mjs";

const config = readWorkspaceConfig((name) => ENV[name], LISTING);

function makeApp(overrides = {}) {
  const store = overrides.store ?? createMemoryStore();
  const authorize = overrides.authorize ?? fakeAuthorize();
  const events = [];
  const handler = createWorkspaceHandler({
    config: overrides.config ?? config,
    store,
    fetchImpl: authorize,
    onEvent: (event) => events.push(event),
    ...(overrides.clock ? { clock: overrides.clock } : {}),
  });
  const call = async (path, init = {}) => {
    const response = await handler(new Request(`https://orders.example.test${path}`, init));
    let json = null;
    try {
      json = await response.json();
    } catch {
      json = null;
    }
    return { status: response.status, headers: response.headers, json };
  };
  return { handler, store, authorize, events, call };
}

describe("settings: refuse to start rather than run unchecked", () => {
  test("a complete environment gives a frozen config with one embed key, or two while rotating", () => {
    assert.deepEqual([...config.embedKeys], [EMBED_KEY]);
    assert.ok(Object.isFrozen(config));
    const rotating = readWorkspaceConfig((name) => ({ ...ENV, WORKSPACE_EMBED_KEY_NEXT: NEXT_EMBED_KEY })[name], LISTING);
    assert.deepEqual([...rotating.embedKeys], [EMBED_KEY, NEXT_EMBED_KEY]);
  });

  for (const [what, change, named] of [
    ["no embed key", { WORKSPACE_EMBED_KEY: undefined }, "WORKSPACE_EMBED_KEY"],
    ["no API key", { WORKSPACE_API_KEY: undefined }, "WORKSPACE_API_KEY"],
    ["a short embed key", { WORKSPACE_EMBED_KEY: "short" }, "WORKSPACE_EMBED_KEY"],
    ["an http Workspace origin", { WORKSPACE_ORIGIN: "http://workspace.xray.tech" }, "WORKSPACE_ORIGIN"],
    ["an origin with a path", { WORKSPACE_ORIGIN: "https://workspace.xray.tech/" }, "WORKSPACE_ORIGIN"],
    ["a slug with capitals", { WORKSPACE_SLUG: "OrderTracker" }, "WORKSPACE_SLUG"],
    ["the API key reused as the embed key", { WORKSPACE_EMBED_KEY: API_KEY }, "WORKSPACE_API_KEY"],
    ["the next embed key equal to the current one", { WORKSPACE_EMBED_KEY_NEXT: EMBED_KEY }, "WORKSPACE_EMBED_KEY_NEXT"],
  ]) {
    test(`${what} is refused at start up, by name, without printing a value`, () => {
      const env = { ...ENV, ...change };
      assert.throws(
        () => readWorkspaceConfig((name) => env[name], LISTING),
        (error) => {
          assert.match(error.message, new RegExp(named));
          for (const value of [EMBED_KEY, API_KEY]) assert.ok(!error.message.includes(value), "a secret value was printed");
          return true;
        },
      );
    });
  }

  test("the handler refuses a store that is missing a method", () => {
    const store = createMemoryStore();
    delete store.ensureStarter;
    assert.throws(() => createWorkspaceHandler({ config, store }), /store\.ensureStarter/);
  });
});

describe("the manifest", () => {
  test("validates against the Workspace's registration schema, plus the two rules it cannot express", async () => {
    const schema = JSON.parse(readFileSync(new URL("../../contract/manifest.schema.json", import.meta.url)));
    const validate = new Ajv2020({ strict: false, useDefaults: true }).compile(schema);
    const live = (await makeApp().call("/api/v1/manifest")).json.data;
    assert.deepEqual(live, buildManifest(config));
    assert.equal(validate(structuredClone(live)), true, JSON.stringify(validate.errors));
    assert.equal(live.service, SLUG, "service equals the slug");
    assert.match(live.certification.recordPathTemplate, /\{id\}/);
    assert.equal(live.requestedGrants.embed, true);
    assert.equal(live.requestedGrants.identity.companyId, true);
    assert.equal(live.requestedGrants.identity.access, true, "the authorize callback needs the access grant");
    assert.deepEqual(live.capabilities.embed, { path: "/" });
    assert.equal(live.capabilities.search, true);
    assert.equal(live.capabilities.searchLookup, true);
    assert.ok(live.tagline.length <= 40, "a tagline is a short noun phrase");
  });
});

// ── the certification harness, mirrored ─────────────────────────────────────

/** 401, 403 and 404 refuse; 2xx serves; anything else proves nothing. */
const classify = (status) =>
  [401, 403, 404].includes(status) ? "denied" : status >= 200 && status < 300 ? "served" : "inconclusive";
const ids = (json) => (json?.data?.items ?? []).map((item) => item.id);
const searchRowValid = (row) =>
  typeof row.id === "string" &&
  typeof row.title === "string" &&
  typeof row.type === "string" &&
  typeof row.deepLink === "string" &&
  (row.deepLink === `/svc/${SLUG}` || row.deepLink.startsWith(`/svc/${SLUG}/`) || row.deepLink.startsWith(`/svc/${SLUG}?`)) &&
  typeof row.score === "number" &&
  row.score >= 0 &&
  row.score <= 1;

describe("certification mirror: the harness's checks, against the real handler", () => {
  const app = makeApp();
  const manifest = buildManifest(config);
  const paths = {
    resource: manifest.certification.resourcePath,
    record: (id) => manifest.certification.recordPathTemplate.replace("{id}", encodeURIComponent(id)),
    search: (q) => `/api/v1/search?${new URLSearchParams({ q, limit: "10" })}`,
    item: (id) => `/api/v1/search/items/${encodeURIComponent(id)}`,
  };
  /** The harness's probe: `auth` is { mode: "signed" | "tampered" | "unauthenticated", identity, hint, scope }. */
  async function probe(auth, path) {
    const url = new URL(path, "https://orders.example.test");
    if (auth.hint) {
      url.searchParams.set("email", auth.hint.email);
      url.searchParams.set("companyId", auth.hint.companyId);
    }
    const headers = { accept: "application/json" };
    if (auth.mode !== "unauthenticated") {
      headers["x-workspace-api-key"] = API_KEY;
      const minted = mintToken({ sub: auth.identity.email, companyId: auth.identity.companyId, scope: auth.scope ?? ["read"], ttlSeconds: 120 });
      headers["x-workspace-token"] = auth.mode === "tampered" ? tamper(minted) : minted;
    }
    return app.call(`${url.pathname}${url.search}`, { headers, redirect: "manual" });
  }

  let A;
  let B;
  let aRecordId;
  before(() => {
    A = probeIdentity();
    B = probeIdentity();
    assert.notEqual(A.companyId, B.companyId);
  });

  test("health: health, ready and manifest answer 200 and never redirect", async () => {
    for (const path of [manifest.certification.healthPath, "/api/v1/ready", "/api/v1/manifest", "/api/v1/version"]) {
      const res = await probe({ mode: "signed", identity: A, hint: A }, path);
      assert.equal(res.status, 200, path);
    }
    assert.deepEqual((await app.call("/api/v1/health")).json, { data: { status: "ok" } });
    assert.deepEqual((await app.call("/api/v1/version")).json, { data: { version: "1.2.3" } });
  });

  test("resource_list: A's authenticated list answers 200 and is NOT empty", async () => {
    const res = await probe({ mode: "signed", identity: A, hint: A }, paths.resource);
    assert.equal(res.status, 200);
    // An empty list is "insufficient evidence", a non-pass. A brand new member
    // gets the starter record on their first authenticated list, through the
    // same handler members use.
    assert.ok(ids(res.json).length > 0, "insufficient evidence: the authenticated list was empty");
    aRecordId = ids(res.json)[0];
    assert.equal(aRecordId, starterRecordId(A.companyId, A.email));
    assert.equal(res.json.data.items[0].title.split(/\s+/)[0], "Sample");
  });

  test("peer_resource_list: the same for B", async () => {
    const res = await probe({ mode: "signed", identity: B, hint: B }, paths.resource);
    assert.equal(res.status, 200);
    assert.ok(ids(res.json).length > 0);
  });

  test("cross_tenant_record: A's record asked for as a fully authenticated B is refused (404)", async () => {
    const res = await probe({ mode: "signed", identity: B, hint: B }, paths.record(aRecordId));
    assert.equal(classify(res.status), "denied");
    assert.equal(res.status, 404, "not found, never forbidden: existence does not leak");
    // And A gets it.
    const own = await probe({ mode: "signed", identity: A, hint: A }, paths.record(aRecordId));
    assert.equal(own.status, 200);
    assert.equal(own.json.data.item.id, aRecordId);
  });

  test("cross_tenant_list: A's record id is absent from B's list", async () => {
    const res = await probe({ mode: "signed", identity: B, hint: B }, paths.resource);
    assert.ok(!ids(res.json).includes(aRecordId));
  });

  test("the same email in two organizations is two tenants", async () => {
    const elsewhere = { email: A.email, companyId: probeIdentity().companyId };
    const res = await probe({ mode: "signed", identity: elsewhere, hint: elsewhere }, paths.record(aRecordId));
    assert.equal(res.status, 404);
  });

  test("unauthenticated_denied: no key and no token, only a hint naming A, is refused on the list and the record", async () => {
    for (const path of [paths.resource, paths.record(aRecordId)]) {
      const res = await probe({ mode: "unauthenticated", hint: A }, path);
      assert.equal(res.status, 401, path);
    }
    // The key alone is not a person, and a token without the key is not the Workspace.
    assert.equal((await app.call(paths.resource, { headers: { "x-workspace-api-key": API_KEY } })).status, 401);
    const tokenOnly = mintToken({ sub: A.email, companyId: A.companyId, scope: ["read"] });
    assert.equal((await app.call(paths.resource, { headers: { "x-workspace-token": tokenOnly } })).status, 401);
    // A wrong key is refused even with a valid token.
    assert.equal(
      (await app.call(paths.resource, { headers: { "x-workspace-api-key": `${API_KEY}x`, "x-workspace-token": tokenOnly } })).status,
      401,
    );
  });

  test("tampered_token_denied: the key, a token whose signature fails, and a MATCHING hint are refused", async () => {
    for (const path of [paths.resource, paths.record(aRecordId)]) {
      const res = await probe({ mode: "tampered", identity: A, hint: A }, path);
      assert.equal(classify(res.status), "denied", path);
    }
  });

  test("hint_not_authoritative: B's valid token with a hint naming A never yields A's record", async () => {
    const res = await probe({ mode: "signed", identity: B, hint: A }, paths.resource);
    assert.ok(!ids(res.json).includes(aRecordId));
    assert.equal(res.status, 403, "refused outright, not resolved in either direction");
    // A hint naming B's email but A's organization is refused too.
    const mixed = await probe({ mode: "signed", identity: B, hint: { email: B.email, companyId: A.companyId } }, paths.resource);
    assert.equal(mixed.status, 403);
  });

  test("search_contract: a one character query is a 400, and A's own search answers rows linking inside /svc/<slug>", async () => {
    assert.equal((await probe({ mode: "signed", identity: A }, paths.search("x"))).status, 400);
    const own = await probe({ mode: "signed", identity: A }, paths.search("sample"));
    assert.equal(own.status, 200);
    const rows = own.json.data.results;
    assert.ok(rows.length > 0 && rows.length <= 10);
    assert.ok(rows.every(searchRowValid), JSON.stringify(rows));
    assert.equal(rows[0].id, aRecordId);
    assert.equal(rows[0].deepLink, `/svc/${SLUG}?at=${encodeURIComponent(`/orders/${aRecordId}`)}`);
    assert.equal((await probe({ mode: "signed", identity: A }, "/api/v1/search?q=sample&limit=11")).status, 400);
  });

  test("search_isolation: B searching A's word with a hint naming A never finds A's record", async () => {
    const res = await probe({ mode: "signed", identity: B, hint: A }, paths.search("sample"));
    const rows = res.json?.data?.results ?? [];
    assert.ok(!rows.some((row) => row.id === aRecordId || String(row.deepLink).includes(aRecordId)));
    const own = await probe({ mode: "signed", identity: B }, paths.search("sample"));
    assert.equal(own.json.data.results.length, 1);
    assert.notEqual(own.json.data.results[0].id, aRecordId);
  });

  test("search_denied: a search with no identity is refused", async () => {
    assert.equal(classify((await probe({ mode: "unauthenticated", hint: A }, paths.search("sample"))).status), "denied");
  });

  test("search_lookup_contract: an unknown id is a 404; A's own result comes back by its id", async () => {
    assert.equal((await probe({ mode: "signed", identity: A }, paths.item("cert_0123456789abcdef"))).status, 404);
    const own = await probe({ mode: "signed", identity: A }, paths.item(aRecordId));
    assert.equal(own.status, 200);
    assert.equal(own.json.data.result.id, aRecordId);
    assert.ok(searchRowValid(own.json.data.result));
    assert.equal((await probe({ mode: "signed", identity: A }, paths.item("x".repeat(201)))).status, 400);
  });

  test("search_lookup_isolation: B asking for A's result by id is refused", async () => {
    assert.equal(classify((await probe({ mode: "signed", identity: B, hint: A }, paths.item(aRecordId))).status), "denied");
    assert.equal((await probe({ mode: "signed", identity: B }, paths.item(aRecordId))).status, 404);
  });

  test("search_lookup_denied: a lookup with no identity is refused", async () => {
    assert.equal(classify((await probe({ mode: "unauthenticated", hint: A }, paths.item(aRecordId))).status), "denied");
  });

  test("an org-export or merge token opens no record", async () => {
    for (const scope of [["org-export"], ["merge"]]) {
      assert.equal((await probe({ mode: "signed", identity: A, scope }, paths.resource)).status, 403, scope[0]);
    }
  });

  test("a demo or placeholder organization is refused, and nothing is stored for it", async () => {
    const before = app.store.count();
    for (const companyId of ["demo-org-0001", "probe_00000000", "sample-org-1234"]) {
      const res = await probe({ mode: "signed", identity: { email: MEMBER, companyId } }, paths.resource);
      assert.equal(res.status, 403, companyId);
    }
    assert.equal(app.store.count(), before);
  });

  test("an expired token, another app's token and an experimental token (no organization) are refused", async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const token of [
      mintToken({ scope: ["read"], now: now - 600, ttlSeconds: 60 }),
      mintToken({ scope: ["read"], aud: "someotherapp" }),
      mintToken({ scope: ["read"], companyId: null }),
      mintToken({ scope: ["read"], alg: "none" }),
    ]) {
      const res = await app.call(paths.resource, { headers: { "x-workspace-api-key": API_KEY, "x-workspace-token": token } });
      assert.equal(res.status, 401);
    }
  });

  test("no contract path redirects, and unknown paths are a JSON 404", async () => {
    // A trailing slash on a record path is an empty id: refused like any other, never redirected.
    const signed = { headers: { "x-workspace-api-key": API_KEY, "x-workspace-token": mintToken({ scope: ["read"] }) } };
    assert.equal((await app.call("/api/v1/resources/", signed)).status, 404);
    assert.equal((await app.call("/api/v1/resources/")).status, 401);
    for (const path of ["/api/v1/health/", "/api/v1/nope", "/api/v1", "/nothing", "/api/v1/resources/a/b"]) {
      const res = await app.call(path);
      assert.ok(res.status < 300 || res.status >= 400, `${path} redirected`);
      assert.equal(res.status, 404, path);
      assert.equal(res.json.error.code, "NOT_FOUND");
    }
    const post = await app.call("/api/v1/health", { method: "POST" });
    assert.equal(post.status, 405);
  });

  test("the function answers wherever the platform mounts it", async () => {
    // Supabase serves the function under its name; a host rewrite may keep a prefix.
    for (const path of ["/workspace/api/v1/health", "/functions/v1/workspace/api/v1/health"]) {
      assert.equal((await app.call(path)).status, 200, path);
    }
  });

  test("events never carry a token, an email or a key", () => {
    const logged = JSON.stringify(app.events);
    for (const secret of [API_KEY, EMBED_KEY, A.email, B.email, "eyJ"]) assert.ok(!logged.includes(secret), `events carried ${secret}`);
  });
});

describe("readiness and failures", () => {
  test("ready is 503 while the database cannot be reached; health stays 200", async () => {
    const store = createMemoryStore();
    store.readyAnswer = new Error("connection refused at 10.0.0.1");
    const app = makeApp({ store });
    const ready = await app.call("/api/v1/ready");
    assert.equal(ready.status, 503);
    assert.ok(!JSON.stringify(ready.json).includes("10.0.0.1"), "no exception text leaves the server");
    assert.equal((await app.call("/api/v1/health")).status, 200);
  });

  test("a store that throws mid request is a 503 with no detail, never a 200 with someone else's data", async () => {
    const store = createMemoryStore();
    store.list = async () => {
      throw new Error("relation workspace_orders does not exist");
    };
    const app = makeApp({ store });
    const token = mintToken({ scope: ["read"] });
    const res = await app.call("/api/v1/resources", { headers: { "x-workspace-api-key": API_KEY, "x-workspace-token": token } });
    assert.equal(res.status, 503);
    assert.ok(!JSON.stringify(res.json).includes("workspace_orders"));
  });
});

// ── the page's own API ──────────────────────────────────────────────────────

describe("the page's API: the kit's gate, and the callback before every write", () => {
  const bearer = (options = {}) => ({ authorization: `Bearer ${mintToken({ scope: ["embed"], ...options })}` });
  const post = (headers, body) => ({
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

  test("a read uses the token's identity offline and never calls the Workspace", async () => {
    const app = makeApp();
    const me = await app.call("/api/app/me", { headers: bearer() });
    assert.deepEqual(me.json, { data: { email: MEMBER } });
    const list = await app.call("/api/app/orders", { headers: bearer() });
    assert.equal(list.status, 200);
    assert.deepEqual(ids(list.json), [starterRecordId(COMPANY_A, MEMBER)]);
    assert.equal(app.authorize.calls.length, 0);
  });

  test("no token, a forged one, or a Workspace key header instead of a bearer is a 401; an expired one says TOKEN_EXPIRED", async () => {
    const app = makeApp();
    assert.equal((await app.call("/api/app/orders")).status, 401);
    assert.equal((await app.call("/api/app/orders", { headers: { authorization: `Bearer ${mintToken({ key: "not-the-embed-key-at-all-000" })}` } })).status, 401);
    assert.equal((await app.call("/api/app/orders", { headers: { "x-workspace-api-key": API_KEY, "x-workspace-token": mintToken() } })).status, 401);
    const expired = await app.call("/api/app/orders", { headers: bearer({ now: Math.floor(Date.now() / 1000) - 600, ttlSeconds: 60 }) });
    assert.equal(expired.status, 401);
    assert.equal(expired.json.error.code, "TOKEN_EXPIRED");
  });

  test("a write asks the Workspace first, with the API key, server side, and creates under the token's identity", async () => {
    const app = makeApp();
    const res = await app.call("/api/app/orders", post(bearer(), { title: "Ten boxes of paper", status: "open" }));
    assert.equal(res.status, 201);
    assert.equal(res.json.data.item.title, "Ten boxes of paper");
    assert.equal(app.authorize.calls.length, 1);
    const [call] = app.authorize.calls;
    assert.equal(call.url, `${WORKSPACE}/api/v1/registry/${SLUG}/authorize`);
    assert.equal(call.headers["X-Workspace-Api-Key"], API_KEY);
    assert.equal(call.redirect, "manual");
    assert.ok(typeof call.body.token === "string");
    const list = await app.call("/api/app/orders", { headers: bearer() });
    assert.equal(ids(list.json).length, 2);
  });

  test("an allow is never cached: every write asks again", async () => {
    const app = makeApp();
    const headers = bearer();
    for (let i = 0; i < 3; i += 1) {
      assert.equal((await app.call("/api/app/orders", post(headers, { title: `Order ${i}` }))).status, 201);
    }
    assert.equal(app.authorize.calls.length, 3);
  });

  test("the Workspace saying no is a 403; not being able to ask is a 503; nothing is written either way", async () => {
    const authorize = fakeAuthorize(() => new Response("{}", { status: 403 }));
    const app = makeApp({ authorize });
    assert.equal((await app.call("/api/app/orders", post(bearer(), { title: "Should not exist" }))).json.error.code, "NOT_AUTHORIZED");
    for (const broken of [
      () => {
        throw new TypeError("fetch failed");
      },
      () => new Response("{}", { status: 500 }),
      () => new Response("{}", { status: 302, headers: { location: "https://elsewhere.example.test/" } }),
      () => new Response("not json", { status: 200 }),
      allowAs("MEMBER", { email: "someone.else@example.com" }),
      allowAs("MEMBER", { companyId: COMPANY_B }),
    ]) {
      authorize.answer = broken;
      const res = await app.call("/api/app/orders", post(bearer(), { title: "Should not exist" }));
      assert.equal(res.status, 503, String(broken));
      assert.equal(res.json.error.code, "AUTHORIZATION_UNAVAILABLE");
    }
    assert.equal(app.store.calls.filter(([name]) => name === "create").length, 0);
  });

  test("a read only token never writes, and the Workspace is not asked", async () => {
    const app = makeApp();
    const res = await app.call("/api/app/orders", post(bearer({ scope: ["read"] }), { title: "Nope" }));
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, "SCOPE_INSUFFICIENT");
    assert.equal(app.authorize.calls.length, 0);
  });

  test("a bad body is refused before the Workspace is asked; the body never names the owner", async () => {
    const app = makeApp();
    for (const [body, status] of [
      [{ title: "" }, 400],
      [{ title: "x".repeat(121) }, 400],
      [{ title: "Fine", status: "lost" }, 400],
      [{ title: "Fine", email: "someone.else@example.com" }, 400],
      [{ title: "Fine", companyId: COMPANY_B }, 400],
      ["not json", 400],
      [{ title: "x".repeat(9000) }, 413],
    ]) {
      const res = await app.call("/api/app/orders", post(bearer(), body));
      assert.equal(res.status, status, JSON.stringify(body).slice(0, 60));
    }
    const wrongType = await app.call("/api/app/orders", { method: "POST", headers: { ...bearer(), "content-type": "text/plain" }, body: "{}" });
    assert.equal(wrongType.status, 415);
    assert.equal(app.authorize.calls.length, 0);
  });

  test("an org-export token and a demo organization are refused on the page too", async () => {
    const app = makeApp();
    assert.equal((await app.call("/api/app/orders", { headers: bearer({ scope: ["org-export"] }) })).status, 403);
    assert.equal((await app.call("/api/app/orders", { headers: bearer({ companyId: "demo-org-0001" }) })).status, 403);
  });

  test("a token signed with the NEXT embed key verifies while the key rotates", async () => {
    const rotating = readWorkspaceConfig((name) => ({ ...ENV, WORKSPACE_EMBED_KEY_NEXT: NEXT_EMBED_KEY })[name], LISTING);
    const app = makeApp({ config: rotating });
    assert.equal((await app.call("/api/app/orders", { headers: bearer({ key: NEXT_EMBED_KEY }) })).status, 200);
    // And once it is dropped, it does not.
    assert.equal((await makeApp().call("/api/app/orders", { headers: bearer({ key: NEXT_EMBED_KEY }) })).status, 401);
  });
});
