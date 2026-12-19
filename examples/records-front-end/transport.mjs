/**
 * The vendor transport: the ONE place this app talks to the client's records
 * store. Everything about the vendor lives here; the handler (app.mjs) sees
 * only plain records and fixed refusal reasons.
 *
 * ── The interface ──────────────────────────────────────────────────────────
 *
 *   transport.vendor                                 "airtable"
 *   transport.listRecords({ orgId, ownerEmail?, limit })
 *     → { ok: true, records: Record[], truncated: boolean } | Refusal
 *       Records whose org column is `orgId` (and, when given, whose owner
 *       column is `ownerEmail`), at most `limit`, newest first among those
 *       returned. `truncated` says there were more than `limit`.
 *   transport.getRecord(id)
 *     → { ok: true, record: Record } | Refusal
 *       One record by id, WITHOUT any tenant check: the caller owns that
 *       check (app.mjs answers 404 for a record outside the caller's org).
 *   transport.createRecord({ orgId, ownerEmail, fields })
 *     → { ok: true, record: Record } | Refusal
 *       Writes `fields` plus the org and owner columns, which the transport
 *       sets itself. A `fields` object that names the org or owner column is
 *       refused, never merged.
 *
 *   Record  = { id: string, createdTime: string, fields: object }
 *   Refusal = { ok: false, reason: string }   reason is one of REFUSAL_REASONS
 *
 * Rules every transport keeps:
 *   · Never throws. Every failure (timeout, network, redirect, non-2xx,
 *     oversized or malformed body, a shape that does not match) is a refusal.
 *   · The vendor credential appears in no refusal, log, event or response.
 *     Refusals are fixed words; no vendor text and no exception message is
 *     ever passed through.
 *   · An org id is checked with the Workspace's `isRealTenant` BEFORE it goes
 *     anywhere near a query, and every string that goes into a query is
 *     escaped for that query language (below).
 *
 * XRAY's own services use a shared internal Airtable package; this transport
 * is for client code. Zapier Tables would be a second implementation of the
 * same interface; it is not included.
 *
 * Airtable facts this file relies on and that were NOT verified against the
 * live API are marked [unverified]; the README lists them together.
 */
import { z } from "zod";

import { isRealTenant, normalizeEmail } from "../embedded-team-app/identity-token.mjs";

export const REFUSAL_REASONS = Object.freeze([
  "invalid_org", // the org id failed isRealTenant: nothing was sent
  "invalid_owner", // the owner email cannot be put in a query safely: nothing was sent
  "invalid_fields", // a create named the org or owner column, or a non-text value
  "not_found", // getRecord: no such id (or an id that is not an id: nothing was sent)
  "vendor_denied", // 401 or 403 from the vendor: the token is wrong or lacks scope
  "rejected", // 422 (or 400) from the vendor: a field or formula it would not take
  "rate_limited", // 429 from the vendor
  "unavailable", // any other non-2xx
  "redirect", // a 3xx: never followed, because it would carry the token elsewhere
  "timeout",
  "network",
  "too_large",
  "malformed", // not JSON
  "schema", // JSON, but not the shape we expect
  "mismatch", // a created record came back with a different org or owner
]);

/** Airtable's page size ceiling [unverified: documented as 100]. */
export const AIRTABLE_MAX_PAGE_SIZE = 100;
/** The most records one list call will gather, across pages. */
export const MAX_LIST_RECORDS = 1_000;
/** A list page of 100 records fits in this comfortably; anything bigger is refused. */
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_EMAIL_LENGTH = 254;

/** An Airtable record id: `rec` and 14 letters or digits [unverified]. */
export const AIRTABLE_RECORD_ID_PATTERN = /^rec[A-Za-z0-9]{14}$/;

const refuse = (reason) => ({ ok: false, reason });

// ── formula building ────────────────────────────────────────────────────────
//
// FORMULA INJECTION is the main risk in this file. The org id and the owner
// email go into `filterByFormula`, and a value that could close its string
// literal could add `OR TRUE()` and read every organization's rows.
//
// Three locks, any one of which would hold on its own:
//   1. The org id must pass `isRealTenant`, whose pattern allows letters,
//      digits, `_` and `-` only. It can never contain a quote.
//   2. Every value is written as a double quoted string literal, and a value
//      that holds anything that could end or bend that literal (`"`, `\`,
//      control characters, line separators, typographic quotes) is REFUSED,
//      never escaped. Airtable's escaping rules inside formula strings are
//      not something this file relies on [unverified], and no verified
//      Workspace email or org id needs those characters.
//   3. app.mjs filters the records it gets back by org and owner AGAIN, in
//      code, so a filter the vendor misread still cannot widen what a caller
//      sees.
//
// Field names are not escaped at all: config.mjs refuses any field name that
// could close `{...}`, at startup.

/** Characters refused inside a formula string: quotes, backslash, controls, line/paragraph separators, typographic quotes. */
const UNSAFE_LITERAL = /["\\\u0000-\u001f\u007f-\u009f\u2028\u2029\u2018\u2019\u201c\u201d]/;

/**
 * A value as an Airtable formula string literal, or null when it cannot be
 * written safely. Never throws.
 */
export function formulaString(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_EMAIL_LENGTH) return null;
  if (UNSAFE_LITERAL.test(value)) return null;
  return `"${value}"`;
}

/**
 * The exact filter the transport sends:
 *   AND({Org}="org_x")
 *   AND({Org}="org_x",{Owner}="pat@example.com")
 * Returns null when either value fails its check; then nothing is sent.
 */
export function scopeFormula({ orgField, ownerField, orgId, ownerEmail }) {
  if (!isRealTenant(orgId)) return null;
  const org = formulaString(orgId);
  if (!org) return null;
  const terms = [`{${orgField}}=${org}`];
  if (ownerEmail !== undefined) {
    const owner = formulaString(ownerEmail);
    if (!owner) return null;
    terms.push(`{${ownerField}}=${owner}`);
  }
  return `AND(${terms.join(",")})`;
}

// ── response shapes ─────────────────────────────────────────────────────────

const recordSchema = z.object({
  id: z.string().regex(AIRTABLE_RECORD_ID_PATTERN),
  createdTime: z.string().min(1).max(64),
  // Airtable omits empty cells from `fields` [unverified], so every key is optional.
  fields: z.record(z.string(), z.unknown()),
});
const listSchema = z.object({
  records: z.array(recordSchema).max(AIRTABLE_MAX_PAGE_SIZE),
  // An opaque continuation token [unverified shape]; passed back only as a query parameter.
  offset: z.string().min(1).max(512).optional(),
});

const plain = (record) => ({ id: record.id, createdTime: record.createdTime, fields: { ...record.fields } });

/** Read at most `limit` bytes. Null when the body is bigger. */
async function readBounded(response, limit) {
  const declared = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > limit) return null;
  const body = response.body;
  if (!body || typeof body.getReader !== "function") {
    const text = await response.text();
    return Buffer.byteLength(text) > limit ? null : text;
  }
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function reasonForStatus(status) {
  if (status >= 300 && status < 400) return "redirect";
  if (status === 401 || status === 403) return "vendor_denied";
  if (status === 404) return "not_found";
  if (status === 400 || status === 422) return "rejected";
  if (status === 429) return "rate_limited";
  return "unavailable";
}

/**
 * The Airtable transport.
 *
 *   GET  {apiBase}/v0/{baseId}/{tableId}?filterByFormula=&pageSize=[&offset=]
 *   GET  {apiBase}/v0/{baseId}/{tableId}/{recordId}
 *   POST {apiBase}/v0/{baseId}/{tableId}   {"fields":{…},"typecast":false}
 *   Authorization: Bearer <token>           [unverified: endpoints and body as documented]
 *
 * @param {{
 *   apiBase: string, token: string, baseId: string, tableId: string,
 *   orgField: string, ownerField: string, timeoutMs: number,
 *   fetchImpl?: typeof fetch,
 * }} options
 */
export function createAirtableTransport(options) {
  const { apiBase, token, baseId, tableId, orgField, ownerField, timeoutMs } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const tableUrl = new URL(`/v0/${encodeURIComponent(baseId)}/${encodeURIComponent(tableId)}`, apiBase);
  if (tableUrl.origin !== new URL(apiBase).origin) throw new Error("airtable table URL escaped the configured origin");

  /** One HTTP call. Returns { ok, json } or a refusal. Never throws, never echoes. */
  async function call(url, init = {}) {
    let response;
    try {
      response = await fetchImpl(url.toString(), {
        method: init.method ?? "GET",
        redirect: "manual",
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
          ...(init.body ? { "Content-Type": "application/json" } : {}),
        },
        ...(init.body ? { body: init.body } : {}),
      });
    } catch (error) {
      const name = error?.name;
      return refuse(name === "TimeoutError" || name === "AbortError" ? "timeout" : "network");
    }
    if (response.redirected === true) return refuse("redirect");
    const status = Number(response.status);
    if (status < 200 || status >= 300) {
      // Drain nothing, echo nothing: the vendor's error text never travels on.
      await response.body?.cancel?.().catch(() => {});
      return refuse(reasonForStatus(status));
    }
    let text;
    try {
      text = await readBounded(response, MAX_RESPONSE_BYTES);
    } catch {
      return refuse("network");
    }
    if (text === null) return refuse("too_large");
    try {
      return { ok: true, json: JSON.parse(text) };
    } catch {
      return refuse("malformed");
    }
  }

  async function listRecords({ orgId, ownerEmail, limit }) {
    if (!isRealTenant(orgId)) return refuse("invalid_org");
    const owner = ownerEmail === undefined ? undefined : normalizeEmail(ownerEmail);
    if (owner !== undefined && (!owner.includes("@") || !formulaString(owner))) return refuse("invalid_owner");
    const formula = scopeFormula({ orgField, ownerField, orgId, ownerEmail: owner });
    if (!formula) return refuse("invalid_org");
    const want = Math.min(Math.max(Math.trunc(Number(limit)) || 1, 1), MAX_LIST_RECORDS);

    const records = [];
    let offset;
    // Bounded even against a vendor that keeps answering with an offset and no rows.
    for (let page = 0; page < Math.ceil(MAX_LIST_RECORDS / AIRTABLE_MAX_PAGE_SIZE) + 1; page += 1) {
      const url = new URL(tableUrl);
      url.searchParams.set("filterByFormula", formula);
      url.searchParams.set("pageSize", String(Math.min(AIRTABLE_MAX_PAGE_SIZE, want - records.length)));
      if (offset) url.searchParams.set("offset", offset);
      const answer = await call(url);
      if (!answer.ok) return answer;
      const parsed = listSchema.safeParse(answer.json);
      if (!parsed.success) return refuse("schema");
      records.push(...parsed.data.records.map(plain));
      offset = parsed.data.offset;
      if (!offset) return { ok: true, records: newestFirst(records), truncated: false };
      if (records.length >= want) return { ok: true, records: newestFirst(records).slice(0, want), truncated: true };
    }
    return { ok: true, records: newestFirst(records).slice(0, want), truncated: true };
  }

  async function getRecord(id) {
    // Not an id: answer exactly like an id that does not exist, and send nothing.
    if (typeof id !== "string" || !AIRTABLE_RECORD_ID_PATTERN.test(id)) return refuse("not_found");
    const answer = await call(new URL(`${tableUrl.pathname}/${id}`, tableUrl));
    if (!answer.ok) return answer;
    const parsed = recordSchema.safeParse(answer.json);
    if (!parsed.success || parsed.data.id !== id) return refuse("schema");
    return { ok: true, record: plain(parsed.data) };
  }

  async function createRecord({ orgId, ownerEmail, fields }) {
    if (!isRealTenant(orgId)) return refuse("invalid_org");
    const owner = normalizeEmail(ownerEmail ?? "");
    if (!owner.includes("@") || !formulaString(owner)) return refuse("invalid_owner");
    if (typeof fields !== "object" || fields === null || Array.isArray(fields)) return refuse("invalid_fields");
    const identityColumns = new Set([orgField.toLowerCase(), ownerField.toLowerCase()]);
    for (const [key, value] of Object.entries(fields)) {
      // The tenant and the owner come from the verified identity, never from
      // the caller, so a `fields` that names either column is refused here
      // too, not overwritten: app.mjs refuses it first, this is the second lock.
      if (identityColumns.has(key.trim().toLowerCase())) return refuse("invalid_fields");
      if (typeof value !== "string") return refuse("invalid_fields");
    }
    const body = JSON.stringify({ fields: { ...fields, [orgField]: orgId, [ownerField]: owner }, typecast: false });
    const answer = await call(tableUrl, { method: "POST", body });
    if (!answer.ok) return answer;
    const parsed = recordSchema.safeParse(answer.json);
    if (!parsed.success) return refuse("schema");
    // Trust nothing: the record that came back must carry what we wrote.
    if (parsed.data.fields[orgField] !== orgId || parsed.data.fields[ownerField] !== owner) return refuse("mismatch");
    return { ok: true, record: plain(parsed.data) };
  }

  return Object.freeze({ vendor: "airtable", listRecords, getRecord, createRecord });
}

function newestFirst(records) {
  return [...records].sort((a, b) => String(b.createdTime).localeCompare(String(a.createdTime)));
}

/** Refuse to boot with something that is not a transport. */
export function assertTransport(transport) {
  for (const name of ["listRecords", "getRecord", "createRecord"]) {
    if (typeof transport?.[name] !== "function") throw new Error(`transport is missing ${name}`);
  }
  if (typeof transport.vendor !== "string" || transport.vendor.length === 0) throw new Error("transport has no vendor name");
  return transport;
}

/** The transport the config names. */
export function transportFromConfig(config, fetchImpl) {
  if (config.vendor?.name === "airtable") {
    return createAirtableTransport({
      apiBase: config.vendor.apiBase,
      token: config.vendor.token,
      baseId: config.vendor.baseId,
      tableId: config.vendor.tableId,
      timeoutMs: config.vendor.timeoutMs,
      orgField: config.fields.org,
      ownerField: config.fields.owner,
      fetchImpl,
    });
  }
  throw new Error("no transport for the configured vendor");
}
