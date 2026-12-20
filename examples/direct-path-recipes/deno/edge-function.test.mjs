/**
 * The Lovable recipe's edge function code, run under Deno: the runtime a
 * Supabase edge function uses. The kit files are imported UNCHANGED.
 *
 *   npm run test:deno
 *   (deno test --allow-read=. --allow-env --allow-net=127.0.0.1 examples/direct-path-recipes/deno/)
 *
 * It proves, under Deno:
 *   1. the kit's verifier passes every identity token vector the Workspace
 *      generated (`contract/workspace-v1.json`);
 *   2. `node-globals.mjs` supplies `Buffer` when a runtime lacks the global,
 *      so the kit still never needs editing;
 *   3. the function's handler, served by `Deno.serve` on a real loopback
 *      socket, answers the contract and keeps tenants apart;
 *   4. the page's writes ask the Workspace first and fail closed;
 *   5. the settings come from `Deno.env`, current plus next embed key.
 *
 * Deno is not Supabase's edge runtime: this proves the code and its imports
 * work on Deno, not how a deployed project behaves.
 */
import nodeAssert from "node:assert/strict";

import { MAX_TOKEN_TTL_SECONDS, WORKSPACE_TOKEN_ISSUER, verifyIdentityToken } from "../lovable/supabase/functions/_shared/workspace-kit/identity-token.mjs";
import { createWorkspaceHandler, readWorkspaceConfig, starterRecordId } from "../lovable/supabase/functions/_shared/workspace-routes.mjs";
import {
  API_KEY,
  COMPANY_A,
  COMPANY_B,
  ENV,
  LISTING,
  MEMBER,
  NEXT_EMBED_KEY,
  allowAs,
  createMemoryStore,
  fakeAuthorize,
  mintToken,
} from "../test-support.mjs";

// Deno runs node:assert, so these tests need nothing from the network.
const assert = (condition, message) => nodeAssert.ok(condition, message);
const assertEquals = (actual, expected, message) => nodeAssert.deepStrictEqual(actual, expected, message);
const assertMatch = (actual, pattern) => nodeAssert.match(actual, pattern);

const vectors = JSON.parse(await Deno.readTextFile(new URL("../../../contract/workspace-v1.json", import.meta.url)));
const { identityToken } = vectors;

Deno.test("the runtime is Deno", () => {
  assertEquals(typeof Deno.version.deno, "string");
});

Deno.test("the kit's issuer and lifetime ceiling are the Workspace's", () => {
  assertEquals(WORKSPACE_TOKEN_ISSUER, identityToken.issuer);
  assertEquals(MAX_TOKEN_TTL_SECONDS, identityToken.maxTtlSeconds);
});

for (const vector of identityToken.cases) {
  Deno.test(`identity token vector under Deno: ${vector.name}`, () => {
    const result = verifyIdentityToken(vector.token, {
      secrets: [identityToken.vectorKey],
      audience: identityToken.audience,
      now: identityToken.now,
    });
    assertEquals(result.ok, vector.valid, JSON.stringify(result));
    if (!vector.valid || !result.ok) return;
    assertEquals(result.identity.email, vector.expect.email);
    assertEquals(result.identity.companyId, vector.expect.companyId);
    assertEquals(result.identity.tokenOrgRole ?? null, vector.expect.tokenOrgRole);
    assertEquals(result.identity.tokenPermissions.length, vector.expect.tokenPermissionCount);
  });
}

Deno.test("node-globals.mjs supplies Buffer when the runtime does not, and the unchanged kit then verifies", async () => {
  // The Deno CLI resolves the kit's bare `Buffer` even without
  // `globalThis.Buffer`; an edge runtime may not. The shim covers that case
  // without editing the kit: it sets the global only when it is missing.
  const saved = globalThis.Buffer;
  const [valid] = identityToken.cases;
  try {
    delete globalThis.Buffer;
    assertEquals(typeof globalThis.Buffer, "undefined");
    await import("../lovable/supabase/functions/_shared/node-globals.mjs?missing");
    const { Buffer: nodeBuffer } = await import("node:buffer");
    assertEquals(globalThis.Buffer, nodeBuffer);
    const result = verifyIdentityToken(valid.token, { secrets: [identityToken.vectorKey], audience: identityToken.audience, now: identityToken.now });
    assertEquals(result.ok, true);
    // And it never replaces a Buffer the runtime already has.
    const marker = function Buffer() {};
    globalThis.Buffer = marker;
    await import("../lovable/supabase/functions/_shared/node-globals.mjs?present");
    assertEquals(globalThis.Buffer, marker);
  } finally {
    globalThis.Buffer = saved;
  }
});

/** The function, as `index.ts` builds it, on a real loopback socket. */
async function serve(options = {}) {
  const env = { ...ENV, ...(options.env ?? {}) };
  const config = readWorkspaceConfig((name) => env[name], LISTING);
  const store = createMemoryStore();
  const authorize = options.authorize ?? fakeAuthorize();
  const handler = createWorkspaceHandler({ config, store, fetchImpl: authorize });
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, handler);
  const base = `http://127.0.0.1:${server.addr.port}`;
  const call = async (path, init = {}) => {
    const response = await fetch(`${base}${path}`, { redirect: "manual", ...init });
    return { status: response.status, json: await response.json().catch(() => null) };
  };
  return { server, store, authorize, call };
}

const asWorkspace = (identity, scope = ["read"]) => ({
  headers: { "x-workspace-api-key": API_KEY, "x-workspace-token": mintToken({ sub: identity.email, companyId: identity.companyId, scope }) },
});

Deno.test("Deno.serve: the contract routes answer, and tenants stay apart", async () => {
  const app = await serve();
  try {
    assertEquals((await app.call("/api/v1/health")).json, { data: { status: "ok" } });
    assertEquals((await app.call("/api/v1/ready")).status, 200);
    assertEquals((await app.call("/api/v1/version")).json, { data: { version: "1.2.3" } });
    assertEquals((await app.call("/api/v1/manifest")).json.data.service, "ordertracker");
    // Supabase serves a function under its name.
    assertEquals((await app.call("/workspace/api/v1/health")).status, 200);

    const a = { email: MEMBER, companyId: COMPANY_A };
    const b = { email: MEMBER, companyId: COMPANY_B };
    const listA = await app.call("/api/v1/resources", asWorkspace(a));
    assertEquals(listA.status, 200);
    const aId = starterRecordId(a.companyId, a.email);
    assertEquals(listA.json.data.items.map((item) => item.id), [aId]);
    // The same email in another organization: another tenant, a 404.
    assertEquals((await app.call(`/api/v1/resources/${aId}`, asWorkspace(b))).status, 404);
    assertEquals((await app.call(`/api/v1/resources/${aId}`, asWorkspace(a))).status, 200);
    // No key, no token, a hint that disagrees, a one character search.
    assertEquals((await app.call("/api/v1/resources")).status, 401);
    const hinted = asWorkspace(b);
    assertEquals((await app.call(`/api/v1/resources?email=${encodeURIComponent("other@example.com")}`, hinted)).status, 403);
    assertEquals((await app.call("/api/v1/search?q=x", asWorkspace(a))).status, 400);
    const search = await app.call("/api/v1/search?q=sample&limit=10", asWorkspace(a));
    assertEquals(search.json.data.results[0].id, aId);
    assertMatch(search.json.data.results[0].deepLink, /^\/svc\/ordertracker\?at=/);
  } finally {
    await app.server.shutdown();
  }
});

Deno.test("Deno.serve: a page write asks the Workspace first, and a refusal or an outage writes nothing", async () => {
  const authorize = fakeAuthorize(allowAs("MEMBER"));
  const app = await serve({ authorize });
  const write = (body) => ({
    method: "POST",
    headers: { authorization: `Bearer ${mintToken({ scope: ["embed"] })}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  try {
    assertEquals((await app.call("/api/app/orders", write({ title: "Ten boxes of paper" }))).status, 201);
    assertEquals(authorize.calls.length, 1);
    assertEquals(authorize.calls[0].url, "https://workspace.xray.tech/api/v1/registry/ordertracker/authorize");
    authorize.answer = () => new Response("{}", { status: 403 });
    assertEquals((await app.call("/api/app/orders", write({ title: "No" }))).status, 403);
    authorize.answer = () => {
      throw new TypeError("network down");
    };
    assertEquals((await app.call("/api/app/orders", write({ title: "No" }))).status, 503);
    assertEquals(app.store.calls.filter(([name]) => name === "create").length, 1);
  } finally {
    await app.server.shutdown();
  }
});

Deno.test("settings come from Deno.env: current plus next embed key, and a missing one refuses to start", () => {
  const names = ["WORKSPACE_SLUG", "WORKSPACE_ORIGIN", "WORKSPACE_API_KEY", "WORKSPACE_EMBED_KEY", "WORKSPACE_EMBED_KEY_NEXT", "APP_VERSION"];
  const saved = Object.fromEntries(names.map((name) => [name, Deno.env.get(name)]));
  try {
    for (const [name, value] of Object.entries(ENV)) Deno.env.set(name, value);
    Deno.env.set("WORKSPACE_EMBED_KEY_NEXT", NEXT_EMBED_KEY);
    const config = readWorkspaceConfig((name) => Deno.env.get(name), LISTING);
    assertEquals(config.embedKeys.length, 2);
    Deno.env.delete("WORKSPACE_EMBED_KEY");
    let message = "";
    try {
      readWorkspaceConfig((name) => Deno.env.get(name), LISTING);
    } catch (error) {
      message = error.message;
    }
    assertMatch(message, /WORKSPACE_EMBED_KEY: required/);
    assert(!message.includes(NEXT_EMBED_KEY), "a secret value was printed");
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
  }
});
