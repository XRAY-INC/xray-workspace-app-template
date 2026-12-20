/**
 * Shared scaffolding for the adapter's tests. Not a test file itself.
 *
 * Everything is fake by construction: obviously fake keys, a stubbed Workspace
 * callback, the Base44 stand-in in process, and loopback servers only.
 */
import { createHmac, randomUUID } from "node:crypto";
import http from "node:http";

import { mintExampleToken, stubAuthorize, NOW_MS, NOW_SECONDS } from "../embedded-team-app/test-support.mjs";
import { createAdapterHandler } from "./adapter.mjs";
import { createBase44Connector } from "./connectors/base44.mjs";
import { createFakeBase44 } from "./stand-ins/fake-base44.mjs";

export { NOW_MS, NOW_SECONDS, stubAuthorize };

export const SLUG = "builderadapter";
export const EMBED_KEY = "adapter-embed-key-for-tests-not-a-secret";
export const API_KEY = "adapter-service-api-key-for-tests-only";
export const SIGNING_KEY = "adapter-registry-signing-key-for-tests-only";
export const B44_KEY = "base44-api-key-for-tests-only-not-real";
export const WORKSPACE = "https://workspace.xray.tech";
export const BUILDER = "https://builder.example.test";
export const APP_NAME = "Order tracker";
export const B44_WORKSPACE = "ws_tests_only";

/** The Base44 connector's options in tests: a personal access token, as on the Builder plan. */
export const base44Options = (overrides = {}) => ({
  apiBase: BUILDER,
  appId: "app123",
  apiKey: B44_KEY,
  credential: "personal_access_token",
  workspaceId: B44_WORKSPACE,
  appOrigin: BUILDER,
  ...overrides,
});

/** The Base44 stand-in as the tests use it. */
export const fakeBase44 = (overrides = {}) =>
  createFakeBase44({ apiKey: B44_KEY, workspaceId: B44_WORKSPACE, appId: "app123", publicOrigin: BUILDER, now: () => NOW_MS, ...overrides });
export const COMPANY_A = "org-0000aaaa1111bbbb";
export const COMPANY_B = "org-9999zzzz8888yyyy";
export const MEMBER = "member@example.com";

export const config = Object.freeze({
  slug: SLUG,
  displayName: APP_NAME,
  tagline: "Orders and deliveries",
  embedKeys: Object.freeze([EMBED_KEY]),
  workspaceOrigin: WORKSPACE,
  workspaceApiKey: API_KEY,
  signingKeys: Object.freeze([SIGNING_KEY]),
  offboardGraceMs: 0,
  authorizeTimeoutMs: 500,
  builderOrigin: BUILDER,
});

/** Mint an identity token the way the workspace would, at the fixed clock. */
export const token = (overrides = {}) =>
  mintExampleToken(overrides.key ?? EMBED_KEY, {
    aud: SLUG,
    sub: MEMBER,
    companyId: COMPANY_A,
    scope: ["embed"],
    now: NOW_SECONDS,
    ...overrides,
  });

/** A canary-shaped identity, the way the harness makes one: realistic, random, unmarked. */
export function probeIdentity() {
  const suffix = randomUUID().slice(0, 6);
  return { email: `jordan.lee.${suffix}@example.com`, companyId: `org_${randomUUID().replace(/-/g, "").slice(0, 16)}` };
}

/** The harness signs its resource probes with `read`. */
export const readToken = (identity, overrides = {}) =>
  token({ sub: identity.email, companyId: identity.companyId, scope: ["read"], ttlSeconds: 120, ...overrides });

/** Route the connector's server side fetch into the stand-in, recording each call. */
export function fetchInto(fake) {
  const fn = async (url, init) => {
    fn.requests.push({ url: String(url), headers: init.headers, body: init.body });
    const answer = await fake.api(init.method, new URL(url).pathname, init.headers, init.body);
    return new Response(answer.body, { status: answer.status });
  };
  fn.requests = [];
  return fn;
}

/** Sign an uninstall notice the way the workspace does (docs/contract.md, Privacy). */
export function signNotice(body, { key = SIGNING_KEY, timestamp = NOW_SECONDS } = {}) {
  const raw = JSON.stringify(body);
  const signature = createHmac("sha256", key).update(`${timestamp}.${raw}`).digest("hex");
  return { raw, headers: { "x-xr-timestamp": String(timestamp), "x-xr-signature": `v1=${signature}` } };
}

const servers = new Set();
export async function closeAll() {
  await Promise.all(
    [...servers].map(
      (server) =>
        new Promise((resolve) => {
          server.closeAllConnections();
          server.close(resolve);
        }),
    ),
  );
  servers.clear();
}

/**
 * Start the adapter on loopback. Returns helpers that call it the way the
 * page (`asPage`) and the workspace proxy or certification harness (`asProxy`) do.
 */
export async function startAdapter({
  authorize = stubAuthorize(),
  connector,
  fake,
  roles,
  clock = () => NOW_MS,
  ackFetch,
  ledger,
  configOverrides = {},
  initialState,
} = {}) {
  const base44 = fake ?? createFakeBase44({ apiKey: B44_KEY, workspaceId: B44_WORKSPACE, appId: "app123", publicOrigin: BUILDER, now: clock });
  const fetchImpl = fetchInto(base44);
  const conn = connector ?? createBase44Connector({ ...base44Options(), roles, fetchImpl });
  const events = [];
  const handler = createAdapterHandler({
    config: { ...config, ...configOverrides },
    connector: conn,
    authorize,
    ledger,
    initialState,
    clock,
    fetchImpl: ackFetch,
    onEvent: (e) => events.push(e),
  });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  servers.add(server);
  const origin = `http://127.0.0.1:${server.address().port}`;

  async function request(path, init = {}) {
    const res = await fetch(`${origin}${path}`, { redirect: "manual", ...init });
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: res.status, headers: res.headers, body };
  }
  return {
    origin,
    base44,
    fetchImpl,
    events,
    handler,
    request,
    launch: (bearer) =>
      request("/adapter/launch", { method: "POST", headers: bearer ? { authorization: `Bearer ${bearer}` } : {} }),
    asProxy: (path, tokenValue, init = {}) =>
      request(path, {
        ...init,
        headers: {
          "x-workspace-api-key": API_KEY,
          ...(tokenValue ? { "x-workspace-token": tokenValue } : {}),
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...(init.headers ?? {}),
        },
      }),
  };
}
