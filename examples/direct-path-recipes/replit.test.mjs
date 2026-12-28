/**
 * The Replit recipe: its Node server on a real loopback socket, and its
 * PostgreSQL store against a fake pool.
 *
 *   node --test examples/direct-path-recipes/replit.test.mjs
 *
 * The routes are the same file the Lovable recipe runs (a test in
 * recipes-kit.test.mjs holds the copies byte for byte), so this file checks
 * what is Replit's own: the frame headers in middleware, the Node adapter,
 * the static page, and the store.
 */
import assert from "node:assert/strict";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";

import { createPgOrderStore } from "./replit/pg-store.mjs";
import { createOrderTrackerServer, frameHeaders, staticFiles, workspaceRoutes } from "./replit/server.mjs";
import { buildManifest, readWorkspaceConfig, starterRecordId } from "./replit/workspace-routes.mjs";
import {
  API_KEY,
  COMPANY_A,
  COMPANY_B,
  ENV,
  LISTING,
  MEMBER,
  WORKSPACE,
  createMemoryStore,
  fakeAuthorize,
  mintToken,
  probeIdentity,
} from "./test-support.mjs";

const config = readWorkspaceConfig((name) => ENV[name], LISTING);
const publicDir = fileURLToPath(new URL("./replit/public", import.meta.url));

let server;
let base;
const authorize = fakeAuthorize();
const store = createMemoryStore();

before(async () => {
  server = createOrderTrackerServer({ config, store, publicDir, fetchImpl: authorize });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(
  () =>
    new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    }),
);

const get = (path, headers = {}) => fetch(`${base}${path}`, { headers, redirect: "manual" });
const asWorkspace = (identity) => ({
  "x-workspace-api-key": API_KEY,
  "x-workspace-token": mintToken({ sub: identity.email, companyId: identity.companyId, scope: ["read"], ttlSeconds: 120 }),
});
const ancestors = (response) =>
  (response.headers.get("content-security-policy") ?? "")
    .split(";")
    .map((d) => d.trim())
    .find((d) => d.startsWith("frame-ancestors "))
    ?.split(/\s+/)
    .slice(1);

describe("frame headers, set in middleware on every response", () => {
  test("embed_frame_ancestors: the embed page's CSP names the Workspace, and only it", async () => {
    const path = buildManifest(config).capabilities.embed.path;
    const res = await get(path);
    assert.ok(res.status >= 200 && res.status < 400);
    assert.deepEqual(ancestors(res), [WORKSPACE]);
    assert.equal(res.headers.get("x-frame-options"), null);
    assert.match(await res.text(), /<h1 class="sr-only">Order tracker<\/h1>/);
  });

  test("the API, the page's scripts and a 404 carry the same header, and none carries X-Frame-Options", async () => {
    for (const path of ["/api/v1/health", "/app.mjs", "/workspace-session.mjs", "/workspace-kit/protocol.mjs", "/missing.png", "/api/v1/nope"]) {
      const res = await get(path);
      await res.arrayBuffer();
      assert.deepEqual(ancestors(res), [WORKSPACE], path);
      assert.equal(res.headers.get("x-frame-options"), null, path);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff", path);
    }
  });

  test("an X-Frame-Options set earlier (helmet's default) is removed", () => {
    const headers = new Map([["x-frame-options", "SAMEORIGIN"]]);
    const res = {
      setHeader: (name, value) => headers.set(name.toLowerCase(), value),
      removeHeader: (name) => headers.delete(name.toLowerCase()),
    };
    let nexted = false;
    frameHeaders(WORKSPACE)({}, res, () => {
      nexted = true;
    });
    assert.equal(nexted, true);
    assert.equal(headers.has("x-frame-options"), false);
    assert.equal(headers.get("content-security-policy"), `frame-ancestors ${WORKSPACE}`);
  });

  test("the middleware refuses a Workspace origin that is not exact", () => {
    for (const origin of ["*", "http://workspace.xray.tech", "https://workspace.xray.tech/", ""]) {
      assert.throws(() => frameHeaders(origin), /exactly an https origin/);
    }
  });
});

describe("the page", () => {
  test("the Workspace's ?theme= is in the first paint; anything else is ignored", async () => {
    assert.match(await (await get("/?theme=dark")).text(), /<html lang="en" data-theme="dark">/);
    assert.match(await (await get("/?theme=light")).text(), /<html lang="en" data-theme="light">/);
    assert.match(await (await get('/?theme=dark"><script>')).text(), /<html lang="en">/);
  });

  test("a search result's deep link (/orders/<id>) opens the page", async () => {
    const res = await get("/orders/ord_0123456789abcdef");
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Order tracker/);
  });

  test("the page's scripts are served as JavaScript; nothing outside public/ is", async () => {
    const script = await get("/workspace-kit/protocol.mjs");
    assert.equal(script.status, 200);
    assert.match(script.headers.get("content-type"), /text\/javascript/);
    await script.arrayBuffer();
    for (const path of ["/../server.mjs", "/%2e%2e/server.mjs", "/..%2fserver.mjs", "/../workspace-routes.mjs"]) {
      const res = await get(path);
      const body = await res.text();
      assert.ok(!body.includes("createWorkspaceHandler"), `${path} served a server file`);
    }
  });
});

describe("the Workspace routes, through the Node adapter", () => {
  test("certification's core over HTTP: a non empty list, another tenant's record is a 404, no identity is a 401", async () => {
    const a = probeIdentity();
    const b = probeIdentity();
    const list = await (await get("/api/v1/resources", asWorkspace(a))).json();
    assert.ok(list.data.items.length > 0);
    const id = list.data.items[0].id;
    assert.equal(id, starterRecordId(a.companyId, a.email));
    assert.equal((await get(`/api/v1/resources/${id}`, asWorkspace(b))).status, 404);
    assert.equal((await get("/api/v1/resources")).status, 401);
    const hint = new URLSearchParams({ email: a.email, companyId: a.companyId });
    assert.equal((await get(`/api/v1/resources?${hint}`, asWorkspace(b))).status, 403);
    assert.equal((await get("/api/v1/health/")).status, 404, "a trailing slash is a 404, never a redirect");
  });

  test("a page write asks the Workspace first and carries the body through", async () => {
    const before = authorize.calls.length;
    const res = await fetch(`${base}/api/app/orders`, {
      method: "POST",
      headers: { authorization: `Bearer ${mintToken({ scope: ["embed"] })}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Ten boxes of paper" }),
    });
    assert.equal(res.status, 201);
    assert.equal((await res.json()).data.item.title, "Ten boxes of paper");
    assert.equal(authorize.calls.length, before + 1);
  });

  test("a body over 64 KB is refused before the handler", async () => {
    const res = await fetch(`${base}/api/app/orders`, {
      method: "POST",
      headers: { authorization: `Bearer ${mintToken({ scope: ["embed"] })}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "x".repeat(70 * 1024) }),
    });
    assert.equal(res.status, 413);
  });

  test("a path like // is a path, not a host", async () => {
    const answer = await new Promise((resolve, reject) => {
      let text = "";
      const socket = connect(server.address().port, "127.0.0.1", () => socket.write("GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"));
      socket.on("data", (chunk) => (text += chunk)).on("end", () => resolve(text)).on("error", reject);
    });
    assert.match(answer, /^HTTP\/1\.1 200 /);
  });

  test("a failure goes to next(): Express 4 ignores a rejected promise, and Node then stops the server", async () => {
    const failure = new Error("the client went away");
    const req = { url: "/api/app/orders", method: "POST", headers: {}, [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(failure) }) };
    let passed;
    await workspaceRoutes(async () => assert.fail("not called"))(req, {}, (error) => (passed = error));
    assert.equal(passed, failure);
    await staticFiles("/no/such/folder")({ url: "/", method: "GET", headers: {} }, {}, (error) => (passed = error));
    assert.equal(passed.code, "ENOENT");
  });

  test("the adapter passes anything outside /api/ to the next middleware", async () => {
    let nexted = false;
    await workspaceRoutes(async () => {
      throw new Error("not called");
    })({ url: "/orders/1", headers: {} }, {}, () => {
      nexted = true;
    });
    assert.equal(nexted, true);
  });
});

describe("the PostgreSQL store", () => {
  function fakePool(rows = []) {
    const pool = {
      calls: [],
      async query(text, params) {
        pool.calls.push({ text, params });
        return { rows: pool.rows };
      },
      rows,
    };
    return pool;
  }
  const owner = { companyId: COMPANY_A, email: MEMBER };
  const row = { id: "ord_1", title: "Ten boxes", status: "open", created_at: new Date("2026-12-20T12:00:00Z"), updated_at: new Date("2026-12-20T12:00:00Z") };

  test("every query is parameterized and filters by both company_id and member_email", async () => {
    const pool = fakePool([row]);
    const s = createPgOrderStore(pool);
    await s.list(owner);
    await s.get(owner, "ord_1");
    await s.ensureStarter(owner, { id: "ord_s", title: "Sample order", status: "open" });
    await s.create(owner, { id: "ord_2", title: "Ten boxes", status: "open" });
    for (const { text, params } of pool.calls) {
      assert.match(text, /company_id/);
      assert.match(text, /member_email/);
      assert.ok(params.includes(COMPANY_A) && params.includes(MEMBER), text);
      assert.ok(!text.includes(COMPANY_A) && !text.includes(MEMBER), "a value was put into the SQL text");
    }
    assert.match(pool.calls[0].text, /where company_id = \$1 and member_email = \$2 and archived = false/);
    assert.match(pool.calls[2].text, /on conflict \(id\) do nothing/);
  });

  test("rows come back as records; a missing record is null", async () => {
    const s = createPgOrderStore(fakePool([row]));
    assert.deepEqual(await s.get(owner, "ord_1"), {
      id: "ord_1",
      title: "Ten boxes",
      status: "open",
      createdAt: "2026-12-20T12:00:00.000Z",
      updatedAt: "2026-12-20T12:00:00.000Z",
    });
    assert.equal(await createPgOrderStore(fakePool([])).get(owner, "x"), null);
  });

  test("it refuses something that is not a pool, or a table name that is not plain", () => {
    assert.throws(() => createPgOrderStore({}), /pg Pool/);
    assert.throws(() => createPgOrderStore(fakePool(), { table: "orders; drop table orders" }), /plain table name/);
  });

  test("the store keeps tenants apart end to end (the same email in two organizations)", async () => {
    // The memory store stands in for the database here; the SQL above is what enforces it in Postgres.
    const a = await (await get("/api/v1/resources", asWorkspace({ email: MEMBER, companyId: COMPANY_A }))).json();
    const b = await (await get("/api/v1/resources", asWorkspace({ email: MEMBER, companyId: COMPANY_B }))).json();
    assert.notDeepEqual(a.data.items.map((i) => i.id), b.data.items.map((i) => i.id));
  });
});
