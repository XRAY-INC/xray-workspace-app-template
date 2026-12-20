/**
 * The server half of a direct path app: every route the XRAY Workspace and the
 * app's own page call, as one web standard handler, `(Request) => Response`.
 *
 * One file, two runtimes. The Lovable recipe runs it in a Supabase edge
 * function (Deno); the Replit recipe runs it in Node through a small adapter.
 * The Replit copy is byte for byte this file, and a test fails if they drift.
 *
 * It adds no identity rule of its own. Every rule lives in the kit
 * (`./workspace-kit/`), which is the reference's own code, unchanged:
 *
 *   identity-token.mjs   verifies the Workspace token (HS256 only, constant
 *                        time, issuer, audience, at most 300 s, no grace)
 *   workspace-gate.mjs   the page's API: `Authorization: Bearer <token>`, and
 *                        the authorize callback before anything sensitive
 *
 * Two doors, two credentials:
 *
 *   /api/v1/*   The Workspace (its proxy, and the certification harness).
 *               Needs the service key in `X-Workspace-Api-Key` AND a signed
 *               token in `X-Workspace-Token`. Read offline: certification
 *               runs before the app is live, and the callback refuses an app
 *               that is not live.
 *   /api/app/*  The app's own page inside the Workspace frame. Needs the
 *               token the page got by postMessage, as `Authorization: Bearer`.
 *               Reads are verified offline; every write asks the Workspace
 *               first (`POST /api/v1/registry/{slug}/authorize`), fails closed,
 *               and never caches an allow.
 *
 * Every record is scoped by BOTH `companyId` and `email` from the token. A
 * person can belong to several organizations, and an email alone is not a
 * tenant. Someone else's record is a 404, the same as one that never existed.
 *
 * Nothing here logs a token, an email or a key. Events carry a type and a
 * reason only.
 *
 * Imports: `zod`, `node:*` and the kit. Nothing else.
 */
import { Buffer } from "node:buffer";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";

import { z } from "zod";

import { isRealTenant, normalizeEmail, verifyIdentityToken } from "./workspace-kit/identity-token.mjs";
import { createWorkspaceGate } from "./workspace-kit/workspace-gate.mjs";

/** The scopes that may read records. `merge` and `org-export` open nothing here. */
const READ_SCOPES = Object.freeze(["read", "write", "embed"]);
/** A record id, a search item id, or a query is never longer than this. */
const MAX_ID_LENGTH = 200;
const MAX_QUERY_LENGTH = 200;
/** The page's write bodies are tiny. Anything bigger is refused unread. */
const MAX_BODY_BYTES = 8 * 1024;
/** At most this many records come back in one list. */
const MAX_LIST = 100;

const SLUG = /^[a-z0-9]{3,32}$/;

/** The environment variables this module reads. Names only; values never leave the server. */
export const WORKSPACE_ENV = Object.freeze({
  slug: "WORKSPACE_SLUG",
  origin: "WORKSPACE_ORIGIN",
  apiKey: "WORKSPACE_API_KEY",
  embedKey: "WORKSPACE_EMBED_KEY",
  embedKeyNext: "WORKSPACE_EMBED_KEY_NEXT",
  version: "APP_VERSION",
});

const secret = z.string().min(24).max(512);

const configSchema = z.object({
  slug: z.string().regex(SLUG),
  workspaceOrigin: z
    .string()
    .refine((value) => {
      try {
        const url = new URL(value);
        return url.protocol === "https:" && url.origin === value;
      } catch {
        return false;
      }
    }, "must be exactly an https origin, like https://workspace.xray.tech"),
  workspaceApiKey: secret,
  embedKeys: z.array(secret).min(1).max(2),
  version: z.string().trim().min(1).max(40),
  displayName: z.string().trim().min(1).max(60),
  tagline: z.string().trim().min(1).max(60),
  description: z.string().trim().min(1).max(300),
  embedPath: z.string().max(200).regex(/^\/[^\s\\]*$/),
});

/**
 * Read the app's settings from its environment, once, at start up. Throws when
 * anything is missing or wrong, naming the variable but never its value, so a
 * misconfigured app refuses to start instead of letting requests through.
 *
 * Key rotation: `WORKSPACE_EMBED_KEY_NEXT` holds the next embed key while the
 * Workspace rotates, and tokens signed with either key verify. Once the
 * Workspace signs with the new key, move it into `WORKSPACE_EMBED_KEY` and
 * clear `WORKSPACE_EMBED_KEY_NEXT`.
 *
 * @param {(name: string) => string | undefined} getEnv  `(n) => Deno.env.get(n)` or `(n) => process.env[n]`
 * @param {{displayName: string, tagline: string, description: string, embedPath?: string}} listing
 */
export function readWorkspaceConfig(getEnv, listing) {
  const read = (name) => {
    const value = getEnv(name);
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
  };
  const embedKey = read(WORKSPACE_ENV.embedKey);
  const embedKeyNext = read(WORKSPACE_ENV.embedKeyNext);
  const candidate = {
    slug: read(WORKSPACE_ENV.slug),
    workspaceOrigin: read(WORKSPACE_ENV.origin),
    workspaceApiKey: read(WORKSPACE_ENV.apiKey),
    embedKeys: [embedKey, embedKeyNext].filter((key) => key !== undefined),
    version: read(WORKSPACE_ENV.version) ?? "1.0.0",
    displayName: listing?.displayName,
    tagline: listing?.tagline,
    description: listing?.description,
    embedPath: listing?.embedPath ?? "/",
  };
  const issues = [];
  if (embedKey === undefined) issues.push(`${WORKSPACE_ENV.embedKey}: required`);
  const parsed = configSchema.safeParse(candidate);
  if (!parsed.success) {
    const names = {
      slug: WORKSPACE_ENV.slug,
      workspaceOrigin: WORKSPACE_ENV.origin,
      workspaceApiKey: WORKSPACE_ENV.apiKey,
      embedKeys: `${WORKSPACE_ENV.embedKey} / ${WORKSPACE_ENV.embedKeyNext}`,
      version: WORKSPACE_ENV.version,
    };
    for (const issue of parsed.error.issues) {
      const field = String(issue.path[0] ?? "config");
      issues.push(`${names[field] ?? field}: ${field in names ? "missing or invalid" : issue.message}`);
    }
  }
  if (embedKey !== undefined && embedKey === embedKeyNext) {
    issues.push(`${WORKSPACE_ENV.embedKeyNext}: must differ from ${WORKSPACE_ENV.embedKey}`);
  }
  if (candidate.workspaceApiKey !== undefined && candidate.embedKeys.includes(candidate.workspaceApiKey)) {
    issues.push(`${WORKSPACE_ENV.apiKey}: must differ from the embed keys`);
  }
  if (issues.length > 0) throw new Error(`Workspace settings: ${[...new Set(issues)].join("; ")}`);
  return Object.freeze({ ...parsed.data, embedKeys: Object.freeze([...parsed.data.embedKeys]) });
}

/**
 * The manifest the Workspace validates at registration
 * (`contract/manifest.schema.json`). Search is declared, so search and search
 * lookup are served below. Merge and the two privacy routes are NOT served by
 * this recipe; see the guide's "Before you list it" section.
 */
export function buildManifest(config) {
  return {
    service: config.slug,
    displayName: config.displayName,
    contractVersion: "v1",
    tagline: config.tagline,
    description: config.description,
    requiredTier: "free",
    capabilities: {
      pages: false,
      events: false,
      embed: { path: config.embedPath },
      search: true,
      searchLookup: true,
      merge: false,
      orgExport: false,
      orgOffboard: false,
    },
    requestedGrants: {
      // `companyId` because every record is scoped by organization; `access`
      // because writes ask the authorize callback, which needs both.
      identity: { companyId: true, tier: false, tools: false, access: true },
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

// ── responses ───────────────────────────────────────────────────────────────

const JSON_HEADERS = Object.freeze({
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
});

const ok = (data, status = 200) => new Response(JSON.stringify({ data }), { status, headers: JSON_HEADERS });

/** Every failure is a fixed code and a sentence written here: never exception text. */
const fail = (status, code, message, extra = {}) =>
  new Response(JSON.stringify({ error: { code, message } }), { status, headers: { ...JSON_HEADERS, ...extra } });

const MESSAGES = Object.freeze({
  UNAUTHENTICATED: "This endpoint needs the service key and a signed identity token.",
  TOKEN_EXPIRED: "That workspace token has expired.",
  SCOPE_INSUFFICIENT: "That token does not allow this.",
  TENANT_NOT_ELIGIBLE: "This app does not serve demo or placeholder organizations.",
  IDENTITY_MISMATCH: "The requested identity does not match the signed token.",
  NOT_AUTHORIZED: "Your workspace access to this app has changed.",
  AUTHORIZATION_UNAVAILABLE: "Could not confirm your access. Try again.",
});

function constantTimeEquals(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

/** `ord_` + 24 hex characters, the same for one member in one organization, always. */
export function starterRecordId(companyId, email) {
  return `ord_${createHash("sha256").update(`${companyId}\n${email}`).digest("hex").slice(0, 24)}`;
}

const newRecordId = () => `ord_${randomUUID().replace(/-/g, "").slice(0, 24)}`;

export const RECORD_STATUSES = Object.freeze(["open", "shipped", "delivered", "cancelled"]);

const createBody = z
  .object({
    title: z.string().trim().min(1).max(120),
    status: z.enum(RECORD_STATUSES).default("open"),
  })
  .strict();

/** What a member sees of a record. Never the email, the organization or anyone else's data. */
const recordView = (record) => ({
  id: record.id,
  type: "order",
  title: record.title,
  status: record.status,
  createdAt: record.createdAt,
  updatedAt: record.updatedAt,
});

/**
 * @param {{
 *   config: ReturnType<typeof readWorkspaceConfig>,
 *   store: {
 *     ready(): Promise<boolean>,
 *     list(owner: {companyId: string, email: string}): Promise<object[]>,
 *     get(owner: {companyId: string, email: string}, id: string): Promise<object | null>,
 *     ensureStarter(owner: {companyId: string, email: string}, record: {id: string, title: string, status: string}): Promise<void>,
 *     create(owner: {companyId: string, email: string}, record: {id: string, title: string, status: string}): Promise<object>,
 *   },
 *   starterTitle?: string,
 *   clock?: () => number,          // milliseconds
 *   fetchImpl?: typeof fetch,      // the authorize callback's fetch
 *   onEvent?: (event: {type: string, reason?: string}) => void,
 * }} options
 * @returns {(request: Request) => Promise<Response>}
 */
export function createWorkspaceHandler(options) {
  const { config, store, starterTitle = "Sample order: welcome to Order tracker", clock = Date.now, fetchImpl, onEvent = () => {} } = options;
  const parsed = configSchema.safeParse(config);
  if (!parsed.success) throw new Error("workspace routes: config must come from readWorkspaceConfig");
  for (const method of ["ready", "list", "get", "ensureStarter", "create"]) {
    if (typeof store?.[method] !== "function") throw new Error(`workspace routes: store.${method} is required`);
  }
  const manifest = buildManifest(config);
  const gate = createWorkspaceGate({
    slug: config.slug,
    embedKeys: [...config.embedKeys],
    workspaceOrigin: config.workspaceOrigin,
    workspaceApiKey: config.workspaceApiKey,
    fetchImpl,
    clock,
  });
  const nowSeconds = () => Math.floor(clock() / 1000);
  const emit = (type, reason) => {
    try {
      onEvent(reason ? { type, reason } : { type });
    } catch {
      // A broken logger never changes an answer.
    }
  };

  /** The member's own records, with their starter record created on first use. */
  async function ownRecords(owner) {
    await store.ensureStarter(owner, { id: starterRecordId(owner.companyId, owner.email), title: starterTitle, status: "open" });
    return store.list(owner);
  }

  /**
   * The Workspace's door: the service key AND a signed token, both mandatory.
   * A `?email=` or `?companyId=` hint may only agree with the token; one that
   * disagrees is refused, never resolved.
   */
  function workspaceCaller(request, url) {
    const key = request.headers.get("x-workspace-api-key");
    if (typeof key !== "string" || !constantTimeEquals(key, config.workspaceApiKey)) return { status: 401, code: "UNAUTHENTICATED" };
    const token = request.headers.get("x-workspace-token");
    if (typeof token !== "string" || token.length === 0) return { status: 401, code: "UNAUTHENTICATED" };
    const verified = verifyIdentityToken(token, { secrets: [...config.embedKeys], audience: config.slug, now: nowSeconds() });
    if (!verified.ok) {
      emit("workspace_token_refused", verified.reason);
      return { status: 401, code: verified.reason === "expired" ? "TOKEN_EXPIRED" : "UNAUTHENTICATED" };
    }
    const { identity } = verified;
    if (!identity.scope.some((scope) => READ_SCOPES.includes(scope))) return { status: 403, code: "SCOPE_INSUFFICIENT" };
    if (!isRealTenant(identity.companyId)) return { status: 403, code: "TENANT_NOT_ELIGIBLE" };
    const emailHint = url.searchParams.get("email");
    const companyHint = url.searchParams.get("companyId");
    if ((emailHint !== null && normalizeEmail(emailHint) !== identity.email) || (companyHint !== null && companyHint.trim() !== identity.companyId)) {
      emit("identity_hint_refused");
      return { status: 403, code: "IDENTITY_MISMATCH" };
    }
    return { owner: Object.freeze({ companyId: identity.companyId, email: identity.email }) };
  }

  /** The page's door: the kit's gate, unchanged. `write` asks the Workspace first. */
  async function pageCaller(request, { write }) {
    const authorization = request.headers.get("authorization");
    const checked = await gate({ headers: { authorization: authorization ?? undefined } }, { write });
    if (checked.status) {
      emit(write ? "page_write_refused" : "page_read_refused", checked.code);
      return checked;
    }
    return { owner: Object.freeze({ companyId: checked.access.companyId, email: checked.access.email }) };
  }

  const refuse = (denial) => fail(denial.status, denial.code, MESSAGES[denial.code] ?? MESSAGES.UNAUTHENTICATED);

  const searchResult = (record, score) => ({
    id: record.id,
    type: "order",
    title: record.title,
    snippet: `Order · ${record.status}`,
    // Inside the app's own frame, at the record: `/svc/<slug>?at=<path>`.
    deepLink: `/svc/${config.slug}?at=${encodeURIComponent(`/orders/${record.id}`)}`,
    score,
  });

  function score(record, query) {
    const title = record.title.toLowerCase();
    if (title.startsWith(query)) return 1;
    if (title.split(/\s+/).some((word) => word.startsWith(query))) return 0.8;
    if (title.includes(query)) return 0.6;
    if (record.status.toLowerCase().includes(query)) return 0.3;
    return 0;
  }

  async function readBody(request) {
    const type = request.headers.get("content-type") ?? "";
    if (!/^application\/json(\s*;|$)/i.test(type)) return { error: fail(415, "UNSUPPORTED_MEDIA_TYPE", "Send JSON.") };
    const declared = Number(request.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return { error: fail(413, "PAYLOAD_TOO_LARGE", "That request is too large.") };
    const text = await request.text();
    if (Buffer.byteLength(text) > MAX_BODY_BYTES) return { error: fail(413, "PAYLOAD_TOO_LARGE", "That request is too large.") };
    try {
      return { json: JSON.parse(text) };
    } catch {
      return { error: fail(400, "VALIDATION_ERROR", "That request is not valid JSON.") };
    }
  }

  /** `/api/v1/...` and `/api/app/...`, wherever the platform mounts the function. */
  function routeOf(pathname) {
    const at = pathname.indexOf("/api/");
    if (at < 0) return null;
    const segments = pathname.slice(at + 1).split("/");
    try {
      return segments.map((segment) => decodeURIComponent(segment));
    } catch {
      return null;
    }
  }

  async function route(request) {
    const url = new URL(request.url);
    const segments = routeOf(url.pathname);
    if (!segments) return fail(404, "NOT_FOUND", "Not found.");
    const [api, area, ...rest] = segments;
    const path = rest.join("/");
    if (api !== "api") return fail(404, "NOT_FOUND", "Not found.");

    if (area === "v1") {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "Use GET.", { allow: "GET" });
      if (path === "health") return ok({ status: "ok" });
      if (path === "version") return ok({ version: config.version });
      if (path === "manifest") return ok(manifest);
      if (path === "ready") {
        let ready = false;
        try {
          ready = (await store.ready()) === true;
        } catch {
          ready = false;
        }
        return ready ? ok({ status: "ready" }) : fail(503, "NOT_READY", "The app's database is not reachable.");
      }

      const isResources = rest[0] === "resources" && rest.length <= 2;
      const isSearch = rest[0] === "search" && rest.length === 1;
      const isLookup = rest[0] === "search" && rest[1] === "items" && rest.length === 3;
      if (!isResources && !isSearch && !isLookup) return fail(404, "NOT_FOUND", "Not found.");

      const caller = workspaceCaller(request, url);
      if (!caller.owner) return refuse(caller);
      const { owner } = caller;

      if (isResources && rest.length === 1) {
        const records = await ownRecords(owner);
        return ok({ items: records.slice(0, MAX_LIST).map(recordView) });
      }
      if (isResources) {
        const id = rest[1];
        if (id.length === 0 || id.length > MAX_ID_LENGTH) return fail(404, "NOT_FOUND", "Not found.");
        const record = await store.get(owner, id);
        return record ? ok({ item: recordView(record) }) : fail(404, "NOT_FOUND", "Not found.");
      }
      if (isSearch) {
        const query = (url.searchParams.get("q") ?? "").trim().toLowerCase();
        if (query.length < 2 || query.length > MAX_QUERY_LENGTH) {
          return fail(400, "VALIDATION_ERROR", "q must be 2 to 200 characters.");
        }
        const rawLimit = url.searchParams.get("limit");
        const limit = rawLimit === null ? 10 : Number(rawLimit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 10) return fail(400, "VALIDATION_ERROR", "limit must be 1 to 10.");
        // Search reads only what the member already has; it never creates a record.
        const results = (await store.list(owner))
          .map((record) => ({ record, score: score(record, query) }))
          .filter((hit) => hit.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, limit)
          .map((hit) => searchResult(hit.record, hit.score));
        return ok({ results });
      }
      const id = rest[2];
      if (id.length === 0 || id.length > MAX_ID_LENGTH) return fail(400, "VALIDATION_ERROR", "id must be 1 to 200 characters.");
      const record = await store.get(owner, id);
      // Not found and not yours are one answer, so a lookup never probes existence.
      return record ? ok({ result: searchResult(record, 1) }) : fail(404, "NOT_FOUND", "Not found.");
    }

    if (area === "app") {
      if (path === "me" && request.method === "GET") {
        const caller = await pageCaller(request, { write: false });
        return caller.owner ? ok({ email: caller.owner.email }) : refuse(caller);
      }
      if (path === "orders" && request.method === "GET") {
        const caller = await pageCaller(request, { write: false });
        if (!caller.owner) return refuse(caller);
        return ok({ items: (await ownRecords(caller.owner)).slice(0, MAX_LIST).map(recordView) });
      }
      if (path === "orders" && request.method === "POST") {
        // Validate the body BEFORE asking the Workspace, so a malformed request
        // costs no callback. The identity still comes from the token only.
        const body = await readBody(request);
        if (body.error) return body.error;
        const input = createBody.safeParse(body.json);
        if (!input.success) return fail(400, "VALIDATION_ERROR", "Send a title (1 to 120 characters) and an optional status.");
        const caller = await pageCaller(request, { write: true });
        if (!caller.owner) return refuse(caller);
        const created = await store.create(caller.owner, { id: newRecordId(), title: input.data.title, status: input.data.status });
        emit("record_created");
        return ok({ item: recordView(created) }, 201);
      }
      if (path === "me" || path === "orders") return fail(405, "METHOD_NOT_ALLOWED", "That method is not allowed here.");
    }

    return fail(404, "NOT_FOUND", "Not found.");
  }

  return async function handle(request) {
    try {
      return await route(request);
    } catch {
      // A store failure or anything unexpected: no detail leaves the server.
      emit("handler_error");
      return fail(503, "UNAVAILABLE", "The app could not answer just now. Try again.");
    }
  };
}
