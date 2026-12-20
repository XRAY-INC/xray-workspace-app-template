/**
 * The direct path kit (direct-path-kit/) is what DIRECT-PATH.md tells a
 * client to copy into a code builder app. This test holds it to three things:
 *
 * 1. Its copies of protocol.mjs, identity-token.mjs and authorize.mjs are
 *    byte for byte the reference's (embedded-team-app). No fork, ever.
 * 2. Its gate answers every case the same way embedded-team-app does.
 * 3. The guide's code shows the kit's gate, as the kit exports it.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { mintExampleToken } from "../embedded-team-app/test-support.mjs";
import { createWorkspaceGate } from "./direct-path-kit/workspace-gate.mjs";

const SLUG = "clientapp";
const EMBED_KEY = "direct-path-embed-key-for-tests-only";
const API_KEY = "direct-path-service-key-for-tests-only";
const COMPANY = "org-0000aaaa1111bbbb";
const MEMBER = "member@example.com";
const WORKSPACE = "https://workspace.xray.tech";

const read = (path) => readFileSync(new URL(path, import.meta.url));

describe("the direct path kit is the reference, not a fork", () => {
  for (const [kit, reference] of [
    ["./direct-path-kit/protocol.mjs", "../embedded-team-app/public/protocol.mjs"],
    ["./direct-path-kit/identity-token.mjs", "../embedded-team-app/identity-token.mjs"],
    ["./direct-path-kit/authorize.mjs", "../embedded-team-app/authorize.mjs"],
  ]) {
    test(`${kit.split("/").pop()} is byte for byte ${reference}`, () => {
      assert.ok(read(kit).equals(read(reference)), `${kit} drifted: copy ${reference} over it`);
    });
  }

  test("the kit imports nothing but itself, node:* and zod", () => {
    for (const file of ["workspace-gate.mjs", "identity-token.mjs", "authorize.mjs", "protocol.mjs"]) {
      const source = read(`./direct-path-kit/${file}`).toString();
      for (const [, from] of source.matchAll(/^import [^;]*? from "([^"]+)";/gms)) {
        assert.ok(from.startsWith("./") || from.startsWith("node:") || from === "zod", `${file} imports ${from}`);
        if (from.startsWith("./")) assert.ok(!from.includes("/", 2), `${file} reaches outside the kit: ${from}`);
      }
    }
  });

  test("DIRECT-PATH.md shows the kit's gate, as the kit exports it", () => {
    const guide = read("./DIRECT-PATH.md").toString();
    const blocks = [...guide.matchAll(/```js\n([\s\S]*?)```/g)].map((m) => m[1]);
    const usage = blocks.filter((block) => block.includes("createWorkspaceGate("));
    assert.equal(usage.length, 1, "DIRECT-PATH.md must carry exactly one gate example");
    assert.match(usage[0], /import \{ createWorkspaceGate \} from "\.\/workspace-kit\/workspace-gate\.mjs";/);
    for (const option of ["slug", "embedKeys", "workspaceOrigin", "workspaceApiKey"]) assert.match(usage[0], new RegExp(`\\b${option}:`));
    assert.ok(!/verifyIdentityToken|authorizeRequest/.test(usage[0]), "the guide no longer carries its own copy of the gate");
  });

  test("a gate that could not check anything refuses to start", () => {
    const good = { slug: SLUG, embedKeys: [EMBED_KEY], workspaceOrigin: WORKSPACE, workspaceApiKey: API_KEY };
    assert.equal(typeof createWorkspaceGate(good), "function");
    for (const bad of [
      undefined,
      { ...good, slug: undefined },
      { ...good, slug: "Has Spaces" },
      { ...good, embedKeys: [] },
      { ...good, embedKeys: ["short"] },
      { ...good, workspaceApiKey: undefined },
      { ...good, workspaceApiKey: EMBED_KEY },
      { ...good, workspaceOrigin: "http://workspace.xray.tech" },
      { ...good, workspaceOrigin: "https://workspace.xray.tech/" },
      { ...good, workspaceOrigin: "not a url" },
    ]) {
      assert.throws(() => createWorkspaceGate(bad), /workspace gate:/, JSON.stringify(bad));
    }
  });
});

const nowSeconds = () => Math.floor(Date.now() / 1000);
const bearer = (options = {}) => ({
  headers: {
    authorization: `Bearer ${mintExampleToken(EMBED_KEY, { aud: SLUG, sub: MEMBER, companyId: COMPANY, scope: ["read"], now: nowSeconds(), ...options })}`,
  },
});

/** What the workspace's authorize callback answers, for the next call. */
let answer;
let calls = 0;

function allow(orgRole) {
  return () =>
    new Response(
      JSON.stringify({
        data: {
          active: true,
          subject: { email: MEMBER, companyId: COMPANY },
          access: { orgRole, deptSlugs: [], roleSlugs: [], permissions: [] },
          expiresAt: new Date(Date.now() + 120_000).toISOString(),
          asOf: new Date().toISOString(),
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
}

describe("the kit's gate answers as embedded-team-app does", () => {
  const gate = createWorkspaceGate({
    slug: SLUG,
    embedKeys: [EMBED_KEY],
    workspaceOrigin: WORKSPACE,
    workspaceApiKey: API_KEY,
    fetchImpl: async (url, init) => {
      calls += 1;
      assert.equal(url, `${WORKSPACE}/api/v1/registry/${SLUG}/authorize`);
      assert.equal(init.headers["X-Workspace-Api-Key"], API_KEY);
      return answer();
    },
  });

  test("no token, a forged one, or an expired one is a 401", async () => {
    assert.deepEqual(await gate({ headers: {} }), { status: 401, code: "UNAUTHENTICATED" });
    const forged = { headers: { authorization: `Bearer ${mintExampleToken("not-the-key-at-all-for-tests", { aud: SLUG, sub: MEMBER, companyId: COMPANY })}` } };
    assert.equal((await gate(forged)).status, 401);
    assert.deepEqual(await gate(bearer({ now: nowSeconds() - 600, ttlSeconds: 60 })), { status: 401, code: "TOKEN_EXPIRED" });
  });

  test("a read gets the token's identity and never calls the workspace", async () => {
    calls = 0;
    assert.deepEqual(await gate(bearer()), { access: { email: MEMBER, companyId: COMPANY, isAdmin: false } });
    assert.equal(calls, 0);
  });

  test("an org-export token is never a way in, read or write", async () => {
    calls = 0;
    for (const write of [false, true]) {
      assert.deepEqual(await gate(bearer({ scope: ["org-export"] }), { write }), { status: 403, code: "SCOPE_INSUFFICIENT" });
    }
    assert.equal(calls, 0);
  });

  test("a demo or placeholder organization is refused", async () => {
    for (const companyId of ["demo-org-0001", "probe_00000000", "sample-org-1234"]) {
      assert.deepEqual(await gate(bearer({ companyId })), { status: 403, code: "TENANT_NOT_ELIGIBLE" }, companyId);
    }
  });

  test("a read only token never writes, and the workspace is not asked", async () => {
    calls = 0;
    assert.deepEqual(await gate(bearer({ scope: ["read"] }), { write: true }), { status: 403, code: "SCOPE_INSUFFICIENT" });
    assert.equal(calls, 0);
  });

  test("a write takes the CURRENT role from the workspace", async () => {
    answer = allow("ADMIN");
    assert.equal((await gate(bearer({ scope: ["embed"] }), { write: true })).access.isAdmin, true);
    answer = allow("MEMBER");
    assert.equal((await gate(bearer({ scope: ["embed"] }), { write: true })).access.isAdmin, false);
  });

  test("the workspace saying no is a 403; not being able to ask is a 503, never an allow", async () => {
    answer = () => new Response("{}", { status: 403 });
    assert.deepEqual(await gate(bearer({ scope: ["embed"] }), { write: true }), { status: 403, code: "NOT_AUTHORIZED" });
    for (const broken of [
      () => { throw new TypeError("fetch failed"); },
      () => new Response("{}", { status: 500 }),
      () => new Response("{}", { status: 429 }),
      () => new Response("not json", { status: 200 }),
    ]) {
      answer = broken;
      assert.deepEqual(await gate(bearer({ scope: ["embed"] }), { write: true }), { status: 503, code: "AUTHORIZATION_UNAVAILABLE" });
    }
  });
});
