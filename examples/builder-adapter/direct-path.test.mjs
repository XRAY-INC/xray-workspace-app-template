/**
 * DIRECT-PATH.md hands clients a server `gate` to paste into their app. A
 * snippet nobody runs drifts, so this test lifts it out of the guide verbatim
 * and holds it to the same answers embedded-team-app gives.
 *
 * Only the two import paths are rewritten (to the embedded example's real
 * files); every other character is the guide's own.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";

import { mintExampleToken } from "../embedded-team-app/test-support.mjs";

const SLUG = "clientapp";
const EMBED_KEY = "direct-path-embed-key-for-tests-only";
const API_KEY = "direct-path-service-key-for-tests-only";
const COMPANY = "org-0000aaaa1111bbbb";
const MEMBER = "member@example.com";

function gateSource() {
  const guide = readFileSync(new URL("./DIRECT-PATH.md", import.meta.url), "utf8");
  const blocks = [...guide.matchAll(/```js\n([\s\S]*?)```/g)].map((m) => m[1]);
  const matches = blocks.filter((block) => block.includes("export async function gate("));
  assert.equal(matches.length, 1, "DIRECT-PATH.md must carry exactly one gate snippet");
  const embedded = (file) => pathToFileURL(new URL(`../embedded-team-app/${file}`, import.meta.url).pathname).href;
  const source = matches[0]
    .replace('"./identity-token.mjs"', JSON.stringify(embedded("identity-token.mjs")))
    .replace('"./authorize.mjs"', JSON.stringify(embedded("authorize.mjs")));
  assert.ok(!source.includes('"./'), "the gate snippet imports only identity-token.mjs and authorize.mjs");
  return source;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);
const bearer = (options = {}) => ({
  headers: {
    authorization: `Bearer ${mintExampleToken(EMBED_KEY, { aud: SLUG, sub: MEMBER, companyId: COMPANY, scope: ["read"], now: nowSeconds(), ...options })}`,
  },
});

/** What the workspace's authorize callback answers, for the next call. */
let answer;
let calls = 0;
const realFetch = globalThis.fetch;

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

describe("DIRECT-PATH.md server gate, run as written", () => {
  let gate;
  let dir;

  before(async () => {
    process.env.WORKSPACE_SLUG = SLUG;
    process.env.WORKSPACE_EMBED_KEY = EMBED_KEY;
    process.env.WORKSPACE_API_KEY = API_KEY;
    globalThis.fetch = async (url, init) => {
      calls += 1;
      assert.equal(url, `https://workspace.xray.tech/api/v1/registry/${SLUG}/authorize`);
      assert.equal(init.headers["X-Workspace-Api-Key"], API_KEY);
      return answer();
    };
    dir = mkdtempSync(join(tmpdir(), "direct-path-gate-"));
    const file = join(dir, "gate.mjs");
    writeFileSync(file, gateSource());
    ({ gate } = await import(pathToFileURL(file).href));
  });

  after(() => {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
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
