/**
 * The records front end's own rules.
 *
 *   node --test examples/records-front-end/records.test.mjs
 *
 * Config, the Airtable transport (formula escaping first: it is the main
 * risk), tenancy, the scope / authorize / 503 split, and what the audit
 * events may carry. Against the Airtable stand-in only.
 */
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";

import { parseRecordsConfig } from "./config.mjs";
import { formulaString, scopeFormula } from "./transport.mjs";
import {
  AIRTABLE_TOKEN,
  API_KEY,
  COMPANY_A,
  COMPANY_B,
  EMBED_KEY,
  EXTRA_FIELD,
  MEMBER,
  ORG_FIELD,
  OWNER_FIELD,
  SIGNING_KEY,
  TEST_ENV,
  TITLE_FIELD,
  WORKSPACE,
  airtableTransport,
  closeAll,
  fetchInto,
  idempotencyKey,
  newFake,
  readToken,
  startRecords,
  stubAuthorize,
  token,
} from "./test-support.mjs";

after(closeAll);

const COLLEAGUE = "colleague@example.com";

// ── config ──────────────────────────────────────────────────────────────────

describe("config: refuse to start rather than run half configured", () => {
  const issuesFor = (overrides) => {
    const parsed = parseRecordsConfig({ ...TEST_ENV, ...overrides });
    assert.equal(parsed.ok, false, "expected a refusal");
    return parsed.issues;
  };

  test("the test environment parses, with the documented defaults", () => {
    const parsed = parseRecordsConfig(TEST_ENV);
    assert.equal(parsed.ok, true, parsed.issues?.join("; "));
    assert.equal(parsed.config.port, 4804);
    assert.equal(parsed.config.vendor.apiBase, "https://api.airtable.com");
    assert.deepEqual([...parsed.config.fields.extra], [EXTRA_FIELD]);
  });

  test("every required secret is required, and an issue names the variable, never a value", () => {
    for (const name of ["RECORDS_EMBED_KEY", "RECORDS_WORKSPACE_API_KEY", "RECORDS_SIGNING_KEY", "RECORDS_AIRTABLE_TOKEN"]) {
      const issues = issuesFor({ [name]: undefined });
      assert.ok(issues.some((issue) => issue.startsWith(name)), `${name}: ${issues}`);
    }
    const all = JSON.stringify(issuesFor({ RECORDS_WORKSPACE_ORIGIN: "http://workspace.example.com" }));
    for (const secret of [EMBED_KEY, API_KEY, SIGNING_KEY, AIRTABLE_TOKEN]) assert.ok(!all.includes(secret));
  });

  test("secrets are pairwise distinct, the vendor token included", () => {
    assert.ok(issuesFor({ RECORDS_AIRTABLE_TOKEN: API_KEY }).some((i) => i.includes("must differ from RECORDS_WORKSPACE_API_KEY")));
    assert.ok(issuesFor({ RECORDS_SIGNING_KEY: EMBED_KEY }).some((i) => i.includes("must differ from RECORDS_EMBED_KEY")));
    assert.ok(issuesFor({ RECORDS_EMBED_KEY: "too-short" }).some((i) => i.startsWith("RECORDS_EMBED_KEY")));
  });

  test("https origins only; loopback http only when opted in; origins carry no path", () => {
    assert.ok(issuesFor({ RECORDS_WORKSPACE_ORIGIN: "http://workspace.example.com" }).length > 0);
    assert.ok(issuesFor({ RECORDS_AIRTABLE_API_BASE: "http://api.airtable.com" }).length > 0);
    assert.ok(issuesFor({ RECORDS_AIRTABLE_API_BASE: "https://api.airtable.com/v0" }).length > 0);
    assert.ok(issuesFor({ RECORDS_WORKSPACE_ORIGIN: "http://127.0.0.1:3000" }).length > 0);
    const loopback = parseRecordsConfig({
      ...TEST_ENV,
      RECORDS_WORKSPACE_ORIGIN: "http://127.0.0.1:3000",
      RECORDS_ALLOW_INSECURE_LOOPBACK: "true",
    });
    assert.equal(loopback.ok, true);
  });

  test("a field name that could break out of {...} in a formula is refused at startup", () => {
    for (const bad of ["Org}", 'Org"', "Org\\", "{Org", "Org) OR TRUE(", "Org\nX"]) {
      assert.ok(issuesFor({ RECORDS_ORG_FIELD: bad }).some((i) => i.startsWith("RECORDS_ORG_FIELD")), JSON.stringify(bad));
    }
    assert.ok(issuesFor({ RECORDS_EXTRA_FIELDS: "Notes,Bad}Field" }).some((i) => i.startsWith("RECORDS_EXTRA_FIELDS")));
  });

  test("the org, owner, title and extra columns are all different, without regard to case", () => {
    assert.ok(issuesFor({ RECORDS_OWNER_FIELD: ORG_FIELD.toUpperCase() }).length > 0);
    // An extra field that IS the org column would let a body write the tenant.
    assert.ok(issuesFor({ RECORDS_EXTRA_FIELDS: `Notes,${ORG_FIELD.toLowerCase()}` }).length > 0);
    assert.ok(issuesFor({ RECORDS_TITLE_FIELD: OWNER_FIELD }).length > 0);
  });

  test("an Airtable id that is not an id is refused, and the vendor must be a known one", () => {
    assert.ok(issuesFor({ RECORDS_AIRTABLE_BASE_ID: "app/../tbl" }).length > 0);
    assert.ok(issuesFor({ RECORDS_AIRTABLE_TABLE_ID: "tblshort" }).length > 0);
    assert.ok(issuesFor({ RECORDS_VENDOR: "zapier" }).length > 0);
  });
});

// ── transport: formula injection ────────────────────────────────────────────

describe("transport: the filter formula cannot be widened", () => {
  test("the exact formula strings the transport builds", () => {
    assert.equal(
      scopeFormula({ orgField: ORG_FIELD, ownerField: OWNER_FIELD, orgId: COMPANY_A }),
      'AND({Workspace Org}="org-0000aaaa1111bbbb")',
    );
    assert.equal(
      scopeFormula({ orgField: ORG_FIELD, ownerField: OWNER_FIELD, orgId: COMPANY_A, ownerEmail: MEMBER }),
      'AND({Workspace Org}="org-0000aaaa1111bbbb",{Created By}="member@example.com")',
    );
  });

  test("string literals are never escaped: anything that could end or bend one is refused", () => {
    assert.equal(formulaString("o'brien@example.com"), '"o\'brien@example.com"');
    for (const bad of ['a"b', "a\\b", "", "a\nb", "a\u0000b", "a\u2028b", "a\u201cb", "a\u2019b", "x".repeat(255), 42, null]) {
      assert.equal(formulaString(bad), null, JSON.stringify(bad));
    }
  });

  test("a hostile org id is refused before anything is sent", async () => {
    const fetchImpl = fetchInto(newFake());
    const transport = airtableTransport(fetchImpl);
    for (const orgId of ['org-aaaa") OR TRUE() OR ("', "org-aaaa\\", "demo", "probe-0000aaaa1111", "x", ""]) {
      const answer = await transport.listRecords({ orgId, limit: 10 });
      assert.deepEqual(answer, { ok: false, reason: "invalid_org" }, orgId);
      const created = await transport.createRecord({ orgId, ownerEmail: MEMBER, fields: { [TITLE_FIELD]: "x" } });
      assert.equal(created.reason, "invalid_org");
    }
    assert.equal(fetchImpl.requests.length, 0, "nothing reached the vendor");
  });

  test("a hostile owner email is refused before anything is sent, and matches nothing", async () => {
    const fake = newFake();
    fake.seed({ orgId: COMPANY_A, ownerEmail: MEMBER, title: "Mine" });
    fake.seed({ orgId: COMPANY_B, ownerEmail: "someone@example.com", title: "Other org" });
    const fetchImpl = fetchInto(fake);
    const transport = airtableTransport(fetchImpl);
    for (const email of ['x") OR TRUE() OR ("@example.com', 'x\\") OR TRUE() OR (\\"@example.com', 'a"),{Workspace Org}!=("@example.com']) {
      assert.deepEqual(await transport.listRecords({ orgId: COMPANY_A, ownerEmail: email, limit: 10 }), { ok: false, reason: "invalid_owner" }, email);
      const created = await transport.createRecord({ orgId: COMPANY_A, ownerEmail: email, fields: { [TITLE_FIELD]: "x" } });
      assert.equal(created.reason, "invalid_owner", email);
    }
    assert.equal(fetchImpl.requests.length, 0, "nothing reached the vendor");
  });

  test("the stand-in is strict: an UNescaped formula is refused, so the test above is not vacuous", async () => {
    const fake = newFake();
    const naive = 'AND({Workspace Org}="org-0000aaaa1111bbbb",{Created By}="x") OR TRUE() OR ("@example.com")';
    const answer = await fake.api({
      method: "GET",
      url: `https://api.airtable.com/v0/appFAKEBASE000001/tblFAKETABLE00001?${new URLSearchParams({ filterByFormula: naive })}`,
      headers: { Authorization: `Bearer ${AIRTABLE_TOKEN}` },
    });
    assert.equal(answer.status, 422);
  });
});

// ── transport: every failure is a refusal, and the token never travels ──────

describe("transport: failures are refusals, and the token stays in one header", () => {
  const stubFetch = (respond) => {
    const fn = async (url, init) => {
      fn.calls.push({ url: String(url), init });
      return respond(url, init);
    };
    fn.calls = [];
    return fn;
  };
  const list = (fetchImpl, extra = {}) => airtableTransport(fetchImpl, extra).listRecords({ orgId: COMPANY_A, limit: 10 });

  test("non-2xx answers map to fixed reasons, and a redirect is never followed", async () => {
    const cases = [
      [401, "vendor_denied"],
      [403, "vendor_denied"],
      [404, "not_found"],
      [422, "rejected"],
      [429, "rate_limited"],
      [500, "unavailable"],
      [503, "unavailable"],
      [302, "redirect"],
    ];
    for (const [status, reason] of cases) {
      const fetchImpl = stubFetch(
        () =>
          new Response(JSON.stringify({ error: { message: `upstream says ${AIRTABLE_TOKEN}` } }), {
            status,
            headers: status === 302 ? { location: "https://elsewhere.example.com/" } : {},
          }),
      );
      const answer = await list(fetchImpl);
      assert.deepEqual(answer, { ok: false, reason }, String(status));
      assert.equal(fetchImpl.calls[0].init.redirect, "manual");
    }
  });

  test("a timeout is a refusal", async () => {
    // AbortSignal.timeout's timer does not hold the event loop open; this one does.
    const hang = (url, init) =>
      new Promise((resolve, reject) => {
        const keepAlive = setTimeout(() => reject(new Error("the timeout never fired")), 2_000);
        init.signal.addEventListener("abort", () => {
          clearTimeout(keepAlive);
          reject(init.signal.reason);
        });
      });
    const answer = await list(stubFetch(hang), { timeoutMs: 30 });
    assert.deepEqual(answer, { ok: false, reason: "timeout" });
  });

  test("a network error is a refusal, and its message (here carrying the token) is dropped", async () => {
    const answer = await list(
      stubFetch(() => {
        throw new TypeError(`connect failed for Bearer ${AIRTABLE_TOKEN}`);
      }),
    );
    assert.deepEqual(answer, { ok: false, reason: "network" });
  });

  test("malformed, mis-shaped and oversized bodies are refusals", async () => {
    const body = (text, headers = {}) => stubFetch(() => new Response(text, { status: 200, headers }));
    assert.equal((await list(body("not json"))).reason, "malformed");
    assert.equal((await list(body(JSON.stringify({ records: "x" })))).reason, "schema");
    assert.equal((await list(body(JSON.stringify({ records: [{ id: "../../x", createdTime: "t", fields: {} }] })))).reason, "schema");
    assert.equal((await list(body("{}", { "content-length": String(5 * 1024 * 1024) }))).reason, "too_large");
    const transport = airtableTransport(body(JSON.stringify({ id: "recFAKE0000000099", createdTime: "t", fields: {} })));
    assert.equal((await transport.getRecord("recFAKE0000000001")).reason, "schema", "a record answered for a different id");
  });

  test("the token goes in the Authorization header and nowhere else", async () => {
    const fake = newFake();
    fake.seed({ orgId: COMPANY_A, ownerEmail: MEMBER, title: "Mine" });
    const fetchImpl = fetchInto(fake);
    const transport = airtableTransport(fetchImpl);
    const results = [
      await transport.listRecords({ orgId: COMPANY_A, ownerEmail: MEMBER, limit: 5 }),
      await transport.createRecord({ orgId: COMPANY_A, ownerEmail: MEMBER, fields: { [TITLE_FIELD]: "New" } }),
      await transport.getRecord("recFAKE0000000001"),
    ];
    for (const request of fetchImpl.requests) {
      assert.equal(request.headers.Authorization, `Bearer ${AIRTABLE_TOKEN}`);
      assert.ok(!request.url.includes(AIRTABLE_TOKEN));
      assert.ok(!String(request.body ?? "").includes(AIRTABLE_TOKEN));
    }
    assert.ok(!JSON.stringify(results).includes(AIRTABLE_TOKEN));
  });

  test("getRecord sends nothing for something that is not a record id", async () => {
    const fetchImpl = fetchInto(newFake());
    const transport = airtableTransport(fetchImpl);
    for (const id of ["../tblOther/recFAKE0000000001", "recFAKE0000000001?x=1", "rec", "", null]) {
      assert.deepEqual(await transport.getRecord(id), { ok: false, reason: "not_found" });
    }
    assert.equal(fetchImpl.requests.length, 0);
  });

  test("createRecord sets org and owner itself, refuses fields naming them, and checks what came back", async () => {
    const fake = newFake();
    const fetchImpl = fetchInto(fake);
    const transport = airtableTransport(fetchImpl);
    for (const key of [ORG_FIELD, OWNER_FIELD, ORG_FIELD.toLowerCase(), ` ${OWNER_FIELD.toUpperCase()} `]) {
      const refused = await transport.createRecord({ orgId: COMPANY_A, ownerEmail: MEMBER, fields: { [TITLE_FIELD]: "x", [key]: COMPANY_B } });
      assert.deepEqual(refused, { ok: false, reason: "invalid_fields" }, key);
    }
    assert.equal(fetchImpl.requests.length, 0);
    const created = await transport.createRecord({ orgId: COMPANY_A, ownerEmail: "Member@Example.com", fields: { [TITLE_FIELD]: "x" } });
    assert.equal(created.ok, true);
    assert.equal(created.record.fields[ORG_FIELD], COMPANY_A);
    assert.equal(created.record.fields[OWNER_FIELD], MEMBER, "the owner is stored normalized");

    const liar = airtableTransport(async () =>
      new Response(JSON.stringify({ id: "recFAKE0000000042", createdTime: "t", fields: { [ORG_FIELD]: COMPANY_B, [OWNER_FIELD]: MEMBER } })),
    );
    assert.deepEqual(await liar.createRecord({ orgId: COMPANY_A, ownerEmail: MEMBER, fields: { [TITLE_FIELD]: "x" } }), {
      ok: false,
      reason: "mismatch",
    });
  });

  test("lists follow offsets up to the limit and say when they stopped short", async () => {
    const fake = newFake();
    for (let i = 0; i < 150; i += 1) fake.seed({ orgId: COMPANY_A, ownerEmail: MEMBER, title: `Row ${i}` });
    const fetchImpl = fetchInto(fake);
    const transport = airtableTransport(fetchImpl);
    const all = await transport.listRecords({ orgId: COMPANY_A, limit: 1_000 });
    assert.equal(all.records.length, 150);
    assert.equal(all.truncated, false);
    assert.equal(fetchImpl.requests.length, 2);
    const some = await transport.listRecords({ orgId: COMPANY_A, limit: 120 });
    assert.equal(some.records.length, 120);
    assert.equal(some.truncated, true);
  });
});

// ── tenancy, end to end ─────────────────────────────────────────────────────

function seedTwoOrgs(fake) {
  return {
    mine: fake.seed({ orgId: COMPANY_A, ownerEmail: MEMBER, title: "Supplier review", fields: { [EXTRA_FIELD]: "ok" } }),
    colleague: fake.seed({ orgId: COMPANY_A, ownerEmail: COLLEAGUE, title: "Supplier audit" }),
    otherOrg: fake.seed({ orgId: COMPANY_B, ownerEmail: MEMBER, title: "Supplier review" }),
  };
}

describe("tenancy: one organization, and a member's own records", () => {
  test("resources: A sees only A's own records; another org's and a colleague's are absent", async () => {
    const app = await startRecords();
    const seeded = seedTwoOrgs(app.airtable);
    const res = await app.asProxy("/api/v1/resources", readToken({ email: MEMBER, companyId: COMPANY_A }));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data.items.map((i) => i.id), [seeded.mine.id]);
    assert.equal(res.body.data.items[0].title, "Supplier review");
    assert.deepEqual(res.body.data.items[0].fields, { [EXTRA_FIELD]: "ok" });
    assert.ok(!JSON.stringify(res.body).includes(ORG_FIELD), "the org column is not echoed");
  });

  test("an id from another organization answers 404, and so does a colleague's id, like a made-up one", async () => {
    const app = await startRecords();
    const seeded = seedTwoOrgs(app.airtable);
    const asA = readToken({ email: MEMBER, companyId: COMPANY_A });
    for (const id of [seeded.otherOrg.id, seeded.colleague.id, "recFAKE9999999999", "not-an-id"]) {
      assert.equal((await app.asProxy(`/api/v1/resources/${id}`, asA)).status, 404, id);
      assert.equal((await app.asProxy(`/api/v1/search/items/${id}`, asA)).status, 404, id);
    }
    assert.equal((await app.asProxy(`/api/v1/resources/${seeded.mine.id}`, asA)).status, 200);
    // The other org's member (same email, different org) cannot read A's row either.
    const asB = readToken({ email: MEMBER, companyId: COMPANY_B });
    assert.equal((await app.asProxy(`/api/v1/resources/${seeded.mine.id}`, asB)).status, 404);
  });

  test("the page lists the whole organization and nothing outside it, marking only what is yours", async () => {
    const app = await startRecords();
    const seeded = seedTwoOrgs(app.airtable);
    const res = await app.asPage("/app/records", token());
    assert.equal(res.status, 200);
    const byId = Object.fromEntries(res.body.data.records.map((r) => [r.id, r]));
    assert.deepEqual(Object.keys(byId).sort(), [seeded.mine.id, seeded.colleague.id].sort());
    assert.equal(byId[seeded.mine.id].mine, true);
    assert.equal(byId[seeded.colleague.id].mine, false);
    assert.ok(!JSON.stringify(res.body).includes(COLLEAGUE), "who wrote a colleague's record is not shown");
  });

  test("defence in depth: a store that ignores the filter still cannot widen what anyone sees", async () => {
    const app = await startRecords();
    const seeded = seedTwoOrgs(app.airtable);
    app.airtable.settings.ignoreFilter = true;
    const own = await app.asProxy("/api/v1/resources", readToken({ email: MEMBER, companyId: COMPANY_A }));
    assert.deepEqual(own.body.data.items.map((i) => i.id), [seeded.mine.id]);
    const page = await app.asPage("/app/records", token());
    assert.ok(!page.body.data.records.some((r) => r.id === seeded.otherOrg.id));
    const search = await app.asProxy("/api/v1/search?q=supplier", readToken({ email: MEMBER, companyId: COMPANY_A }));
    assert.deepEqual(search.body.data.results.map((r) => r.id), [seeded.mine.id]);
    assert.ok(app.events.some((e) => e.type === "vendor_scope_leak"));
  });

  test("a create cannot set the organization or the owner, however it is spelled", async () => {
    const app = await startRecords();
    const create = (fields, body) =>
      app.asPage("/app/records", token(), {
        method: "POST",
        headers: { "idempotency-key": idempotencyKey() },
        body: JSON.stringify(body ?? { fields }),
      });
    for (const key of [ORG_FIELD, OWNER_FIELD, ORG_FIELD.toLowerCase(), ` ${OWNER_FIELD} `]) {
      const res = await create({ [TITLE_FIELD]: "Sneaky", [key]: COMPANY_B });
      assert.equal(res.status, 400, key);
      assert.equal(res.body.error.code, "IDENTITY_FIELD_REFUSED");
    }
    for (const body of [{ fields: { [TITLE_FIELD]: "x" }, companyId: COMPANY_B }, { fields: { [TITLE_FIELD]: "x" }, email: "x@example.com" }]) {
      assert.equal((await create(null, body)).status, 400);
    }
    assert.equal((await create({ [TITLE_FIELD]: "x", Secret: "y" })).status, 400, "only the title and the extra fields are writable");
    assert.equal((await create({ [TITLE_FIELD]: "" })).status, 400);
    assert.equal((await create({ [TITLE_FIELD]: "two\nlines" })).status, 400);
    assert.equal(app.airtable.rows().length, 0, "nothing was written");
    assert.ok(app.events.some((e) => e.type === "create_identity_field_refused"));

    const res = await create({ [TITLE_FIELD]: "  Supplier visit  ", [EXTRA_FIELD]: "Bring the badge" });
    assert.equal(res.status, 201);
    assert.equal(res.body.data.title, "Supplier visit");
    assert.equal(res.body.data.mine, true);
    const [row] = app.airtable.rows();
    assert.equal(row.fields[ORG_FIELD], COMPANY_A);
    assert.equal(row.fields[OWNER_FIELD], MEMBER);
  });
});

// ── the scope / authorize / 503 split ───────────────────────────────────────

describe("the page's gates: scope, then a real tenant, then the workspace, failing closed", () => {
  const create = (app, bearer, key = idempotencyKey()) =>
    app.asPage("/app/records", bearer, {
      method: "POST",
      headers: { "idempotency-key": key },
      body: JSON.stringify({ fields: { [TITLE_FIELD]: "A record" } }),
    });

  test("a read token never writes, and the workspace is not even asked", async () => {
    const authorize = stubAuthorize();
    const app = await startRecords({ authorize });
    const res = await create(app, token({ scope: ["read"] }));
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, "SCOPE_INSUFFICIENT");
    assert.equal(authorize.calls.length, 0);
    assert.equal(app.airtable.rows().length, 0);
    // It may list the page (that is a read), after the workspace says yes.
    assert.equal((await app.asPage("/app/records", token({ scope: ["read"] }))).status, 200);
    assert.equal(authorize.calls.length, 1);
  });

  test("write and embed tokens may create", async () => {
    const app = await startRecords();
    assert.equal((await create(app, token({ scope: ["write"] }))).status, 201);
    assert.equal((await create(app, token({ scope: ["embed"] }))).status, 201);
  });

  test("export and merge tokens open nothing on the page", async () => {
    const app = await startRecords();
    for (const scope of [["org-export"], ["merge"]]) {
      assert.equal((await app.asPage("/app/records", token({ scope }))).status, 403, scope[0]);
      assert.equal((await create(app, token({ scope }))).status, 403, scope[0]);
    }
    assert.equal((await app.asProxy("/api/v1/resources", token({ scope: ["org-export"] }))).status, 403);
  });

  test("only the workspace saying no is a 403; not being able to ask is a 503; nothing is written either way", async () => {
    const cases = [
      ["forbidden", 403, "NOT_AUTHORIZED"],
      ["timeout", 503, "AUTHORIZATION_UNAVAILABLE"],
      ["network", 503, "AUTHORIZATION_UNAVAILABLE"],
      ["unavailable", 503, "AUTHORIZATION_UNAVAILABLE"],
      ["rate_limited", 503, "AUTHORIZATION_UNAVAILABLE"],
      ["schema", 503, "AUTHORIZATION_UNAVAILABLE"],
      ["tenant_mismatch", 503, "AUTHORIZATION_UNAVAILABLE"],
      ["expired", 401, "TOKEN_EXPIRED"],
    ];
    for (const [reason, status, code] of cases) {
      const app = await startRecords({ authorize: stubAuthorize({ deny: reason }) });
      for (const res of [await create(app, token()), await app.asPage("/app/records", token())]) {
        assert.equal(res.status, status, reason);
        assert.equal(res.body.error.code, code, reason);
      }
      assert.equal(app.airtable.rows().length, 0, reason);
      assert.equal(app.fetchImpl.requests.length, 0, `${reason}: the vendor was never called`);
    }
  });

  test("a demo or synthetic organization is refused before the workspace or the vendor is asked", async () => {
    const authorize = stubAuthorize();
    const app = await startRecords({ authorize });
    for (const companyId of ["demo", "demo-acme-000001", "probe-0000aaaa1111"]) {
      assert.equal((await create(app, token({ companyId }))).body.error.code, "TENANT_NOT_ELIGIBLE");
      assert.equal((await app.asProxy("/api/v1/resources", readToken({ email: MEMBER, companyId }))).status, 403);
    }
    assert.equal(authorize.calls.length, 0);
    assert.equal(app.fetchImpl.requests.length, 0);
  });

  test("a create needs an Idempotency-Key, and a replay answers the first answer without a second row", async () => {
    const app = await startRecords();
    const missing = await app.asPage("/app/records", token(), {
      method: "POST",
      body: JSON.stringify({ fields: { [TITLE_FIELD]: "x" } }),
    });
    assert.equal(missing.status, 400);
    const key = idempotencyKey();
    const first = await create(app, token(), key);
    const replay = await create(app, token(), key);
    assert.equal(first.status, 201);
    assert.deepEqual(replay.body, first.body);
    assert.equal(app.airtable.rows().length, 1);
  });

  test("a vendor failure on create is a 502, and the same key may be retried", async () => {
    let fail = true;
    const fake = newFake();
    const real = fetchInto(fake);
    const flaky = async (url, init) => (fail ? new Response("{}", { status: 500 }) : real(url, init));
    const app = await startRecords({ fake, transport: airtableTransport(flaky) });
    const key = idempotencyKey();
    const res = await create(app, token(), key);
    assert.equal(res.status, 502);
    assert.equal(res.body.error.code, "VENDOR_UNAVAILABLE");
    fail = false;
    assert.equal((await create(app, token(), key)).status, 201);
  });

  test("a vendor rate limit is a 429 with a wait, on the resource surface too", async () => {
    const limited = airtableTransport(async () => new Response("{}", { status: 429 }));
    const app = await startRecords({ transport: limited });
    const res = await app.asProxy("/api/v1/resources", readToken({ email: MEMBER, companyId: COMPANY_A }));
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("retry-after"), "30");
  });
});

// ── the framed page ─────────────────────────────────────────────────────────

describe("the embed page", () => {
  test("framed by the workspace only, dark by default, a screen reader title, and no X-Frame-Options", async () => {
    const app = await startRecords();
    const res = await app.request("/embed");
    assert.equal(res.status, 200);
    const csp = res.headers.get("content-security-policy");
    assert.match(csp, new RegExp(`frame-ancestors ${WORKSPACE}(;|$)`));
    assert.match(csp, /default-src 'none'/);
    assert.equal(res.headers.get("x-frame-options"), null);
    assert.match(res.body, /<html lang="en" data-theme="dark">/);
    assert.match(res.body, /<h1 class="sr-only">Supplier records<\/h1>/);
    assert.match((await app.request("/embed?theme=light")).body, /data-theme="light"/);
    assert.match((await app.request("/embed?theme=%22%3E%3Cscript%3E")).body, /data-theme="dark"/);
  });

  test("the shared handshake module is served unchanged, with the page's own script and styles", async () => {
    const app = await startRecords();
    const protocol = await app.request("/embed/protocol.mjs");
    assert.equal(protocol.status, 200);
    assert.match(protocol.body, /export function acceptTokenMessage/);
    assert.equal((await app.request("/embed/records.mjs")).status, 200);
    assert.match((await app.request("/embed/records.css")).body, /@keyframes xm-rise-open/);
    assert.equal((await app.request("/embed/../config.mjs")).status, 404);
  });
});

// ── audit events ────────────────────────────────────────────────────────────

describe("audit events and responses carry no token and no email", () => {
  test("after a run of successes and refusals, no event names a credential or a person", async () => {
    const app = await startRecords({ authorize: stubAuthorize() });
    seedTwoOrgs(app.airtable);
    const hostile = 'x") OR TRUE() OR ("@example.com';
    const tokens = [
      token(),
      token({ scope: ["read"] }),
      readToken({ email: MEMBER, companyId: COMPANY_A }),
      readToken({ email: hostile, companyId: COMPANY_A }),
      token({ key: "a-different-key-entirely-not-the-embed-key" }),
    ];
    await app.asPage("/app/records", tokens[0]);
    await app.asPage("/app/records", tokens[0], {
      method: "POST",
      headers: { "idempotency-key": idempotencyKey() },
      body: JSON.stringify({ fields: { [TITLE_FIELD]: "x", [ORG_FIELD]: COMPANY_B } }),
    });
    await app.asPage("/app/records", tokens[0], {
      method: "POST",
      headers: { "idempotency-key": idempotencyKey() },
      body: JSON.stringify({ fields: { [TITLE_FIELD]: "fine" } }),
    });
    await app.asPage("/app/records", tokens[1], { method: "POST", headers: { "idempotency-key": idempotencyKey() }, body: "{}" });
    await app.asProxy(`/api/v1/resources?email=${encodeURIComponent(COLLEAGUE)}`, tokens[2]);
    await app.asProxy("/api/v1/resources", tokens[3]);
    await app.asProxy("/api/v1/resources", tokens[4]);
    app.airtable.settings.ignoreFilter = true;
    await app.asProxy("/api/v1/search?q=supplier", tokens[2]);

    assert.ok(app.events.length >= 5, JSON.stringify(app.events));
    const events = JSON.stringify(app.events);
    for (const secret of [...tokens, AIRTABLE_TOKEN, API_KEY, EMBED_KEY, MEMBER, COLLEAGUE, hostile, "example.com"]) {
      assert.ok(!events.includes(secret), `an event carried ${secret.slice(0, 24)}…`);
    }
    const responses = app.responses.join("\n");
    for (const secret of [...tokens, AIRTABLE_TOKEN, API_KEY, EMBED_KEY]) assert.ok(!responses.includes(secret));
  });
});
