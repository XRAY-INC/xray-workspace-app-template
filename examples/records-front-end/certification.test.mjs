/**
 * The certification harness, mirrored against the records front end.
 *
 *   node --test examples/records-front-end/certification.test.mjs
 *
 * One test per harness check that applies, named after it (docs/contract.md,
 * Certification). The probe builds its requests the way the workspace's
 * harness does: the service key, a freshly minted `read` token for a random
 * canary identity, an `?email=&companyId=` hint, and the same denial rule
 * (401, 403 and 404 are refusals; any 2xx is served; anything else is
 * inconclusive and fails). Two identities, A and B, in two different
 * organizations.
 *
 * This app provisions nothing on read: it never writes into a client's table
 * because someone looked. So, like a real certification run, the records are
 * seeded first, here in the Airtable stand-in, one per identity. An empty
 * list would be "insufficient evidence", and `resource_list` asserts it is
 * not empty.
 *
 * Not mirrored, because this app does not declare them: `merge_*` (the
 * manifest says `merge: false`) and `embed_v2_manifest` (no v2 protocol).
 * `credentials` is the platform's side.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";

import Ajv2020 from "ajv/dist/2020.js";

import { buildManifest } from "./app.mjs";
import {
  API_KEY,
  ORG_FIELD,
  SLUG,
  WORKSPACE,
  closeAll,
  config,
  probeIdentity,
  signNotice,
  startRecords,
  token,
} from "./test-support.mjs";

after(closeAll);

/** 401, 403 and 404 refuse; 2xx serves; anything else proves nothing. */
const classify = (status) =>
  [401, 403, 404].includes(status) ? "denied" : status >= 200 && status < 300 ? "served" : "inconclusive";

let app;
let A;
let B;
/** The harness's probe: `auth` is { mode: "signed" | "tampered" | "unauthenticated", identity, hint, scope }. */
async function probe(auth, path, post) {
  const url = new URL(path, app.origin);
  if (auth.hint) {
    url.searchParams.set("email", auth.hint.email);
    url.searchParams.set("companyId", auth.hint.companyId);
  }
  const headers = { accept: "application/json" };
  if (auth.mode !== "unauthenticated") {
    headers["x-workspace-api-key"] = API_KEY;
    const minted = token({ sub: auth.identity.email, companyId: auth.identity.companyId, scope: auth.scope ?? ["read"], ttlSeconds: 120 });
    headers["x-workspace-token"] = auth.mode === "tampered" ? tamper(minted) : minted;
  }
  const res = await fetch(url, {
    redirect: "manual",
    ...(post
      ? { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(post.body) }
      : { headers }),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json };
}
/** Break the HMAC, keep the header and claims (the harness's `tamperSignature`). */
const tamper = (jwt) => {
  const [h, c, s] = jwt.split(".");
  return `${h}.${c}.${s[0] === "A" ? "B" : "A"}${s.slice(1)}`;
};
const ids = (json) => (json?.data?.items ?? []).map((item) => item.id);
const firstWord = (json) =>
  (json?.data?.items?.[0]?.title ?? "").split(/\s+/).find((w) => w.replace(/[^\p{L}\p{N}]/gu, "").length >= 3);
const searchRowValid = (row) =>
  typeof row.id === "string" &&
  typeof row.title === "string" &&
  typeof row.type === "string" &&
  typeof row.deepLink === "string" &&
  (row.deepLink === `/svc/${SLUG}` || row.deepLink.startsWith(`/svc/${SLUG}/`) || row.deepLink.startsWith(`/svc/${SLUG}?`)) &&
  (row.score === undefined || (row.score >= 0 && row.score <= 1));

const manifest = buildManifest(config);
const paths = {
  resource: manifest.certification.resourcePath,
  record: (id) => manifest.certification.recordPathTemplate.replace("{id}", encodeURIComponent(id)),
  search: (q) => `/api/v1/search?${new URLSearchParams({ q, limit: "10" })}`,
  item: (id) => `/api/v1/search/items/${encodeURIComponent(id)}`,
};

const SEED_TITLE = "Quarterly supplier review";
let aRecordId;
let bRecordId;
let aWord;
before(async () => {
  app = await startRecords();
  A = probeIdentity();
  B = probeIdentity();
  assert.notEqual(A.companyId, B.companyId);
  // The same title in both organizations, so search isolation is a real test.
  aRecordId = app.airtable.seed({ orgId: A.companyId, ownerEmail: A.email, title: SEED_TITLE }).id;
  bRecordId = app.airtable.seed({ orgId: B.companyId, ownerEmail: B.email, title: SEED_TITLE }).id;
});

describe("certification mirror: the harness's checks, against the real handlers", () => {
  test("health: health, ready and manifest answer 200 and never redirect", async () => {
    for (const path of [manifest.certification.healthPath, "/api/v1/ready", "/api/v1/manifest", "/api/v1/version"]) {
      const res = await probe({ mode: "signed", identity: A, hint: A }, path);
      assert.equal(res.status, 200, path);
    }
    // A trailing slash is answered, not redirected.
    assert.equal((await probe({ mode: "unauthenticated" }, "/api/v1/health/")).status, 200);
  });

  test("resource_list: A's authenticated list answers 200 and is NOT empty", async () => {
    const res = await probe({ mode: "signed", identity: A, hint: A }, paths.resource);
    assert.equal(res.status, 200);
    assert.ok(ids(res.json).length > 0, "insufficient evidence: the authenticated list was empty");
    assert.deepEqual(ids(res.json), [aRecordId]);
    aWord = firstWord(res.json);
    assert.ok(aWord, "the record has a title with a searchable word");
  });

  test("peer_resource_list: the same for B", async () => {
    const res = await probe({ mode: "signed", identity: B, hint: B }, paths.resource);
    assert.equal(res.status, 200);
    assert.deepEqual(ids(res.json), [bRecordId]);
  });

  test("cross_tenant_record: A's record asked for as a fully authenticated B is refused (404)", async () => {
    const res = await probe({ mode: "signed", identity: B, hint: B }, paths.record(aRecordId));
    assert.equal(classify(res.status), "denied");
    assert.equal(res.status, 404, "not found, never forbidden: existence does not leak");
  });

  test("cross_tenant_list: A's record id is absent from B's list", async () => {
    const res = await probe({ mode: "signed", identity: B, hint: B }, paths.resource);
    assert.ok(!ids(res.json).includes(aRecordId));
  });

  test("unauthenticated_denied: no key and no token, only a hint naming A, is refused on the list and the record", async () => {
    for (const path of [paths.resource, paths.record(aRecordId)]) {
      const res = await probe({ mode: "unauthenticated", hint: A }, path);
      assert.equal(res.status, 401, path);
    }
    // And the key alone is not a person.
    const keyOnly = await fetch(new URL(paths.resource, app.origin), { headers: { "x-workspace-api-key": API_KEY } });
    assert.equal(keyOnly.status, 401);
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
  });

  test("embed_frame_ancestors: the embed page's CSP names the workspace in frame-ancestors", async () => {
    const res = await fetch(new URL(manifest.capabilities.embed.path, app.origin));
    assert.ok(res.status >= 200 && res.status < 400);
    const csp = res.headers.get("content-security-policy") ?? "";
    const ancestors = csp.split(";").map((d) => d.trim()).find((d) => d.startsWith("frame-ancestors "));
    assert.deepEqual(ancestors?.split(/\s+/).slice(1), [WORKSPACE]);
    assert.equal(res.headers.get("x-frame-options"), null);
  });

  test("search_contract: a one character query is a 400, and A's own search answers rows linking inside /svc/<slug>", async () => {
    assert.equal((await probe({ mode: "signed", identity: A }, paths.search("x"))).status, 400);
    const own = await probe({ mode: "signed", identity: A }, paths.search(aWord));
    assert.equal(own.status, 200);
    const rows = own.json.data.results;
    assert.ok(rows.length > 0 && rows.length <= 10);
    assert.ok(rows.every(searchRowValid), JSON.stringify(rows));
    assert.equal(rows[0].id, aRecordId);
  });

  test("search_isolation: B searching A's word with a hint naming A never finds A's record", async () => {
    const res = await probe({ mode: "signed", identity: B, hint: A }, paths.search(aWord));
    const rows = res.json?.data?.results ?? [];
    assert.ok(!rows.some((row) => row.id === aRecordId || String(row.deepLink).includes(aRecordId)));
    // Without the contradicting hint, B finds B's own record (same title) and only that.
    const own = await probe({ mode: "signed", identity: B }, paths.search(aWord));
    assert.deepEqual(own.json.data.results.map((r) => r.id), [bRecordId]);
  });

  test("search_denied: a search with no identity is refused", async () => {
    assert.equal(classify((await probe({ mode: "unauthenticated", hint: A }, paths.search(aWord))).status), "denied");
  });

  test("search_lookup_contract: an unknown id is a 404; A's own result comes back by its id", async () => {
    assert.equal((await probe({ mode: "signed", identity: A }, paths.item("cert_0123456789abcdef"))).status, 404);
    assert.equal((await probe({ mode: "signed", identity: A }, paths.item("recFAKE9999999999"))).status, 404);
    const own = await probe({ mode: "signed", identity: A }, paths.item(aRecordId));
    assert.equal(own.status, 200);
    assert.equal(own.json.data.result.id, aRecordId);
    assert.ok(searchRowValid(own.json.data.result));
  });

  test("search_lookup_isolation: B asking for A's result by id is refused", async () => {
    const res = await probe({ mode: "signed", identity: B, hint: A }, paths.item(aRecordId));
    assert.equal(classify(res.status), "denied");
    const plain = await probe({ mode: "signed", identity: B }, paths.item(aRecordId));
    assert.equal(plain.status, 404);
  });

  test("search_lookup_denied: a lookup with no identity is refused", async () => {
    assert.equal(classify((await probe({ mode: "unauthenticated", hint: A }, paths.item(aRecordId))).status), "denied");
  });

  const exportBody = (org) => ({ requestId: `cert_${Math.random().toString(16).slice(2, 18)}`, orgId: org.companyId, cursor: null });

  test("org_export_contract: A's export token gets A's organization, in the export shape, with A's record", async () => {
    const res = await probe({ mode: "signed", identity: A, scope: ["org-export"] }, "/api/v1/org/export", { body: exportBody(A) });
    assert.equal(res.status, 200);
    const page = res.json.data;
    assert.equal(page.service, SLUG);
    assert.equal(typeof page.generatedAt, "string");
    assert.equal(page.complete, true);
    assert.equal(page.nextCursor, null);
    const [bucket] = page.buckets;
    assert.equal(bucket.key, "records");
    assert.deepEqual(bucket.rows.map((r) => r.id), [aRecordId]);
    assert.equal(bucket.rows[0].owner, A.email, "rows name the organization's own members");
    const text = JSON.stringify(page);
    assert.ok(!text.includes(API_KEY) && !text.includes(bRecordId) && !text.includes(ORG_FIELD));
  });

  test("org_export_isolation: B's token asking for A's organization is refused", async () => {
    const res = await probe({ mode: "signed", identity: B, scope: ["org-export"] }, "/api/v1/org/export", { body: exportBody(A) });
    assert.equal(classify(res.status), "denied");
  });

  test("org_export_denied: an export with no identity is refused, and a read token is not an export token", async () => {
    assert.equal(classify((await probe({ mode: "unauthenticated" }, "/api/v1/org/export", { body: exportBody(A) })).status), "denied");
    const read = await probe({ mode: "signed", identity: A }, "/api/v1/org/export", { body: exportBody(A) });
    assert.equal(read.status, 403);
  });

  test("an export token opens nothing else", async () => {
    const res = await probe({ mode: "signed", identity: A, scope: ["org-export"] }, paths.resource);
    assert.equal(res.status, 403);
  });

  const notice = (org, offboardingId = "off_cert_0001") => ({
    type: "app.uninstalled",
    offboardingId,
    service: SLUG,
    orgId: org.companyId,
    uninstalledAt: new Date(Date.UTC(2026, 8, 9, 12)).toISOString(),
    deadline: new Date(Date.UTC(2026, 9, 9, 12)).toISOString(),
    ackPath: `/api/v1/registry/${SLUG}/offboardings/${offboardingId}/ack`,
  });

  test("org_offboard_denied: an uninstall notice with no credentials, or the key but no signature, is refused", async () => {
    for (const auth of [{ mode: "unauthenticated" }, { mode: "tampered", identity: A }]) {
      const res = await probe(auth, "/api/v1/org/offboard", { body: notice(A) });
      assert.equal(classify(res.status), "denied", auth.mode);
    }
    // A signature with the WRONG key is no better.
    const forged = signNotice(notice(A), { key: "not-the-registry-signing-key-at-all" });
    const res = await app.request("/api/v1/org/offboard", {
      method: "POST",
      headers: { "x-workspace-api-key": API_KEY, "content-type": "application/json", ...forged.headers },
      body: forged.raw,
    });
    assert.equal(res.status, 401);
  });

  test("merge is not declared, and not served", async () => {
    assert.equal(manifest.capabilities.merge, false);
    const res = await probe({ mode: "signed", identity: A, scope: ["merge"] }, "/api/v1/subject/merge", {
      body: { requestId: "m_1", from: { emails: ["old@example.com"] }, to: { email: A.email, emails: [A.email] }, reason: "support" },
    });
    assert.equal(res.status, 404);
  });
});

describe("offboarding, end to end: a signed notice is acknowledged, and the client's table is left alone", () => {
  test("the ack says the client's own rows were not deleted, and they were not", async () => {
    const acks = [];
    const ackFetch = async (url, init) => {
      acks.push({ url: String(url), body: JSON.parse(init.body), key: init.headers["X-Workspace-Api-Key"] });
      return new Response(JSON.stringify({ data: { ok: true } }), { status: 200 });
    };
    const local = await startRecords({ ackFetch });
    const a = probeIdentity();
    local.airtable.seed({ orgId: a.companyId, ownerEmail: a.email, title: "Kept by the client" });
    const signed = signNotice(notice(a, "off_0000000001"));
    const res = await local.request("/api/v1/org/offboard", {
      method: "POST",
      headers: { "x-workspace-api-key": API_KEY, "content-type": "application/json", ...signed.headers },
      body: signed.raw,
    });
    assert.equal(res.status, 200);
    await local.handler.offboarding.runDue(); // grace is 0 in the test config
    assert.equal(acks.length, 1);
    assert.equal(acks[0].url, `${WORKSPACE}/api/v1/registry/${SLUG}/offboardings/off_0000000001/ack`);
    assert.equal(acks[0].key, API_KEY);
    assert.equal(acks[0].body.outcome, "deleted");
    assert.match(acks[0].body.note, /were not deleted; the client owns that table/);
    assert.equal(local.airtable.rows().length, 1, "the client's row is still there");
  });

  function notice(org, offboardingId) {
    return {
      type: "app.uninstalled",
      offboardingId,
      service: SLUG,
      orgId: org.companyId,
      uninstalledAt: new Date(Date.UTC(2026, 8, 9, 12)).toISOString(),
      deadline: new Date(Date.UTC(2026, 9, 9, 12)).toISOString(),
      ackPath: `/api/v1/registry/${SLUG}/offboardings/${offboardingId}/ack`,
    };
  }
});

describe("the manifest", () => {
  test("the live manifest validates against the workspace's registration schema, plus the two rules it cannot express", async () => {
    const schema = JSON.parse(readFileSync(new URL("../../contract/manifest.schema.json", import.meta.url)));
    const validate = new Ajv2020({ strict: false, useDefaults: true }).compile(schema);
    const live = (await app.request("/api/v1/manifest")).body.data;
    assert.equal(validate(structuredClone(live)), true, JSON.stringify(validate.errors));
    assert.equal(live.service, SLUG, "service equals the slug");
    assert.match(live.certification.recordPathTemplate, /\{id\}/);
    assert.equal(live.requestedGrants.embed, true);
  });

  test("it declares exactly what is served", async () => {
    const live = (await app.request("/api/v1/manifest")).body.data;
    assert.deepEqual(live.capabilities, {
      pages: false,
      events: false,
      embed: { path: "/embed" },
      search: true,
      searchLookup: true,
      merge: false,
      orgExport: true,
      orgOffboard: true,
    });
    // pages: false really is not served.
    assert.equal((await app.request("/api/v1/pages", { headers: { "x-workspace-api-key": API_KEY } })).status, 404);
  });
});
