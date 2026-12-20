/**
 * records-front-end: a small code front end on a client's own data.
 *
 *   Workspace frame  ->  this app (/embed)  ->  ONE table in the client's Airtable
 *
 * Airtable and Zapier Interfaces cannot take a Workspace identity, so their
 * data comes into the workspace through a small registered app like this one:
 * it verifies the member exactly as embedded-team-app does (and imports its
 * modules), then reads and writes ONE configured table through the vendor's
 * REST API (transport.mjs), scoped to the member's organization.
 *
 * Who sees what:
 *   · A member's RESOURCES (and ⌘K search, and lookup) are the records they
 *     created in their organization. Someone else's record answers 404.
 *     Served offline from the verified token, like embedded-team-app's own
 *     rows, so certification can reach them before the app is live.
 *   · The framed PAGE lists every record in the member's organization and
 *     creates new ones. Both read other people's rows or write, so both ask
 *     the workspace first (the authorize callback) and fail closed.
 *   · The org and owner columns are set HERE, from the verified identity, on
 *     every create. A request body that names them is refused.
 *
 * This app keeps no copy of the client's rows. The only things it holds are
 * an idempotency ledger for creates, in memory. Offboarding therefore
 * deletes that ledger and says, in the ack, that the client's own table was
 * not touched: the table belongs to the client.
 *
 * Exports a request handler, so a test can mount it on http.
 */
import { readFile } from "node:fs/promises";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import { authorizeRequest } from "../embedded-team-app/authorize.mjs";
import { isRealTenant, normalizeEmail, verifyIdentityToken } from "../embedded-team-app/identity-token.mjs";
import {
  MAX_NOTICE_BYTES,
  ORG_EXPORT_PATH,
  ORG_EXPORT_SCOPE,
  ORG_OFFBOARD_PATH,
  createOffboarding,
  exportPage,
  parseExportRequest,
  parseOffboardNotice,
  verifyNoticeSignature,
} from "../embedded-team-app/privacy.mjs";
import { themeFromSearch } from "../embedded-team-app/public/protocol.mjs";
import { MAX_LIST_RECORDS, assertTransport } from "./transport.mjs";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));

const STATIC = new Map([
  ["/embed/protocol.mjs", [here("../embedded-team-app/public/protocol.mjs"), "text/javascript; charset=utf-8"]],
  ["/embed/records.mjs", [here("./public/records.mjs"), "text/javascript; charset=utf-8"]],
  ["/embed/records.css", [here("./public/records.css"), "text/css; charset=utf-8"]],
]);

const MAX_BODY_BYTES = 8 * 1024;
const ALLOWED_METHODS = new Set(["GET", "POST"]);
export const RECORDS_VERSION = "1.0.0";
/** One page of a member's own records, for the resource list and search. */
const OWN_PAGE = 100;
/** Airtable asks a client that hit its rate limit to wait 30 seconds [unverified]. */
const RATE_LIMIT_RETRY_SECONDS = 30;
/** Scopes that may open the framed page's backend. `merge` and `org-export` never do. */
const PAGE_SCOPES = Object.freeze(["read", "write", "embed"]);
/** A create needs one of these. A read-scoped token never writes. */
const WRITE_SCOPES = Object.freeze(["write", "embed"]);

const idempotencyKeySchema = z.string().trim().regex(/^[A-Za-z0-9_-]{8,128}$/);
/** Title: one line of plain text. Extra fields: plain text, line breaks allowed. */
const NO_CONTROLS = /^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]*$/;
const NO_CONTROLS_BUT_BREAKS = /^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]*$/;

/** The page the Workspace frames. Only the Workspace may frame it. */
export function embedCsp(config) {
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self'",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${config.workspaceOrigin}`,
  ].join("; ");
}

/**
 * The manifest declares exactly what this process serves, and no more.
 * `merge: false`: folding one person into another would mean rewriting the
 * owner column of rows in the client's table, which is a write into client
 * data this example does not make. `pages: false`: a framed page, not
 * server-driven UI.
 */
export function buildManifest(config) {
  return {
    service: config.slug,
    displayName: config.displayName,
    contractVersion: "v1",
    tagline: config.tagline,
    icon: "clipboard-list",
    description:
      "A code front end on one table in your organization's own records store. Members see their organization's records and add new ones, with their Workspace identity.",
    requiredTier: "free",
    capabilities: {
      pages: false,
      events: false,
      embed: { path: "/embed" },
      search: true,
      searchLookup: true,
      merge: false,
      orgExport: true,
      orgOffboard: true,
    },
    requestedGrants: {
      identity: {
        // Required: every row is keyed by the organization.
        companyId: true,
        tier: false,
        tools: false,
        // The authorize callback's answer carries `access`, and authorize.mjs
        // refuses an answer without it. Roles are never used here.
        access: true,
      },
      facts: [],
      events: [],
      embed: true,
      byokRelayPaths: [],
    },
    certification: {
      healthPath: "/api/v1/health",
      resourcePath: "/api/v1/resources",
      recordPathTemplate: "/api/v1/resources/{id}",
    },
  };
}

function escapeHtml(value) {
  return String(value).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
}

function embedHtml(config, theme) {
  const name = escapeHtml(config.displayName);
  // Dark is the default. `?theme=` (already narrowed to light or dark) wins
  // for the first paint, and the workspace's theme message after that.
  const mode = theme ?? "dark";
  const extraInputs = config.fields.extra
    .map(
      (field, index) => `
          <label for="extra-${index}">${escapeHtml(field)}</label>
          <input id="extra-${index}" data-field="${escapeHtml(field)}" type="text" maxlength="1000" autocomplete="off" />`,
    )
    .join("");
  return `<!doctype html>
<html lang="en" data-theme="${mode}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="xray-workspace-origin" content="${escapeHtml(config.workspaceOrigin)}" />
    <title>${name}</title>
    <link rel="stylesheet" href="/embed/records.css" />
    <script type="module" src="/embed/records.mjs"></script>
  </head>
  <body>
    <main>
      <h1 class="sr-only">${name}</h1>
      <p id="status" role="status">Connecting to your workspace&hellip;</p>
      <div id="alert" role="alert" hidden></div>
      <section id="signed-in" hidden>
        <form id="create-form">
          <label for="record-title">${escapeHtml(config.fields.title)}</label>
          <input id="record-title" data-field="${escapeHtml(config.fields.title)}" type="text" maxlength="200" required autocomplete="off" />${extraInputs}
          <button type="submit">Add record</button>
        </form>
        <h2>Records in your organization</h2>
        <ul id="records"></ul>
        <p id="records-empty" hidden>No records yet.</p>
      </section>
    </main>
  </body>
</html>`;
}

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

function sendJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    ...SECURITY_HEADERS,
    ...headers,
  });
  res.end(payload);
}
const ok = (res, data, status = 200) => sendJson(res, status, { data });
/** Every failure is one fixed code and one sentence we wrote: no exception or vendor text, ever. */
const fail = (res, status, code, message, headers) => sendJson(res, status, { error: { code, message } }, headers);

function constantTimeEquals(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

function bearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer ([A-Za-z0-9_.-]{10,4096})$/.exec(header);
  return match ? match[1] : null;
}

async function readRawBody(req, limit) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) return { error: "too_large" };
    chunks.push(chunk);
  }
  return { value: Buffer.concat(chunks).toString("utf8") };
}

async function readJsonBody(req) {
  const raw = await readRawBody(req, MAX_BODY_BYTES);
  if (raw.error) return raw;
  if (raw.value.length === 0) return { value: {} };
  try {
    const parsed = JSON.parse(raw.value);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { error: "not_object" };
    return { value: parsed };
  } catch {
    return { error: "malformed" };
  }
}

/**
 * @param {{
 *   config: object,                        // parseRecordsConfig(...).config
 *   transport: object,                     // transport.mjs
 *   authorize?: Function,                  // defaults to the real callback; tests stub it
 *   fetchImpl?: typeof fetch,              // the authorize callback's and the offboarding ack's fetch
 *   clock?: () => number,                  // milliseconds
 *   onEvent?: (event: object) => void,     // audit hook; never receives a token or an email
 * }} options
 */
export function createRecordsHandler(options) {
  const { config, fetchImpl, onEvent = () => {} } = options;
  const clock = options.clock ?? Date.now;
  const authorize = options.authorize ?? authorizeRequest;
  const transport = assertTransport(options.transport);
  const manifest = buildManifest(config);
  const nowSeconds = () => Math.floor(clock() / 1000);
  const { org: ORG, owner: OWNER, title: TITLE, extra: EXTRA } = config.fields;
  const identityColumns = new Set([ORG.toLowerCase(), OWNER.toLowerCase()]);

  /** [companyId, email, key] → { status, body } | "pending". Bounded; a real service persists it. */
  const idempotency = new Map();

  /** Everything this process holds for one organization, gone. */
  function purgeTenant(companyId) {
    let deleted = 0;
    for (const key of idempotency.keys()) {
      if (JSON.parse(key)[0] === companyId) {
        idempotency.delete(key);
        deleted += 1;
      }
    }
    return {
      deleted,
      // Told to the workspace with the ack, because it is true and nobody else
      // will say it: this app holds no copy of the rows, and it does not
      // delete the client's own table. The client owns that table.
      note: `This app held no copy of the organization's records. Rows in the client's own ${transport.vendor} table were not deleted; the client owns that table.`,
    };
  }

  const offboarding = createOffboarding({
    slug: config.slug,
    workspaceOrigin: config.workspaceOrigin,
    apiKey: config.workspaceApiKey,
    deleteOrg: purgeTenant,
    now: clock,
    fetchImpl,
    graceMs: config.offboardGraceMs,
    log: (level, event, fields) => onEvent({ type: event, level, ...fields }),
  });

  const hasServiceKey = (req) => {
    const sent = req.headers["x-workspace-api-key"];
    return typeof sent === "string" && constantTimeEquals(sent, config.workspaceApiKey);
  };

  // ── tenancy, in code, after every vendor read (defence in depth) ─────────

  const inOrg = (record, companyId) => record.fields[ORG] === companyId;
  const ownedBy = (record, email) => typeof record.fields[OWNER] === "string" && normalizeEmail(record.fields[OWNER]) === email;

  /** Keep only what the caller may see, and say (without detail) when the vendor sent more. */
  function scoped(op, records, companyId, email) {
    const kept = records.filter((r) => inOrg(r, companyId) && (email === undefined || ownedBy(r, email)));
    if (kept.length !== records.length) onEvent({ type: "vendor_scope_leak", op, dropped: records.length - kept.length });
    return kept;
  }

  function vendorFailure(res, op, reason) {
    onEvent({ type: "vendor_refused", op, reason });
    if (reason === "rate_limited") {
      return fail(res, 429, "RATE_LIMITED", "The records store is busy. Try again shortly.", {
        "retry-after": String(RATE_LIMIT_RETRY_SECONDS),
      });
    }
    return fail(res, 502, "VENDOR_UNAVAILABLE", "The records store could not be reached.");
  }

  const text = (value) => (typeof value === "string" ? value : "");
  const recordView = (record) => ({
    id: record.id,
    // `title` is what the workspace (and the harness) reads as the record's name.
    title: text(record.fields[TITLE]).trim() || "Untitled",
    createdAt: record.createdTime,
    fields: Object.fromEntries(EXTRA.map((name) => [name, text(record.fields[name])])),
  });

  /** One record as a ⌘K result. The link opens the page at that record. */
  const searchResult = (record, score) => ({
    id: record.id,
    service: config.slug,
    type: "record",
    title: recordView(record).title,
    snippet: `Record · added ${String(record.createdTime).slice(0, 10)}`,
    deepLink: `/svc/${config.slug}?at=${encodeURIComponent(`/embed?record=${record.id}`)}`,
    score,
  });

  // ── the resource surface: service key AND signed token, offline ──────────

  /**
   * Exactly embedded-team-app's rule: both credentials, `?email=` may only
   * agree, an export token opens nothing else. Read offline (no callback),
   * because certification runs before the app is live.
   */
  function resolveIdentity(req, url) {
    if (!hasServiceKey(req)) return { status: 401, code: "UNAUTHENTICATED" };
    const raw = req.headers["x-workspace-token"] ?? bearerToken(req);
    if (typeof raw !== "string" || raw.length === 0) return { status: 401, code: "UNAUTHENTICATED" };
    const verified = verifyIdentityToken(raw, { secrets: config.embedKeys, audience: config.slug, now: nowSeconds() });
    if (!verified.ok) {
      onEvent({ type: "resource_token_rejected", reason: verified.reason });
      return { status: 401, code: "UNAUTHENTICATED" };
    }
    if (verified.identity.scope.includes(ORG_EXPORT_SCOPE)) return { status: 403, code: "SCOPE_INSUFFICIENT" };
    const hint = (url.searchParams.get("email") ?? "").trim().toLowerCase();
    if (hint.length > 0 && hint !== verified.identity.email) {
      onEvent({ type: "resource_hint_mismatch" });
      return { status: 403, code: "IDENTITY_MISMATCH" };
    }
    // The org id goes into a vendor query: it has to be a real tenant first.
    if (!isRealTenant(verified.identity.companyId)) {
      onEvent({ type: "synthetic_tenant_refused" });
      return { status: 403, code: "TENANT_NOT_ELIGIBLE" };
    }
    return { email: verified.identity.email, companyId: verified.identity.companyId };
  }

  const denial = (code) =>
    code === "IDENTITY_MISMATCH"
      ? "The requested identity does not match the signed token."
      : code === "SCOPE_INSUFFICIENT"
        ? "That token is for organization export only."
        : code === "TENANT_NOT_ELIGIBLE"
          ? "This app does not serve demo or synthetic organizations."
          : "This endpoint needs the service key and a signed identity token.";

  /** The caller's own records: filtered by the vendor, then again here. */
  async function ownRecords(who, op) {
    const answer = await transport.listRecords({ orgId: who.companyId, ownerEmail: who.email, limit: OWN_PAGE });
    if (!answer.ok) return answer;
    return { ok: true, records: scoped(op, answer.records, who.companyId, who.email) };
  }

  /** One record, only if it is the caller's (org AND owner). Otherwise "not_found", like a made-up id. */
  async function ownRecord(who, id) {
    const answer = await transport.getRecord(id);
    if (!answer.ok) return answer;
    if (!inOrg(answer.record, who.companyId) || !ownedBy(answer.record, who.email)) {
      onEvent({ type: "record_scope_refused" });
      return { ok: false, reason: "not_found" };
    }
    return answer;
  }

  // ── the framed page's backend: bearer token, ONLINE ──────────────────────

  /**
   * Both page routes read other people's rows or write, so both run the
   * callback. Order: verify the token; the scope; a real tenant; then ask
   * the workspace. Only the workspace saying no is a 403; not being able to
   * ask is a 503. The same split as embedded-team-app's `authenticate`.
   */
  async function authenticatePage(req, { mutating }) {
    const token = bearerToken(req);
    if (!token) return { error: [401, "UNAUTHENTICATED", "Send the workspace identity token as a bearer token."] };
    const verified = verifyIdentityToken(token, { secrets: config.embedKeys, audience: config.slug, now: nowSeconds() });
    if (!verified.ok) {
      onEvent({ type: "page_refused", stage: "token", reason: verified.reason });
      return verified.reason === "expired"
        ? { error: [401, "TOKEN_EXPIRED", "That workspace token has expired."] }
        : { error: [401, "UNAUTHENTICATED", "That workspace token was not accepted."] };
    }
    const { identity } = verified;
    if (!identity.scope.some((scope) => PAGE_SCOPES.includes(scope))) {
      onEvent({ type: "page_refused", stage: "scope" });
      return { error: [403, "SCOPE_INSUFFICIENT", "That token cannot open this app."] };
    }
    if (mutating && !identity.scope.some((scope) => WRITE_SCOPES.includes(scope))) {
      onEvent({ type: "page_refused", stage: "scope" });
      return { error: [403, "SCOPE_INSUFFICIENT", "This workspace token may only read. Open the app from the workspace to add records."] };
    }
    if (!isRealTenant(identity.companyId)) {
      onEvent({ type: "page_refused", stage: "tenant" });
      return { error: [403, "TENANT_NOT_ELIGIBLE", "This app does not serve demo or synthetic organizations."] };
    }
    const current = await authorize({ token, identity, config, fetchImpl, clock });
    if (!current.ok) {
      onEvent({ type: "page_refused", stage: "authorize", reason: current.reason });
      if (current.reason === "expired") return { error: [401, "TOKEN_EXPIRED", "That workspace token has expired."] };
      if (current.reason === "forbidden") {
        return { error: [403, "NOT_AUTHORIZED", "Your workspace access to this app has changed. Re-open it from the workspace."] };
      }
      return { error: [503, "AUTHORIZATION_UNAVAILABLE", "Could not confirm your access. Try again."] };
    }
    return { access: current.access };
  }

  /** The authorization can lapse while the vendor answers: check at the last moment. */
  const stillValid = (access) => clock() < access.expiresAtMs;
  const expiredNow = (res) => fail(res, 401, "TOKEN_EXPIRED", "That workspace token expired before this could be completed.");

  /**
   * A create body is `{ "fields": { "<title field>": "…", "<extra field>": "…" } }`
   * and nothing else. Returns the fields, or an error tuple. A body naming the
   * org or owner column is refused with its own code and logged (by count,
   * never by value): identity is not user input.
   */
  function parseCreateBody(value) {
    const keys = Object.keys(value);
    if (keys.length !== 1 || keys[0] !== "fields") return { error: [400, "VALIDATION_ERROR", "Send only { fields }."] };
    const fields = value.fields;
    if (typeof fields !== "object" || fields === null || Array.isArray(fields)) {
      return { error: [400, "VALIDATION_ERROR", "fields must be an object."] };
    }
    const named = Object.keys(fields).filter((key) => identityColumns.has(key.trim().toLowerCase()));
    if (named.length > 0) {
      onEvent({ type: "create_identity_field_refused", count: named.length });
      return { error: [400, "IDENTITY_FIELD_REFUSED", "The organization and owner are set from your workspace identity, not the request."] };
    }
    const out = {};
    for (const [key, raw] of Object.entries(fields)) {
      if (key !== TITLE && !EXTRA.includes(key)) return { error: [400, "VALIDATION_ERROR", "That field cannot be written."] };
      if (typeof raw !== "string") return { error: [400, "VALIDATION_ERROR", "Every field must be text."] };
      const v = raw.trim();
      if (key === TITLE) {
        if (v.length < 1 || v.length > 200 || !NO_CONTROLS.test(v)) {
          return { error: [400, "VALIDATION_ERROR", "The title must be 1 to 200 characters of plain text."] };
        }
      } else if (v.length > 1_000 || !NO_CONTROLS_BUT_BREAKS.test(v)) {
        return { error: [400, "VALIDATION_ERROR", "A field must be at most 1000 characters of plain text."] };
      }
      if (v.length > 0) out[key] = v;
    }
    if (!out[TITLE]) return { error: [400, "VALIDATION_ERROR", "A title is required."] };
    return { fields: out };
  }

  async function createOnPage(req, res) {
    const auth = await authenticatePage(req, { mutating: true });
    if (auth.error) return fail(res, ...auth.error);
    const { access } = auth;
    const key = idempotencyKeySchema.safeParse(req.headers["idempotency-key"]);
    if (!key.success) return fail(res, 400, "IDEMPOTENCY_KEY_REQUIRED", "Send an Idempotency-Key header of 8 to 128 letters, digits, - or _.");
    const body = await readJsonBody(req);
    if (body.error === "too_large") return fail(res, 413, "PAYLOAD_TOO_LARGE", "That request body is too large.");
    if (body.error) return fail(res, 400, "VALIDATION_ERROR", "Body must be a JSON object.");
    const parsed = parseCreateBody(body.value);
    if (parsed.error) return fail(res, ...parsed.error);

    if (!stillValid(access)) return expiredNow(res);
    const ledgerKey = JSON.stringify([access.companyId, access.email, key.data]);
    const seen = idempotency.get(ledgerKey);
    if (seen === "pending") return fail(res, 409, "IDEMPOTENCY_IN_FLIGHT", "That request is still being handled.");
    if (seen) return sendJson(res, seen.status, seen.body);
    if (idempotency.size > 5_000) idempotency.clear();
    idempotency.set(ledgerKey, "pending");

    const created = await transport.createRecord({ orgId: access.companyId, ownerEmail: access.email, fields: parsed.fields });
    if (!created.ok) {
      // Not recorded: a refused create may be retried with the same key.
      idempotency.delete(ledgerKey);
      return vendorFailure(res, "create", created.reason);
    }
    const answer = { status: 201, body: { data: { ...recordView(created.record), mine: true } } };
    idempotency.set(ledgerKey, answer);
    onEvent({ type: "record_created", companyId: access.companyId });
    return sendJson(res, answer.status, answer.body);
  }

  async function listOnPage(req, res) {
    const auth = await authenticatePage(req, { mutating: false });
    if (auth.error) return fail(res, ...auth.error);
    const { access } = auth;
    const answer = await transport.listRecords({ orgId: access.companyId, limit: OWN_PAGE });
    if (!answer.ok) return vendorFailure(res, "page_list", answer.reason);
    // Other people's rows: re-check before they are serialised, not merely before they were asked for.
    if (!stillValid(access)) return expiredNow(res);
    const records = scoped("page_list", answer.records, access.companyId).map((record) => ({
      ...recordView(record),
      // Whether it is yours, and nothing else about who wrote it.
      mine: ownedBy(record, access.email),
    }));
    return ok(res, { records, truncated: answer.truncated, expiresAt: new Date(access.expiresAtMs).toISOString() });
  }

  // ── privacy ───────────────────────────────────────────────────────────────

  async function orgExport(req, res) {
    if (!hasServiceKey(req)) return fail(res, 401, "UNAUTHENTICATED", "Missing or invalid service key.");
    const raw = req.headers["x-workspace-token"] ?? bearerToken(req);
    const verified = verifyIdentityToken(typeof raw === "string" ? raw : null, {
      secrets: config.embedKeys,
      audience: config.slug,
      now: nowSeconds(),
      requireScope: ORG_EXPORT_SCOPE,
    });
    if (!verified.ok) {
      return verified.reason === "scope"
        ? fail(res, 403, "SCOPE_INSUFFICIENT", "An export needs a token of scope org-export.")
        : fail(res, 401, "UNAUTHENTICATED", "This endpoint needs the service key and an export token.");
    }
    const body = await readJsonBody(req);
    if (body.error === "too_large") return fail(res, 413, "PAYLOAD_TOO_LARGE", "That request body is too large.");
    const request = body.error ? null : parseExportRequest(body.value);
    if (!request) return fail(res, 400, "VALIDATION_ERROR", "Send exactly requestId, orgId and cursor.");
    if (request.orgId !== verified.identity.companyId) {
      onEvent({ type: "export_cross_tenant_refused", requestId: request.requestId });
      return fail(res, 403, "FORBIDDEN", "That token is not for this organization.");
    }
    // A demo or synthetic organization never had rows written under it.
    if (!isRealTenant(request.orgId)) {
      return ok(res, exportPage({ service: config.slug, buckets: [], cursor: null, now: clock() }));
    }
    const answer = await transport.listRecords({ orgId: request.orgId, limit: MAX_LIST_RECORDS });
    if (!answer.ok) {
      // Honest: a store we could not read is "not complete", never an empty bucket.
      onEvent({ type: "vendor_refused", op: "export", reason: answer.reason });
      return ok(res, {
        service: config.slug,
        generatedAt: new Date(clock()).toISOString(),
        complete: false,
        note: "The organization's records store could not be read. Try the export again.",
        buckets: [],
        nextCursor: null,
      });
    }
    const rows = scoped("export", answer.records, request.orgId).map((record) => ({
      ...recordView(record),
      // Rows naming the organization's own members belong in its export.
      owner: text(record.fields[OWNER]),
    }));
    const page = exportPage({
      service: config.slug,
      buckets: [{ key: "records", label: "Records", rows }],
      cursor: request.cursor,
      now: clock(),
    });
    if (!page) return fail(res, 400, "VALIDATION_ERROR", "That cursor was not issued here.");
    onEvent({ type: "org_export", requestId: request.requestId, rows: rows.length });
    if (answer.truncated) {
      return ok(res, { ...page, complete: false, note: `Only the newest ${MAX_LIST_RECORDS} records are included.` });
    }
    return ok(res, page);
  }

  async function orgOffboard(req, res) {
    if (!hasServiceKey(req)) return fail(res, 401, "UNAUTHENTICATED", "Missing or invalid service key.");
    const raw = await readRawBody(req, MAX_NOTICE_BYTES);
    if (raw.error) return fail(res, 413, "PAYLOAD_TOO_LARGE", "That notice is too large.");
    const signature = verifyNoticeSignature({
      secrets: config.signingKeys ?? [],
      signatureHeader: req.headers["x-xr-signature"],
      timestampHeader: req.headers["x-xr-timestamp"],
      rawBody: raw.value,
      nowSeconds: nowSeconds(),
    });
    if (!signature.ok) {
      onEvent({ type: "offboard_signature_rejected", reason: signature.reason });
      return fail(res, 401, "UNAUTHENTICATED", "That notice is not signed by the workspace.");
    }
    let value;
    try {
      value = JSON.parse(raw.value);
    } catch {
      return fail(res, 400, "VALIDATION_ERROR", "Body must be JSON.");
    }
    const parsed = parseOffboardNotice(value);
    if (!parsed.ok) return fail(res, 400, "VALIDATION_ERROR", "Not an app.uninstalled or offboarding.cancelled notice.");
    const answer = offboarding.receive(parsed.notice);
    if (answer.code) return fail(res, answer.status, answer.code, answer.message);
    return ok(res, answer.body, answer.status);
  }

  // ── routing ───────────────────────────────────────────────────────────────

  async function route(req, res, url, path, method) {
    // public, never redirected
    if (method === "GET" && path === "/api/v1/health") return ok(res, { status: "ok" });
    if (method === "GET" && path === "/api/v1/ready") return ok(res, { status: "ready" });
    if (method === "GET" && path === "/api/v1/version") return ok(res, { version: RECORDS_VERSION });
    if (method === "GET" && path === "/api/v1/manifest") return ok(res, manifest);

    // the framed page and its assets
    if (method === "GET" && path === "/embed") {
      const html = embedHtml(config, themeFromSearch(url.search));
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": embedCsp(config),
        "content-length": Buffer.byteLength(html),
        ...SECURITY_HEADERS,
      });
      return res.end(html);
    }
    if (method === "GET" && STATIC.has(path)) {
      const [file, type] = STATIC.get(path);
      const body = await readFile(file);
      res.writeHead(200, { "content-type": type, "cache-control": "no-cache", "x-content-type-options": "nosniff" });
      return res.end(body);
    }

    // the resource surface: the caller's own records
    if (method === "GET" && (path === "/api/v1/resources" || path.startsWith("/api/v1/resources/"))) {
      const who = resolveIdentity(req, url);
      if (who.code) return fail(res, who.status, who.code, denial(who.code));
      const one = path.match(/^\/api\/v1\/resources\/([^/]+)$/);
      if (one) {
        let id;
        try {
          id = decodeURIComponent(one[1]);
        } catch {
          return fail(res, 404, "NOT_FOUND", "No such record.");
        }
        const answer = await ownRecord(who, id);
        if (answer.ok) return ok(res, recordView(answer.record));
        if (answer.reason === "not_found") return fail(res, 404, "NOT_FOUND", "No such record.");
        return vendorFailure(res, "resource", answer.reason);
      }
      if (path !== "/api/v1/resources") return fail(res, 404, "NOT_FOUND", "Not found.");
      const answer = await ownRecords(who, "resources");
      if (!answer.ok) return vendorFailure(res, "resources", answer.reason);
      return ok(res, { items: answer.records.map(recordView) });
    }

    if (method === "GET" && path === "/api/v1/search") {
      const who = resolveIdentity(req, url);
      if (who.code) return fail(res, who.status, who.code, denial(who.code));
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      if (q.length < 2 || q.length > 200) return fail(res, 400, "VALIDATION_ERROR", "q must be 2 to 200 characters.");
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 10, 1), 10);
      const answer = await ownRecords(who, "search");
      if (!answer.ok) return vendorFailure(res, "search", answer.reason);
      const words = q.split(/\s+/).filter(Boolean);
      const results = answer.records
        .filter((record) => {
          const title = recordView(record).title.toLowerCase();
          return words.every((word) => title.includes(word));
        })
        .slice(0, limit)
        .map((record) => searchResult(record, recordView(record).title.toLowerCase().startsWith(q) ? 0.9 : 0.6));
      return ok(res, { results });
    }

    const lookup = path.match(/^\/api\/v1\/search\/items\/([^/]+)$/);
    if (method === "GET" && lookup) {
      const who = resolveIdentity(req, url);
      if (who.code) return fail(res, who.status, who.code, denial(who.code));
      let id;
      try {
        id = decodeURIComponent(lookup[1]);
      } catch {
        return fail(res, 400, "VALIDATION_ERROR", "id must be 1 to 200 characters.");
      }
      if (id.length < 1 || id.length > 200) return fail(res, 400, "VALIDATION_ERROR", "id must be 1 to 200 characters.");
      const answer = await ownRecord(who, id);
      if (answer.ok) return ok(res, { result: searchResult(answer.record, 1) });
      if (answer.reason === "not_found") return fail(res, 404, "NOT_FOUND", "No such item.");
      return vendorFailure(res, "lookup", answer.reason);
    }

    if (method === "POST" && path === ORG_EXPORT_PATH) return orgExport(req, res);
    if (method === "POST" && path === ORG_OFFBOARD_PATH) return orgOffboard(req, res);

    // the framed page's own backend
    if (method === "GET" && path === "/app/records") return listOnPage(req, res);
    if (method === "POST" && path === "/app/records") return createOnPage(req, res);

    return fail(res, 404, "NOT_FOUND", "Not found.");
  }

  async function handle(req, res) {
    let url;
    try {
      url = new URL(req.url ?? "/", "http://records.invalid");
    } catch {
      return fail(res, 400, "BAD_REQUEST", "Unreadable request.");
    }
    // A trailing slash is the same path, answered here: never a redirect.
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = req.method ?? "GET";
    if (!ALLOWED_METHODS.has(method)) {
      return fail(res, 405, "METHOD_NOT_ALLOWED", "Method not allowed.", { allow: "GET, POST" });
    }
    try {
      return await route(req, res, url, path, method);
    } catch {
      // No path: a path can carry an id or anything a caller typed.
      onEvent({ type: "unhandled", method });
      if (!res.headersSent) return fail(res, 500, "INTERNAL_ERROR", "Something went wrong.");
      return res.end();
    }
  }
  // The offboarding queue: the entry point runs `runDue()` every minute; tests drive it by hand.
  handle.offboarding = offboarding;
  return handle;
}
