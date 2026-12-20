/**
 * Shared scaffolding for the records front end's tests. Not a test file itself.
 *
 * Everything is fake by construction: obviously fake keys and ids, a stubbed
 * Workspace callback, the Airtable stand-in in process, and loopback servers
 * only. No test reaches Airtable or the network.
 */
import { createHmac, randomUUID } from "node:crypto";
import http from "node:http";

import { NOW_MS, NOW_SECONDS, mintExampleToken, stubAuthorize } from "../embedded-team-app/test-support.mjs";
import { createRecordsHandler } from "./app.mjs";
import { parseRecordsConfig } from "./config.mjs";
import { createFakeAirtable } from "./stand-ins/fake-airtable.mjs";
import { createAirtableTransport } from "./transport.mjs";

export { NOW_MS, NOW_SECONDS, stubAuthorize };

export const SLUG = "records";
export const EMBED_KEY = "records-embed-key-for-tests-not-a-secret";
export const API_KEY = "records-service-api-key-for-tests-only";
export const SIGNING_KEY = "records-registry-signing-key-for-tests-only";
export const AIRTABLE_TOKEN = "airtable-token-for-tests-only-not-real";
export const AIRTABLE_API = "https://api.airtable.com";
export const BASE_ID = "appFAKEBASE000001";
export const TABLE_ID = "tblFAKETABLE00001";
export const WORKSPACE = "https://workspace.xray.tech";
export const ORG_FIELD = "Workspace Org";
export const OWNER_FIELD = "Created By";
export const TITLE_FIELD = "Name";
export const EXTRA_FIELD = "Notes";
export const COMPANY_A = "org-0000aaaa1111bbbb";
export const COMPANY_B = "org-9999zzzz8888yyyy";
export const MEMBER = "member@example.com";

export const TEST_ENV = Object.freeze({
  RECORDS_SERVICE_SLUG: SLUG,
  RECORDS_DISPLAY_NAME: "Supplier records",
  RECORDS_TAGLINE: "Suppliers and reviews",
  RECORDS_EMBED_KEY: EMBED_KEY,
  RECORDS_WORKSPACE_ORIGIN: WORKSPACE,
  RECORDS_WORKSPACE_API_KEY: API_KEY,
  RECORDS_SIGNING_KEY: SIGNING_KEY,
  RECORDS_OFFBOARD_GRACE_HOURS: "0",
  RECORDS_AUTHORIZE_TIMEOUT_MS: "500",
  RECORDS_VENDOR: "airtable",
  RECORDS_VENDOR_TIMEOUT_MS: "500",
  RECORDS_ORG_FIELD: ORG_FIELD,
  RECORDS_OWNER_FIELD: OWNER_FIELD,
  RECORDS_TITLE_FIELD: TITLE_FIELD,
  RECORDS_EXTRA_FIELDS: EXTRA_FIELD,
  RECORDS_AIRTABLE_TOKEN: AIRTABLE_TOKEN,
  RECORDS_AIRTABLE_BASE_ID: BASE_ID,
  RECORDS_AIRTABLE_TABLE_ID: TABLE_ID,
});

/** The parsed config every test runs against. Throws loudly if it drifts. */
export function testConfig(overrides = {}) {
  const parsed = parseRecordsConfig({ ...TEST_ENV, ...overrides });
  if (!parsed.ok) throw new Error(`test config invalid: ${parsed.issues.join("; ")}`);
  return parsed.config;
}
export const config = testConfig();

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

export function newFake(clock = () => NOW_MS) {
  return createFakeAirtable({
    token: AIRTABLE_TOKEN,
    baseId: BASE_ID,
    tableId: TABLE_ID,
    orgField: ORG_FIELD,
    ownerField: OWNER_FIELD,
    now: clock,
  });
}

/** Route the transport's fetch into the stand-in, recording each call (headers included, for leak checks). */
export function fetchInto(fake) {
  const fn = async (url, init = {}) => {
    fn.requests.push({ url: String(url), method: init.method ?? "GET", headers: init.headers, body: init.body });
    const answer = await fake.api({ method: init.method ?? "GET", url: String(url), headers: init.headers, body: init.body });
    return new Response(answer.body, { status: answer.status, headers: { "content-type": "application/json" } });
  };
  fn.requests = [];
  return fn;
}

export function airtableTransport(fetchImpl, overrides = {}) {
  return createAirtableTransport({
    apiBase: AIRTABLE_API,
    token: AIRTABLE_TOKEN,
    baseId: BASE_ID,
    tableId: TABLE_ID,
    orgField: ORG_FIELD,
    ownerField: OWNER_FIELD,
    timeoutMs: 500,
    fetchImpl,
    ...overrides,
  });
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
 * Start the app on loopback against a fresh fake Airtable. Returns helpers
 * that call it the way the page (`asPage`) and the workspace proxy or
 * certification harness (`asProxy`) do, plus every audit event it emitted.
 */
export async function startRecords({ authorize = stubAuthorize(), clock = () => NOW_MS, ackFetch, fake, transport } = {}) {
  const airtable = fake ?? newFake(clock);
  const fetchImpl = fetchInto(airtable);
  const events = [];
  const handler = createRecordsHandler({
    config,
    transport: transport ?? airtableTransport(fetchImpl),
    authorize,
    clock,
    fetchImpl: ackFetch,
    onEvent: (e) => events.push(e),
  });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  servers.add(server);
  const origin = `http://127.0.0.1:${server.address().port}`;

  /** Every response the app gave, raw, for leak checks. */
  const responses = [];
  async function request(path, init = {}) {
    const res = await fetch(`${origin}${path}`, { redirect: "manual", ...init });
    const text = await res.text();
    responses.push(text);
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
    airtable,
    fetchImpl,
    events,
    responses,
    handler,
    request,
    asPage: (path, bearer, init = {}) =>
      request(path, {
        ...init,
        headers: {
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...(init.headers ?? {}),
        },
      }),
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

/** A unique Idempotency-Key per create. */
let counter = 0;
export function idempotencyKey() {
  counter += 1;
  return `create-key-${String(counter).padStart(6, "0")}`;
}
