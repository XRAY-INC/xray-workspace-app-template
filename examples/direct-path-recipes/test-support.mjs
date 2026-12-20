/**
 * Shared scaffolding for the direct path recipes' tests, in Node and in Deno.
 * Not a test file itself. `node:*` only.
 *
 * Everything is fake by construction: the keys are literal strings that say
 * so, the Workspace is a stub function, and no test reaches the network.
 */
import { createHmac, randomUUID } from "node:crypto";

import { WORKSPACE_TOKEN_ISSUER } from "./lovable/supabase/functions/_shared/workspace-kit/identity-token.mjs";

export const SLUG = "ordertracker";
export const WORKSPACE = "https://workspace.xray.tech";
export const EMBED_KEY = "fake-embed-key-for-tests-only-0001";
export const NEXT_EMBED_KEY = "fake-next-embed-key-for-tests-only-0002";
export const API_KEY = "fake-service-api-key-for-tests-only-0003";
export const COMPANY_A = "org-0000aaaa1111bbbb";
export const COMPANY_B = "org-9999zzzz8888yyyy";
export const MEMBER = "member@example.com";

export const ENV = Object.freeze({
  WORKSPACE_SLUG: SLUG,
  WORKSPACE_ORIGIN: WORKSPACE,
  WORKSPACE_API_KEY: API_KEY,
  WORKSPACE_EMBED_KEY: EMBED_KEY,
  APP_VERSION: "1.2.3",
});

export const LISTING = Object.freeze({
  displayName: "Order tracker",
  tagline: "Orders, status and delivery dates",
  description: "Tracks each member's orders inside XRAY Workspace.",
  embedPath: "/",
});

/**
 * TEST ONLY: mint a token the way the Workspace does. The Workspace is the
 * only real minter; nothing a recipe deploys imports this file.
 */
export function mintToken(options = {}) {
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const ttl = options.ttlSeconds ?? 300;
  const header = { alg: options.alg ?? "HS256", typ: "JWT" };
  const claims = {
    iss: options.iss ?? WORKSPACE_TOKEN_ISSUER,
    aud: options.aud ?? SLUG,
    sub: options.sub ?? MEMBER,
    scope: options.scope ?? ["embed"],
    iat: options.iat ?? now,
    exp: options.exp ?? now + ttl,
    jti: options.jti ?? randomUUID(),
    ...(options.companyId === null ? {} : { companyId: options.companyId ?? COMPANY_A }),
  };
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signingInput = `${encode(header)}.${encode(claims)}`;
  const signature = createHmac("sha256", options.key ?? EMBED_KEY).update(signingInput).digest("base64url");
  return `${signingInput}.${signature}`;
}

/** Break the HMAC, keep the header and claims (the harness's tamper). */
export function tamper(jwt) {
  const [h, c, s] = jwt.split(".");
  return `${h}.${c}.${s[0] === "A" ? "B" : "A"}${s.slice(1)}`;
}

/** A canary identity like the harness makes: a realistic email, a fresh organization. */
export function probeIdentity() {
  const suffix = randomUUID().slice(0, 6);
  return { email: `jordan.lee.${suffix}@example.com`, companyId: `org_${randomUUID().replace(/-/g, "").slice(0, 16)}` };
}

/** An in-memory store with the recipe's five methods. Tests only: an edge function forgets it. */
export function createMemoryStore() {
  const rows = new Map();
  const key = (owner, id) => JSON.stringify([owner.companyId, owner.email, id]);
  const stamp = () => new Date(Date.UTC(2026, 11, 20, 12, rows.size)).toISOString();
  const view = (row) => ({ id: row.id, title: row.title, status: row.status, createdAt: row.createdAt, updatedAt: row.updatedAt });
  const store = {
    calls: [],
    readyAnswer: true,
    async ready() {
      store.calls.push(["ready"]);
      if (store.readyAnswer instanceof Error) throw store.readyAnswer;
      return store.readyAnswer;
    },
    async list(owner) {
      store.calls.push(["list", owner]);
      return [...rows.values()]
        .filter((row) => row.companyId === owner.companyId && row.email === owner.email)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(view);
    },
    async get(owner, id) {
      store.calls.push(["get", owner, id]);
      const row = rows.get(key(owner, id));
      return row ? view(row) : null;
    },
    async ensureStarter(owner, record) {
      store.calls.push(["ensureStarter", owner, record.id]);
      if (!rows.has(key(owner, record.id))) {
        const at = stamp();
        rows.set(key(owner, record.id), { ...owner, ...record, createdAt: at, updatedAt: at });
      }
    },
    async create(owner, record) {
      store.calls.push(["create", owner, record.id]);
      const at = stamp();
      const row = { ...owner, ...record, createdAt: at, updatedAt: at };
      rows.set(key(owner, record.id), row);
      return view(row);
    },
    count: () => rows.size,
  };
  return store;
}

/**
 * A stand-in for `POST {workspace}/api/v1/registry/{slug}/authorize`. `answer`
 * is called per request; it returns a Response. Records every call.
 */
export function fakeAuthorize(answer) {
  const fn = async (url, init) => {
    fn.calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body), redirect: init.redirect });
    return fn.answer(url, init);
  };
  fn.calls = [];
  fn.answer = answer ?? allowAs("MEMBER");
  return fn;
}

/** The Workspace saying yes, for the token's own member and organization. */
export function allowAs(orgRole, { email = MEMBER, companyId = COMPANY_A } = {}) {
  return () =>
    new Response(
      JSON.stringify({
        data: {
          active: true,
          subject: { email, companyId },
          access: { orgRole, deptSlugs: [], roleSlugs: [], permissions: [] },
          expiresAt: new Date(Date.now() + 120_000).toISOString(),
          asOf: new Date().toISOString(),
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
}
