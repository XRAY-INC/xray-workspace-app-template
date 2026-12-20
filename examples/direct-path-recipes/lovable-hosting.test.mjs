/**
 * The Lovable recipe's database store and its hosting files, in Node.
 *
 *   node --test examples/direct-path-recipes/lovable-hosting.test.mjs
 *
 * 1. The store (`order-store.mjs`) against a fake PostgREST: every query is
 *    scoped by BOTH owner fields, it never follows a redirect, and any odd
 *    answer throws (the routes turn that into a 503, never a 200).
 * 2. The hosting files: each sets `frame-ancestors` to the Workspace origin
 *    and nothing else, none sets `X-Frame-Options`, and each puts the edge
 *    function at `/api/*` on the page's own origin, as a rewrite and never a
 *    redirect.
 * 3. The Cloudflare Pages forwarder.
 * 4. The Supabase function's settings file and migration.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";

import { onRequest, upstreamUrl } from "./lovable/hosting/cloudflare-pages/functions/api/[[path]].js";
import { createPostgrestOrderStore } from "./lovable/supabase/functions/_shared/order-store.mjs";
import { COMPANY_A, MEMBER, WORKSPACE } from "./test-support.mjs";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const read = (path) => readFileSync(here(path), "utf8");
const owner = { companyId: COMPANY_A, email: MEMBER };
const row = { id: "ord_1", title: "Ten boxes", status: "open", created_at: "2026-12-20T12:00:00Z", updated_at: "2026-12-20T12:00:00Z" };

function fakePostgrest(answer) {
  const fn = async (url, init) => {
    fn.calls.push({ url: new URL(url), init });
    return fn.answer(new URL(url), init);
  };
  fn.calls = [];
  fn.answer = answer ?? (() => new Response(JSON.stringify([row]), { status: 200 }));
  return fn;
}

const SERVICE_KEY = "sb_secret_FAKE_FOR_TESTS_ONLY_0000";
const store = (fetchImpl, extra = {}) =>
  createPostgrestOrderStore({ supabaseUrl: "https://project-ref.supabase.co", serviceKey: SERVICE_KEY, fetchImpl, ...extra });

describe("the Supabase store", () => {
  test("every read and write is scoped by both company_id and member_email", async () => {
    const fetchImpl = fakePostgrest();
    const s = store(fetchImpl);
    await s.list(owner);
    await s.get(owner, "ord_1");
    fetchImpl.answer = () => new Response(null, { status: 201 });
    await s.ensureStarter(owner, { id: "ord_starter", title: "Sample order", status: "open" });
    fetchImpl.answer = () => new Response(JSON.stringify([row]), { status: 201 });
    await s.create(owner, { id: "ord_2", title: "Ten boxes", status: "open" });
    const [list, get, starter, create] = fetchImpl.calls;
    for (const call of [list, get]) {
      assert.equal(call.url.searchParams.get("company_id"), `eq.${COMPANY_A}`);
      assert.equal(call.url.searchParams.get("member_email"), `eq.${MEMBER}`);
      assert.equal(call.url.searchParams.get("archived"), "is.false");
    }
    assert.equal(get.url.searchParams.get("id"), "eq.ord_1");
    for (const call of [starter, create]) {
      const body = JSON.parse(call.init.body);
      assert.equal(body.company_id, COMPANY_A);
      assert.equal(body.member_email, MEMBER);
      assert.equal(call.init.method, "POST");
    }
    assert.match(starter.init.headers.prefer, /resolution=ignore-duplicates/);
    assert.equal(starter.url.searchParams.get("on_conflict"), "id");
    for (const call of fetchImpl.calls) {
      assert.equal(call.url.origin, "https://project-ref.supabase.co");
      assert.equal(call.url.pathname, "/rest/v1/workspace_orders");
      assert.equal(call.init.redirect, "manual");
      assert.equal(call.init.headers.apikey, SERVICE_KEY);
    }
  });

  test("rows come back as records; another shape is not a record", async () => {
    const s = store(fakePostgrest());
    assert.deepEqual(await s.list(owner), [
      { id: "ord_1", title: "Ten boxes", status: "open", createdAt: "2026-12-20T12:00:00.000Z", updatedAt: "2026-12-20T12:00:00.000Z" },
    ]);
    assert.equal((await s.get(owner, "ord_1")).id, "ord_1");
    const none = store(fakePostgrest(() => new Response("[]", { status: 200 })));
    assert.equal(await none.get(owner, "ord_x"), null);
  });

  test("a legacy service_role JWT also goes in Authorization; a new secret key does not", async () => {
    const legacy = fakePostgrest();
    await store(legacy, { serviceKey: "eyJFAKE.FAKE.FAKEFORTESTSONLY000" }).list(owner);
    assert.equal(legacy.calls[0].init.headers.authorization, "Bearer eyJFAKE.FAKE.FAKEFORTESTSONLY000");
    const modern = fakePostgrest();
    await store(modern).list(owner);
    assert.equal(modern.calls[0].init.headers.authorization, undefined);
  });

  test("an unreachable database, a redirect, an error status or a non JSON body throws, without the key in the message", async () => {
    for (const answer of [
      () => {
        throw new TypeError("fetch failed");
      },
      () => new Response(null, { status: 301, headers: { location: "https://elsewhere.example.test/" } }),
      () => new Response("{}", { status: 401 }),
      () => new Response("{}", { status: 500 }),
      () => new Response("<html>", { status: 200 }),
    ]) {
      await assert.rejects(store(fakePostgrest(answer)).list(owner), (error) => !error.message.includes(SERVICE_KEY));
    }
  });

  test("it refuses to start without an https project URL, a key, or a plain table name", () => {
    for (const bad of [
      { supabaseUrl: "http://project-ref.supabase.co" },
      { supabaseUrl: "not a url" },
      { serviceKey: "" },
      { table: "orders; drop table orders" },
    ]) {
      assert.throws(() => store(fakePostgrest(), bad), /order store:/);
    }
    assert.doesNotThrow(() => store(fakePostgrest(), { supabaseUrl: "http://127.0.0.1:54321" }), "local development");
  });
});

/** `frame-ancestors` from a CSP value, as a list of sources. */
const ancestors = (csp) =>
  csp
    .split(";")
    .map((d) => d.trim())
    .find((d) => d.startsWith("frame-ancestors "))
    ?.split(/\s+/)
    .slice(1);

describe("the hosting files", () => {
  const headerFiles = ["./lovable/hosting/netlify/_headers", "./lovable/hosting/cloudflare-pages/_headers"];

  for (const path of headerFiles) {
    test(`${path} frames the Workspace only, with no X-Frame-Options`, () => {
      const text = read(path);
      const rules = text.split("\n").filter((line) => !line.trim().startsWith("#"));
      const csp = rules.find((line) => /^\s+Content-Security-Policy:/.test(line));
      assert.ok(csp, "no CSP header rule");
      assert.deepEqual(ancestors(csp.split(":").slice(1).join(":").trim()), [WORKSPACE]);
      assert.ok(!rules.some((line) => /x-frame-options/i.test(line)), "X-Frame-Options would override frame-ancestors");
      assert.match(rules.join("\n"), /^\/\*\n/m, "applies to every path");
    });
  }

  test("vercel.json frames the Workspace only, rewrites /api/* to the function, and redirects nothing", () => {
    const config = JSON.parse(read("./lovable/hosting/vercel/vercel.json"));
    const all = config.headers.find((h) => h.source === "/(.*)");
    const csp = all.headers.find((h) => h.key === "Content-Security-Policy");
    assert.deepEqual(ancestors(csp.value), [WORKSPACE]);
    assert.ok(!JSON.stringify(config).toLowerCase().includes("x-frame-options"));
    assert.equal(config.redirects, undefined);
    assert.deepEqual(config.rewrites[0], {
      source: "/api/:path*",
      destination: "https://YOUR-PROJECT-REF.supabase.co/functions/v1/workspace/api/:path*",
    });
  });

  test("Netlify's _redirects proxies /api/* with status 200 (a rewrite), before the app's own routes", () => {
    const rules = read("./lovable/hosting/netlify/_redirects")
      .split("\n")
      .filter((line) => line.trim() && !line.trim().startsWith("#"))
      .map((line) => line.trim().split(/\s+/));
    assert.deepEqual(rules[0], ["/api/*", "https://YOUR-PROJECT-REF.supabase.co/functions/v1/workspace/api/:splat", "200"]);
    assert.deepEqual(rules[1], ["/*", "/index.html", "200"]);
    assert.ok(rules.every((rule) => rule[2] === "200"), "every rule is a rewrite, never a 3xx");
  });

  test("Cloudflare's _redirects only serves the app's routes; /api/* goes through the Pages Function", () => {
    const rules = read("./lovable/hosting/cloudflare-pages/_redirects")
      .split("\n")
      .filter((line) => line.trim() && !line.trim().startsWith("#"));
    assert.deepEqual(rules.map((line) => line.trim().split(/\s+/)), [["/*", "/index.html", "200"]]);
  });
});

describe("the Cloudflare Pages forwarder", () => {
  const ORIGIN = "https://project-ref.supabase.co";

  test("maps /api/... on the page's origin to the function, keeping the query", () => {
    assert.equal(
      upstreamUrl("https://orders.example.test/api/v1/search?q=paper&limit=5", ORIGIN).toString(),
      `${ORIGIN}/functions/v1/workspace/api/v1/search?q=paper&limit=5`,
    );
  });

  test("forwards the method, the Workspace headers and the body, and never follows a redirect", async () => {
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push({ url, init });
      return new Response("{}", { status: 200 });
    };
    const request = new Request("https://orders.example.test/api/app/orders", {
      method: "POST",
      headers: { authorization: "Bearer a.b.c", "x-workspace-api-key": "k", "content-type": "application/json" },
      body: JSON.stringify({ title: "Ten boxes" }),
    });
    const response = await onRequest({ request, env: { SUPABASE_FUNCTIONS_ORIGIN: ORIGIN }, fetchImpl });
    assert.equal(response.status, 200);
    assert.equal(seen[0].url, `${ORIGIN}/functions/v1/workspace/api/app/orders`);
    assert.equal(seen[0].init.redirect, "manual");
    assert.equal(seen[0].init.method, "POST");
    assert.equal(seen[0].init.headers.get("authorization"), "Bearer a.b.c");
    assert.equal(new TextDecoder().decode(seen[0].init.body), JSON.stringify({ title: "Ten boxes" }));
  });

  test("an unset or non https origin is a 503, never a forward somewhere else", async () => {
    for (const env of [{}, { SUPABASE_FUNCTIONS_ORIGIN: "http://project-ref.supabase.co" }, { SUPABASE_FUNCTIONS_ORIGIN: `${ORIGIN}/path` }]) {
      let called = false;
      const response = await onRequest({
        request: new Request("https://orders.example.test/api/v1/health"),
        env,
        fetchImpl: async () => {
          called = true;
          return new Response("{}");
        },
      });
      assert.equal(response.status, 503);
      assert.equal(called, false);
    }
  });

  test("an oversized body is refused, not forwarded", async () => {
    let called = false;
    const response = await onRequest({
      request: new Request("https://orders.example.test/api/app/orders", { method: "POST", body: "x".repeat(70 * 1024) }),
      env: { SUPABASE_FUNCTIONS_ORIGIN: ORIGIN },
      fetchImpl: async () => {
        called = true;
        return new Response("{}");
      },
    });
    assert.equal(response.status, 413);
    assert.equal(called, false);
  });
});

describe("the Supabase settings", () => {
  test("the workspace function turns off Supabase's own JWT check (the Workspace sends its own credentials)", () => {
    const toml = read("./lovable/supabase/config.toml");
    assert.match(toml, /^\[functions\.workspace\]\nverify_jwt = false$/m);
  });

  test("the migration turns row level security on and adds no policy", () => {
    const sql = read("./lovable/supabase/migrations/20261220000000_workspace_orders.sql");
    assert.match(sql, /alter table public\.workspace_orders enable row level security;/);
    assert.ok(!/create policy/i.test(sql), "a policy would open the table to the browser's key");
    for (const column of ["company_id", "member_email", "archived"]) assert.match(sql, new RegExp(`\\b${column}\\b`));
  });

  test("the function's import map pins zod, its only package", () => {
    const deno = JSON.parse(read("./lovable/supabase/functions/workspace/deno.json"));
    assert.deepEqual(Object.keys(deno.imports), ["zod"]);
    assert.match(deno.imports.zod, /^npm:zod@\^4\./);
  });
});
