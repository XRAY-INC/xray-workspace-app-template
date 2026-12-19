/**
 * The adapter's rules, without a browser.
 *
 *   node --test examples/builder-adapter/adapter.test.mjs
 *
 * No real workspace, no real Base44, no network: the Workspace callback is a
 * stub and the Base44 API is the in process stand-in. The certification
 * mirror is its own file (certification.test.mjs); config is config.test.mjs.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, test } from "node:test";

import { buildManifest, createAdapterHandler, embedCsp } from "./adapter.mjs";
import { assertConnector, checkLaunchAnswer } from "./connectors/connector.mjs";
import { PATHS, createBase44Connector } from "./connectors/base44.mjs";
import { createFakeBase44 } from "./stand-ins/fake-base44.mjs";
import {
  API_KEY,
  APP_NAME,
  B44_KEY,
  BUILDER,
  COMPANY_A,
  COMPANY_B,
  MEMBER,
  NOW_MS,
  NOW_SECONDS,
  WORKSPACE,
  base44Options,
  closeAll,
  fakeBase44,
  fetchInto,
  config,
  readToken,
  startAdapter,
  stubAuthorize,
  token,
} from "./test-support.mjs";

after(closeAll);

/** Base44's documented success answers, for hand-written fetch stubs. */
function documented(url) {
  const body = String(url).endsWith("/users/provisions")
    ? { status: "created", email: MEMBER, role: "user" }
    : { token: "t", expires_in: 60, embed_url: `${BUILDER}/embed-login?token=t` };
  return new Response(JSON.stringify(body), { status: 200 });
}

const base44With = (fetchImpl, extra = {}) =>
  createBase44Connector({ ...base44Options(), fetchImpl, ...extra });

describe("the adapter as a Workspace app", () => {
  test("public endpoints answer in the contract's envelope and never redirect, with or without a trailing slash", async () => {
    const { request } = await startAdapter();
    for (const path of ["/api/v1/health", "/api/v1/ready", "/api/v1/version", "/api/v1/manifest", "/api/v1/health/"]) {
      const res = await request(path);
      assert.equal(res.status, 200, path);
      assert.ok(res.body && typeof res.body === "object" && "data" in res.body, `${path} is enveloped`);
    }
    assert.deepEqual((await request("/api/v1/health")).body, { data: { status: "ok" } });
    assert.equal((await request("/api/v1/manifest")).body.data.service, "builderadapter");
  });

  test("a failure is { error: { code, message } }, never an exception's text", async () => {
    const { request } = await startAdapter();
    const res = await request("/api/v1/nothing-here");
    assert.equal(res.status, 404);
    assert.deepEqual(Object.keys(res.body.error).sort(), ["code", "message"]);
    assert.equal((await request("/api/v1/health", { method: "DELETE" })).status, 405);
  });

  test("only the Workspace may frame the adapter, and the adapter may frame only the builder", async () => {
    const { request } = await startAdapter();
    const res = await request("/embed");
    assert.equal(res.status, 200);
    const csp = res.headers.get("content-security-policy");
    assert.equal(csp, embedCsp(config));
    assert.match(csp, new RegExp(`frame-ancestors ${WORKSPACE}$`));
    assert.match(csp, new RegExp(`frame-src ${BUILDER};`));
    assert.equal(res.headers.get("x-frame-options"), null, "X-Frame-Options would override frame-ancestors with DENY");
    assert.ok(!res.body.includes(B44_KEY), "the builder API key never reaches the page");
    assert.ok(!res.body.includes(API_KEY), "the service key never reaches the page");
  });

  test("the first paint follows the workspace theme, and nothing but light or dark gets into the markup", async () => {
    const { request } = await startAdapter();
    assert.match((await request("/embed?theme=dark")).body, /<html lang="en" data-theme="dark">/);
    assert.match((await request("/embed?theme=%22%3E%3Cscript%3E")).body, /<html lang="en">/);
  });

  test("the page has no visible title of its own: the workspace names it", async () => {
    const { request } = await startAdapter();
    const html = (await request("/embed")).body;
    assert.match(html, new RegExp(`<h1 class="sr-only">${APP_NAME}</h1>`));
  });

  test("the manifest declares exactly what is served", async () => {
    const { request, asProxy } = await startAdapter();
    const manifest = buildManifest(config);
    const caps = manifest.capabilities;
    assert.equal(caps.pages, false);
    assert.equal((await request("/api/v1/pages")).status, 404, "pages: false, and nothing served there");
    for (const [cap, path, method] of [
      ["search", "/api/v1/search?q=or", "GET"],
      ["searchLookup", "/api/v1/search/items/x", "GET"],
      ["merge", "/api/v1/subject/merge", "POST"],
      ["orgExport", "/api/v1/org/export", "POST"],
      ["orgOffboard", "/api/v1/org/offboard", "POST"],
    ]) {
      assert.equal(caps[cap], true, cap);
      // Served: it refuses an unauthenticated call with 401, not a 404.
      assert.equal((await asProxy(path, null, { method })).status, 401, `${cap} is served`);
    }
    assert.match(manifest.certification.recordPathTemplate, /\{id\}/);
  });
});

describe("launching the builder app", () => {
  test("a verified, currently authorized member gets a one time launch URL on the builder origin", async () => {
    const { launch, base44, fetchImpl } = await startAdapter();
    const res = await launch(token());
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const { launchUrl } = res.body.data;
    assert.equal(new URL(launchUrl).origin, BUILDER);
    assert.equal(base44.calls.provisions, 1);
    assert.equal(base44.calls.embedUrls, 1);
    // The email sent to the builder is the verified one, and the API key travels server side only.
    const provision = JSON.parse(fetchImpl.requests[0].body);
    assert.deepEqual(provision, { email: MEMBER, role: "user" });
    assert.equal(fetchImpl.requests[0].headers.authorization, `Bearer ${B44_KEY}`);
  });

  test("a launch writes the member's access record, the same record the resources list", async () => {
    const { launch, asProxy, handler } = await startAdapter();
    assert.equal((await launch(token())).status, 200);
    assert.equal((await launch(token())).status, 200);
    const [record] = handler.store.listOwn(COMPANY_A, MEMBER);
    assert.equal(record.launches, 2);
    assert.equal(record.firstLaunchedAt, new Date(NOW_MS).toISOString());
    const listed = await asProxy("/api/v1/resources", token({ scope: ["read"] }));
    assert.deepEqual(listed.body.data.items.map((i) => i.id), [record.id]);
    assert.equal(listed.body.data.items[0].launches, 2);
  });

  test("a Workspace admin gets the configured admin role in the builder app; everyone else the member role", async () => {
    const roles = { admin: "owner", member: "staff" };
    const admin = await startAdapter({ authorize: stubAuthorize({ orgRole: "ADMIN" }), roles });
    assert.equal((await admin.launch(token())).status, 200);
    assert.equal(JSON.parse(admin.fetchImpl.requests[0].body).role, "owner");
    const member = await startAdapter({ roles });
    assert.equal((await member.launch(token())).status, 200);
    assert.equal(JSON.parse(member.fetchImpl.requests[0].body).role, "staff");
  });

  test("the role comes from the callback, never from the token's advisory orole claim", async () => {
    const { launch, fetchImpl } = await startAdapter({ authorize: stubAuthorize({ orgRole: "MEMBER" }) });
    assert.equal((await launch(token({ orole: "OWNER" }))).status, 200);
    assert.equal(JSON.parse(fetchImpl.requests[0].body).role, "user");
  });

  test("no token, a tampered token, the wrong audience, an expired token or a foreign key: 401, and the builder is never called", async () => {
    const { launch, base44 } = await startAdapter();
    const good = token();
    const tampered = `${good.slice(0, -4)}AAAA`;
    for (const bearer of [
      null,
      tampered,
      token({ aud: "someoneelse" }),
      token({ now: NOW_SECONDS - 400 }),
      token({ key: "a-different-key-entirely-not-ours" }),
    ]) {
      assert.equal((await launch(bearer)).status, 401);
    }
    assert.equal(base44.calls.provisions + base44.calls.embedUrls, 0);
  });

  test("only an embed token opens the app: read, merge and export tokens cannot", async () => {
    const { launch, base44 } = await startAdapter();
    for (const scope of [["read"], ["merge"], ["org-export"], ["write"]]) {
      assert.equal((await launch(token({ scope }))).status, 401, scope.join());
    }
    assert.equal(base44.calls.provisions, 0);
  });

  test("a demo or synthetic organization never gets a builder account", async () => {
    const authorize = stubAuthorize();
    const { launch, base44 } = await startAdapter({ authorize });
    for (const companyId of ["demo", "demo-acme1234", "probe-12345678", "test-abcdefgh"]) {
      assert.equal((await launch(token({ companyId }))).status, 403, companyId);
    }
    assert.equal(base44.calls.provisions, 0);
    assert.equal(authorize.calls.length, 0, "refused before the callback is even asked");
  });

  test("ADAPTER_COMPANY_ID: a launch from any other organization is refused before the Workspace or the builder is asked", async () => {
    const authorize = stubAuthorize();
    const { launch, base44, events, handler } = await startAdapter({ authorize, configOverrides: { companyId: COMPANY_A } });
    const other = await launch(token({ companyId: COMPANY_B }));
    assert.equal(other.status, 403);
    assert.equal(other.body.error.code, "ORG_NOT_ALLOWED");
    assert.equal(authorize.calls.length, 0, "the callback is not asked for another organization");
    assert.equal(base44.calls.provisions, 0, "no builder account for another organization");
    assert.equal(handler.ledger.listAll().length, 0);
    assert.deepEqual(events.at(-1), { type: "launch_refused", stage: "tenant", reason: "org_not_allowed" });
    // The client's own organization signs in as before.
    assert.equal((await launch(token())).status, 200);
    assert.equal(base44.calls.provisions, 1);
  });

  test("ADAPTER_COMPANY_ID never locks the records routes: certification's synthetic organizations still read their own rows", async () => {
    const { asProxy } = await startAdapter({ configOverrides: { companyId: COMPANY_A } });
    const identity = { email: "jordan.lee.cert01@example.com", companyId: COMPANY_B };
    const list = await asProxy(`/api/v1/resources?email=${encodeURIComponent(identity.email)}`, readToken(identity));
    assert.equal(list.status, 200);
    assert.equal(list.body.data.items.length, 1, "an empty list fails resource_list");
  });

  test("a member the Workspace no longer authorizes is refused before the builder is called", async () => {
    const { launch, base44, events } = await startAdapter({ authorize: stubAuthorize({ deny: "forbidden" }) });
    const res = await launch(token());
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, "NOT_AUTHORIZED");
    assert.equal(base44.calls.provisions, 0);
    assert.deepEqual(events.at(-1), { type: "launch_refused", stage: "authorize", reason: "forbidden" });
  });

  test("a Workspace that cannot answer is a 503, never 'you have no access', and never an allow", async () => {
    // Every reason authorize.mjs gives besides `forbidden` and `expired`.
    for (const reason of ["network", "timeout", "rate_limited", "unavailable", "redirect", "malformed", "schema", "too_large", "subject_mismatch", "tenant_mismatch", "asof_stale"]) {
      const { launch, base44 } = await startAdapter({ authorize: stubAuthorize({ deny: reason }) });
      const res = await launch(token());
      assert.equal(res.status, 503, reason);
      assert.equal(res.body.error.code, "AUTHORIZATION_UNAVAILABLE", reason);
      assert.equal(base44.calls.provisions, 0, reason);
    }
    // The page reads the code, not the status: "ask an admin" is for NOT_AUTHORIZED only.
    const client = readFileSync(new URL("./public/adapter-client.mjs", import.meta.url), "utf8");
    assert.match(client, /NOT_AUTHORIZED: "You don’t have access to this app\. Ask an organization admin\."/);
    assert.match(client, /AUTHORIZATION_UNAVAILABLE: "We couldn’t confirm your access just now/);
  });

  test("a token that expires while the builder is being asked is refused, and no link reaches the page", async () => {
    let ms = NOW_MS;
    const slowConnector = {
      name: "base44",
      appOrigin: BUILDER,
      launch: async () => {
        ms += 61_000; // the stub's session lasts 60 s
        return { ok: true, launchUrl: `${BUILDER}/embed-login?token=x` };
      },
    };
    const { launch, handler } = await startAdapter({ connector: slowConnector, clock: () => ms });
    const res = await launch(token());
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, "TOKEN_EXPIRED");
    assert.equal(handler.store.listOwn(COMPANY_A, MEMBER).length, 0, "no access recorded for a launch that did not happen");
  });

  test("every builder failure fails closed with 502", async () => {
    const failing = [
      async () => new Response("nope", { status: 500 }),
      async () => new Response("{not json", { status: 200 }),
      async () => new Response(JSON.stringify({}), { status: 200 }),
      async () => new Response(JSON.stringify({ embed_url: "https://evil.example/steal" }), { status: 200 }),
      async () => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
      async () => {
        throw new Error("network down");
      },
    ];
    for (const fetchImpl of failing) {
      const { launch } = await startAdapter({ connector: base44With(fetchImpl) });
      const res = await launch(token());
      assert.equal(res.status, 502);
      assert.equal(res.body.error.code, "BUILDER_UNAVAILABLE");
    }
  });

  test("Base44 saying 429 becomes a 429 the page can explain, with Retry-After", async () => {
    for (const at of ["provisions", "embed-url"]) {
      const fetchImpl = async (url) =>
        String(url).endsWith(at) ? new Response("slow down", { status: 429 }) : documented(url);
      const { launch } = await startAdapter({ connector: base44With(fetchImpl) });
      const res = await launch(token());
      assert.equal(res.status, 429, at);
      assert.equal(res.body.error.code, "RATE_LIMITED");
      assert.equal(res.headers.get("retry-after"), "60");
    }
    const client = readFileSync(new URL("./public/adapter-client.mjs", import.meta.url), "utf8");
    assert.match(client, /RATE_LIMITED: "Too many sign ins to this app just now\. Try again in a minute\."/);
  });

  test("a connector that misbehaves is still held to the contract: a foreign link or a junk answer is a 502", async () => {
    for (const answer of [
      { ok: true, launchUrl: "https://evil.example/x" },
      { ok: true, launchUrl: "not a url" },
      { ok: true },
      null,
      { ok: false, reason: `leaks ${MEMBER} into the log` },
    ]) {
      const { launch, events } = await startAdapter({
        connector: { name: "base44", appOrigin: BUILDER, launch: async () => answer },
      });
      assert.equal((await launch(token())).status, 502);
      assert.ok(!JSON.stringify(events).includes(MEMBER), "a reason that is not a plain code is replaced, never logged");
    }
  });

  test("a launch URL works once", async () => {
    const base44 = fakeBase44();
    const { launch } = await startAdapter({ fake: base44 });
    const { launchUrl } = (await launch(token())).body.data;
    const visit = (u) =>
      new Promise((resolve) => {
        const res = { writeHead: (status, headers) => resolve({ status, headers }), end() {} };
        base44.handleApp({ url: new URL(u).pathname + new URL(u).search, headers: {} }, res);
      });
    assert.match((await visit(launchUrl)).headers["set-cookie"] ?? "", /b44session=/);
    assert.equal((await visit(launchUrl)).headers["set-cookie"], undefined);
    assert.equal(base44.calls.refusedLogins, 1);
  });

  test("audit events never carry a token, a link, a key or an email", async () => {
    const { launch, events } = await startAdapter();
    const bearer = token();
    const { launchUrl } = (await launch(bearer)).body.data;
    await launch(`${bearer.slice(0, -4)}AAAA`);
    const logged = JSON.stringify(events);
    for (const secret of [bearer, launchUrl, new URL(launchUrl).searchParams.get("token"), B44_KEY, API_KEY, MEMBER]) {
      assert.ok(!logged.includes(secret), "an audit event leaked a secret");
    }
  });
});

test("every refusal the launch can give has its own message on the page", () => {
  const adapter = readFileSync(new URL("./adapter.mjs", import.meta.url), "utf8");
  const body = adapter.slice(adapter.indexOf("async function launch("), adapter.indexOf("async function subjectMerge("));
  const codes = new Set([...body.matchAll(/fail\(res, \d{3}, "([A-Z_]+)"/g)].map((m) => m[1]));
  assert.ok(codes.size >= 9, [...codes].join());
  const client = readFileSync(new URL("./public/adapter-client.mjs", import.meta.url), "utf8");
  const handled = new Set([...client.matchAll(/^  ([A-Z_]+): /gm)].map((m) => m[1]));
  for (const code of codes) if (code !== "BUILDER_UNAVAILABLE") assert.ok(handled.has(code), `the page has no message for ${code}`);
});

describe("Base44 as documented, and the provisioning ledger", () => {
  const admin = () => stubAuthorize({ orgRole: "ADMIN" });
  const member = () => stubAuthorize({ orgRole: "MEMBER" });

  test("the two pinned paths, provision before EVERY mint, and never the retired /embed-tokens", async () => {
    const { launch, fetchImpl } = await startAdapter();
    assert.equal((await launch(token())).status, 200);
    assert.equal((await launch(token())).status, 200);
    assert.deepEqual(
      fetchImpl.requests.map((r) => new URL(r.url).pathname),
      [
        "/api/apps/app123/users/provisions",
        "/api/apps/app123/embed-url",
        "/api/apps/app123/users/provisions",
        "/api/apps/app123/embed-url",
      ],
    );
    assert.deepEqual(PATHS, { provision: "/users/provisions", mint: "/embed-url" });
    for (const file of ["connectors/base44.mjs", "connectors/connector.mjs", "adapter.mjs", "health-check.mjs"]) {
      const source = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
      assert.doesNotMatch(source.replace(/^\s*(\*|\/\/).*$/gm, ""), /embed-tokens/, `${file} calls the retired path`);
    }
    const fake = fakeBase44();
    const retired = await fake.api("POST", "/api/apps/app123/embed-tokens", { authorization: `Bearer ${B44_KEY}`, "x-active-workspace-id": "ws_tests_only" }, "{}");
    assert.equal(retired.status, 404);
  });

  test("a personal access token goes as a Bearer header, a workspace API key as api_key; both with the workspace id", async () => {
    for (const [credential, present, absent] of [
      ["personal_access_token", "authorization", "api_key"],
      ["workspace_api_key", "api_key", "authorization"],
    ]) {
      const fake = fakeBase44();
      const fetchImpl = fetchInto(fake);
      const { launch } = await startAdapter({ fake, connector: base44With(fetchImpl, { credential }) });
      assert.equal((await launch(token())).status, 200, credential);
      const sent = fetchImpl.requests[0].headers;
      assert.ok(sent[present], credential);
      assert.equal(sent[absent], undefined, credential);
      assert.equal(sent["x-active-workspace-id"], "ws_tests_only");
    }
    assert.throws(() => base44With(undefined, { credential: undefined }), /credential/);
    assert.throws(() => base44With(undefined, { credential: "password" }), /credential/);
    assert.throws(() => base44With(undefined, { workspaceId: undefined }), /workspaceId/);
  });

  test("the link's lifetime is read from expires_in, never assumed, and an answer without a sane one is refused", async () => {
    const fake = fakeBase44();
    fake.settings.expiresIn = 45;
    const res = await (await startAdapter({ fake })).launch(token());
    assert.equal(res.status, 200);
    assert.equal(res.body.data.expiresIn, 45);
    for (const expires of [undefined, 0, -1, "60", 1.5, 86_400]) {
      const fetchImpl = async (url) =>
        String(url).endsWith("/embed-url")
          ? new Response(JSON.stringify({ token: "t", expires_in: expires, embed_url: `${BUILDER}/embed-login?token=t` }), { status: 200 })
          : documented(url);
      const refused = await (await startAdapter({ connector: base44With(fetchImpl) })).launch(token());
      assert.equal(refused.status, 502, String(expires));
    }
  });

  test("Base44 keeps an existing user's role: a PROMOTION signs in with the lower role and is flagged", async () => {
    const fake = fakeBase44();
    assert.equal((await (await startAdapter({ fake, authorize: member() })).launch(token())).status, 200);
    const promoted = await startAdapter({ fake, authorize: admin() });
    assert.equal((await promoted.launch(token())).status, 200);
    assert.equal(fake.admin.roleOf(MEMBER), "user", "the builder still holds the member role");
    const entry = promoted.handler.ledger.get(COMPANY_A, MEMBER);
    assert.equal(entry.heldRole, "user");
    assert.equal(entry.wantedRole, "admin");
    assert.deepEqual(entry.flags.map((f) => f.reason), ["role_change_pending"]);
    assert.ok(promoted.events.some((e) => e.type === "builder_role_change_pending"));
  });

  test("a DEMOTION is refused (409), never signed in as an admin, until the role is changed in the builder", async () => {
    const fake = fakeBase44();
    assert.equal((await (await startAdapter({ fake, authorize: admin() })).launch(token())).status, 200);
    const minted = fake.calls.embedUrls;
    const demoted = await startAdapter({ fake, authorize: member() });
    const res = await demoted.launch(token());
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, "ROLE_CHANGE_PENDING");
    assert.equal(fake.calls.embedUrls, minted, "no sign in link was minted");
    assert.deepEqual(demoted.handler.ledger.get(COMPANY_A, MEMBER).flags.map((f) => f.reason), ["role_change_pending"]);

    // An operator lowers the role in Base44 by hand; the next launch works and the flag clears.
    fake.admin.setRole(MEMBER, "user");
    assert.equal((await demoted.launch(token())).status, 200);
    assert.deepEqual(demoted.handler.ledger.get(COMPANY_A, MEMBER).flags, []);
  });

  test("a role the adapter does not know (set by hand in the builder) is refused, never assumed lower", async () => {
    const fake = fakeBase44();
    const first = await startAdapter({ fake, authorize: member() });
    assert.equal((await first.launch(token())).status, 200);
    fake.admin.setRole(MEMBER, "owner");
    assert.equal((await first.launch(token())).status, 409);
  });

  test("privileged_user (the app's owner or an editor) is an operator error: flagged, never retried", async () => {
    const fake = fakeBase44();
    fake.settings.privileged.add(MEMBER);
    const { launch, handler, events } = await startAdapter({ fake });
    const res = await launch(token());
    assert.equal(res.status, 502);
    assert.equal(res.body.error.code, "BUILDER_MISCONFIGURED");
    assert.equal(fake.calls.embedUrls, 1, "one mint attempt, no retry");
    assert.ok(handler.ledger.get(COMPANY_A, MEMBER).flags.some((f) => f.reason === "privileged_user"));
    assert.deepEqual(events.at(-1), { type: "launch_refused", stage: "connector", reason: "embed_url_privileged_user", kind: "operator" });
  });

  test("an access request pending in the builder is told as such (403 ACCESS_PENDING_IN_APP)", async () => {
    const fake = fakeBase44();
    fake.settings.pending.add(MEMBER);
    const res = await (await startAdapter({ fake })).launch(token());
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, "ACCESS_PENDING_IN_APP");
  });

  test("a member the Workspace stops authorizing is refused AND their builder account is flagged for removal", async () => {
    const fake = fakeBase44();
    const before = await startAdapter({ fake });
    assert.equal((await before.launch(token())).status, 200);
    const revoked = await startAdapter({ fake, authorize: stubAuthorize({ deny: "forbidden" }) });
    // The same ledger, as a real (persistent) one would be across requests.
    const ledger = before.handler.ledger;
    const shared = await startAdapter({ fake, authorize: stubAuthorize({ deny: "forbidden" }), ledger });
    assert.equal((await shared.launch(token())).status, 403);
    assert.deepEqual(ledger.get(COMPANY_A, MEMBER).flags.map((f) => f.reason), ["access_revoked"]);
    assert.ok(shared.events.some((e) => e.type === "builder_accounts_to_remove" && e.reason === "access_revoked"));
    // A member with no builder account has nothing to flag.
    assert.equal((await revoked.launch(token())).status, 403);
    assert.equal(revoked.handler.ledger.listAll().length, 0);
  });
});

describe("the connector contract", () => {
  test("a malformed app id, a missing key or a malformed role name throws at start up", () => {
    assert.throws(() => base44With(undefined, { appId: "../x" }));
    assert.throws(() => base44With(undefined, { appId: undefined }), /appId/);
    assert.throws(() => base44With(undefined, { apiKey: "" }));
    assert.throws(() => base44With(undefined, { roles: { admin: "Admin\r\nX-Evil: 1", member: "user" } }));
  });

  test("the adapter will not start with a connector for a different origin than it frames", () => {
    const connector = base44With(undefined, { appOrigin: "https://other.example.test" });
    assert.throws(() => createAdapterHandler({ config, connector }), /builder origin/);
  });

  test("the adapter will not start with something that is not a connector", () => {
    for (const bad of [null, {}, { name: "Base 44", appOrigin: BUILDER, launch() {} }, { name: "x1", appOrigin: BUILDER }]) {
      assert.throws(() => assertConnector(bad, BUILDER));
    }
  });

  test("checkLaunchAnswer keeps only well formed links on the builder origin", () => {
    assert.deepEqual(checkLaunchAnswer({ ok: true, launchUrl: `${BUILDER}/a?b=c` }, BUILDER), {
      ok: true,
      launchUrl: `${BUILDER}/a?b=c`,
    });
    assert.equal(checkLaunchAnswer({ ok: true, launchUrl: `${BUILDER}.evil.test/a` }, BUILDER).ok, false);
    assert.equal(checkLaunchAnswer({ ok: true, launchUrl: `${BUILDER}/${"a".repeat(2050)}` }, BUILDER).ok, false);
    assert.deepEqual(checkLaunchAnswer({ ok: false, reason: "status_429", kind: "rate_limited" }, BUILDER), {
      ok: false,
      reason: "status_429",
      kind: "rate_limited",
    });
  });
});

describe("naming", () => {
  test("the middleware is the Builder Adapter: the word Bridge appears once, in the README line that says so", () => {
    const root = fileURLToPath(new URL(".", import.meta.url));
    const hits = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(mjs|md|css|example)$/.test(name) || name === ".env.example") {
          readFileSync(path, "utf8")
            .split("\n")
            .forEach((line, i) => {
              // This test's own lines name the word to forbid it.
              if (/bridge/i.test(line) && !path.endsWith("adapter.test.mjs")) hits.push(`${path}:${i + 1}`);
            });
        }
      }
    };
    walk(root);
    walk(fileURLToPath(new URL("../records-front-end/", import.meta.url)));
    assert.equal(hits.length, 1, hits.join("\n"));
    assert.match(hits[0], /README\.md:/);
  });
});
