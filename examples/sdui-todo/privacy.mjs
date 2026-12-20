/**
 * Organization export and app offboarding — the two privacy duties every app
 * in the XRAY registry carries, ON by default in this template.
 *
 *   POST /api/v1/org/export    MICROSERVICE-API-SPEC §6.5.1 (US-SYS-85)
 *     The workspace asks for everything you hold for one organization, so a
 *     platform admin can hand that organization its data back.
 *
 *   POST /api/v1/org/offboard  MICROSERVICE-API-SPEC §6.5.2 (US-SYS-86)
 *     An organization uninstalled your app. XRAY App Addendum §4: you delete
 *     or return its data within 30 days, then say which you did. If the
 *     organization installs you again first, you get `offboarding.cancelled`
 *     on the same route and you must NOT delete.
 *
 * This file has no dependencies and no I/O of its own (the ack call takes an
 * injected `fetch`), so it can be copied into any Node service as it is. The
 * two examples in this repository carry byte-identical copies;
 * `privacy.test.mjs` fails if they drift.
 *
 * What it does NOT do for you: durability. The offboarding queue below is a
 * Map, like every store in these examples. A real service MUST persist it —
 * a restart that forgets a queued deletion is a missed legal deadline, and a
 * restart that forgets a cancellation deletes a live customer's data.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const ORG_EXPORT_PATH = "/api/v1/org/export";
export const ORG_OFFBOARD_PATH = "/api/v1/org/offboard";
/** The only scope an org-export token carries. It is good for nothing else. */
export const ORG_EXPORT_SCOPE = "org-export";

export const APP_UNINSTALLED = "app.uninstalled";
export const OFFBOARDING_CANCELLED = "offboarding.cancelled";

/** The workspace refuses a signature older or newer than this (AUTH-3). */
export const SIGNATURE_MAX_SKEW_SECONDS = 300;
/** A notice is a few hundred bytes. Anything near this is not one. */
export const MAX_NOTICE_BYTES = 16 * 1024;
/** §6.5.1: at most 5 MB of JSON per export page. Rows per page keep us far under it. */
export const EXPORT_PAGE_ROWS = 500;

/**
 * How long a queued deletion waits before it runs. The workspace gives you 30
 * days from delivery; waiting a week first means an organization that
 * uninstalled by mistake and reinstalls loses nothing, and still leaves three
 * weeks of margin. Never later than `DELETE_MARGIN_MS` before the deadline.
 */
export const DEFAULT_DELETE_GRACE_MS = 7 * 24 * 60 * 60_000;
export const MAX_DELETE_GRACE_MS = 21 * 24 * 60 * 60_000;
const DELETE_MARGIN_MS = 2 * 24 * 60 * 60_000;

/** The ack is retried on a slow schedule: 1 min, 10 min, 1 h, then every 6 h. */
const ACK_RETRY_MS = [60_000, 10 * 60_000, 60 * 60_000, 6 * 60 * 60_000];
const ACK_TIMEOUT_MS = 10_000;

// ── the signature (AUTH-3, the same scheme as brokered facts) ───────────────

/**
 * `X-XR-Signature: v1=<hex HMAC-SHA256(signingKey, "<X-XR-Timestamp>.<raw body>")>`
 *
 * Verified over the RAW bytes as received, never a re-serialised object, and
 * against the RAW timestamp header (the workspace signs the header string).
 * `secrets` is your registry signing key, then the staged next key during a
 * rotation. Returns a reason on failure for your logs; never log the header.
 */
export function verifyNoticeSignature({ secrets, signatureHeader, timestampHeader, rawBody, nowSeconds }) {
  if (typeof signatureHeader !== "string" || typeof timestampHeader !== "string") {
    return { ok: false, reason: "missing" };
  }
  if (!signatureHeader.startsWith("v1=")) return { ok: false, reason: "scheme" };
  const ts = Number(timestampHeader);
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > SIGNATURE_MAX_SKEW_SECONDS) {
    return { ok: false, reason: "skew" };
  }
  const hex = signatureHeader.slice(3);
  if (!/^[0-9a-f]{64}$/i.test(hex)) return { ok: false, reason: "mismatch" };
  const provided = Buffer.from(hex, "hex");
  for (const secret of secrets) {
    if (!secret) continue;
    const expected = createHmac("sha256", secret).update(`${timestampHeader}.${rawBody}`).digest();
    if (expected.length === provided.length && timingSafeEqual(expected, provided)) {
      return { ok: true };
    }
  }
  return { ok: false, reason: "mismatch" };
}

// ── the two notices ─────────────────────────────────────────────────────────

const isId = (value) => typeof value === "string" && value.length > 0 && value.length <= 64;
const isTime = (value) =>
  typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value));

function hasExactly(value, keys) {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/**
 * Both notice types, strictly. An unknown `type` is a `400`, and the spec
 * makes a `400` final — so accept BOTH types, always, or a reinstall can never
 * call off your deletion.
 */
export function parseOffboardNotice(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, reason: "not_object" };
  }
  if (value.type === APP_UNINSTALLED) {
    const keys = ["type", "offboardingId", "service", "orgId", "uninstalledAt", "deadline", "ackPath"];
    if (
      !hasExactly(value, keys) ||
      !isId(value.offboardingId) ||
      !isId(value.service) ||
      !isId(value.orgId) ||
      !isTime(value.uninstalledAt) ||
      !isTime(value.deadline) ||
      typeof value.ackPath !== "string" ||
      !value.ackPath.startsWith("/api/v1/registry/")
    ) {
      return { ok: false, reason: "shape" };
    }
    return { ok: true, notice: value };
  }
  if (value.type === OFFBOARDING_CANCELLED) {
    const keys = ["type", "offboardingId", "service", "orgId", "cancelledAt"];
    if (
      !hasExactly(value, keys) ||
      !isId(value.offboardingId) ||
      !isId(value.service) ||
      !isId(value.orgId) ||
      !isTime(value.cancelledAt)
    ) {
      return { ok: false, reason: "shape" };
    }
    return { ok: true, notice: value };
  }
  return { ok: false, reason: "type" };
}

/** Where to acknowledge. Built from your own slug, not taken from the body. */
export function ackPath(slug, offboardingId) {
  return `/api/v1/registry/${encodeURIComponent(slug)}/offboardings/${encodeURIComponent(offboardingId)}/ack`;
}

// ── the offboarding queue ───────────────────────────────────────────────────

/**
 * @param {object} options
 * @param {string} options.slug               your registered slug
 * @param {string|null} options.workspaceOrigin  where the ack goes; null = cannot ack yet
 * @param {string|null} options.apiKey        your X-Workspace-Api-Key
 * @param {(orgId: string) => {deleted: number, note?: string}} options.deleteOrg
 *        delete EVERYTHING held for the organization: rows, files, caches,
 *        idempotency records, audit copies you are not required to keep
 * @param {() => number} [options.now]        clock (ms)
 * @param {typeof fetch} [options.fetchImpl]
 * @param {number} [options.graceMs]          wait before deleting (default 7 days)
 * @param {(level: string, event: string, fields?: object) => void} [options.log]
 * @param {Array<object>} [options.initialState]  what `exportState()` returned, to carry the
 *   queue across a restart. Checked whole: a malformed entry throws, so a service never
 *   starts with a queue it cannot trust.
 */
export function createOffboarding(options) {
  const now = options.now ?? (() => Date.now());
  const fetchImpl = options.fetchImpl ?? fetch;
  const log = options.log ?? (() => {});
  const graceMs = Math.min(Math.max(options.graceMs ?? DEFAULT_DELETE_GRACE_MS, 0), MAX_DELETE_GRACE_MS);
  /** offboardingId → record. A real service persists this (exportState / initialState). */
  const records = new Map();
  for (const entry of options.initialState ?? []) {
    const restored = restoreOffboardingEntry(entry);
    if (!restored) throw new Error("offboarding: initialState holds an entry that is not an offboarding record");
    if (records.has(restored.offboardingId)) throw new Error("offboarding: initialState repeats an offboardingId");
    const { offboardingId, ...record } = restored;
    records.set(offboardingId, record);
  }

  /**
   * Record a verified notice. Always quick: the workspace waits 10 s at most,
   * and deleting can happen later, inside the deadline. Returns the HTTP
   * answer for the route to send.
   */
  function receive(notice) {
    if (notice.service !== options.slug) {
      // Signed with our key but addressed to someone else: never act on it.
      log("warn", "offboard_wrong_service", { offboardingId: notice.offboardingId });
      return { status: 400, code: "WRONG_SERVICE", message: "This notice is for another service." };
    }
    const existing = records.get(notice.offboardingId);

    if (notice.type === OFFBOARDING_CANCELLED) {
      if (!existing) {
        // Out of order (a retry of the uninstall may still be on its way):
        // remember the cancellation so that retry becomes a no-op.
        records.set(notice.offboardingId, { orgId: notice.orgId, state: "cancelled", cancelledAt: notice.cancelledAt });
        log("info", "offboard_cancelled_before_notice", { offboardingId: notice.offboardingId });
        return { status: 200, body: { received: true } };
      }
      if (existing.state === "queued") {
        existing.state = "cancelled";
        existing.cancelledAt = notice.cancelledAt;
        log("info", "offboard_cancelled", { offboardingId: notice.offboardingId });
      } else if (existing.state !== "cancelled") {
        // Already deleted. Nothing to undo: the deletion was owed when it ran.
        log("warn", "offboard_cancelled_after_delete", { offboardingId: notice.offboardingId, state: existing.state });
      }
      return { status: 200, body: { received: true } };
    }

    // app.uninstalled
    if (existing) {
      // A retry of a notice we already hold, or one already cancelled: no-op.
      return { status: 200, body: { received: true, replay: true } };
    }
    const receivedAt = now();
    const deadlineMs = Date.parse(notice.deadline);
    const dueAt = Math.max(receivedAt, Math.min(receivedAt + graceMs, deadlineMs - DELETE_MARGIN_MS));
    records.set(notice.offboardingId, {
      orgId: notice.orgId,
      state: "queued",
      receivedAt,
      deadlineMs,
      dueAt,
      ackAttempts: 0,
      nextAckAt: 0,
    });
    log("info", "offboard_queued", { offboardingId: notice.offboardingId, dueAt: new Date(dueAt).toISOString() });
    return { status: 200, body: { received: true } };
  }

  async function sendAck(offboardingId, record) {
    if (!options.workspaceOrigin || !options.apiKey) return { retry: true, why: "not_configured" };
    const body = JSON.stringify(record.note ? { outcome: "deleted", note: record.note.slice(0, 500) } : { outcome: "deleted" });
    let res;
    try {
      res = await fetchImpl(new URL(ackPath(options.slug, offboardingId), options.workspaceOrigin), {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Workspace-Api-Key": options.apiKey },
        body,
        // Never follow a redirect: it would carry your API key somewhere else.
        redirect: "manual",
        signal: AbortSignal.timeout(ACK_TIMEOUT_MS),
      });
    } catch {
      return { retry: true, why: "network" };
    }
    if (res.status === 200) return { state: "acknowledged" };
    let code = null;
    try {
      code = (await res.json())?.error?.code ?? null;
    } catch {
      // A body we cannot read is the same as no body.
    }
    if (res.status === 409 && code === "ALREADY_ACKNOWLEDGED") return { state: "acknowledged" };
    if (res.status === 409 && code === "OFFBOARDING_CANCELLED") return { state: "cancelled_after_delete" };
    if ([400, 403, 404].includes(res.status)) return { state: "ack_rejected", why: String(res.status) };
    return { retry: true, why: String(res.status) };
  }

  /**
   * Run what is due: queued deletions whose grace has passed, then acks that
   * have not landed yet. Call it on a timer (the examples use one a minute).
   * Safe to call concurrently with `receive`; not meant to overlap itself.
   */
  async function runDue() {
    const at = now();
    for (const [offboardingId, record] of records) {
      if (record.state === "queued" && record.dueAt <= at) {
        const result = options.deleteOrg(record.orgId);
        record.state = "deleted";
        record.deletedAt = at;
        record.note = result?.note;
        log("info", "offboard_deleted", { offboardingId, rows: result?.deleted ?? 0 });
      }
      if (record.state === "deleted" && record.nextAckAt <= at) {
        const outcome = await sendAck(offboardingId, record);
        if (outcome.retry) {
          const delay = ACK_RETRY_MS[Math.min(record.ackAttempts, ACK_RETRY_MS.length - 1)];
          record.ackAttempts += 1;
          record.nextAckAt = at + delay;
          log("warn", "offboard_ack_retry", { offboardingId, why: outcome.why, attempts: record.ackAttempts });
        } else {
          record.state = outcome.state;
          log(outcome.state === "ack_rejected" ? "error" : "info", "offboard_ack", { offboardingId, state: outcome.state });
        }
      }
    }
  }

  return {
    receive,
    runDue,
    /** For tests and an ops page: a copy, never the live records. */
    snapshot: () => new Map([...records].map(([id, record]) => [id, { ...record }])),
    /** The whole queue as plain JSON, for a database; `initialState` takes it back. */
    exportState: () => [...records].map(([offboardingId, record]) => ({ offboardingId, ...record })),
  };
}

const OFFBOARDING_STATES = new Set(["queued", "deleted", "acknowledged", "cancelled", "cancelled_after_delete", "ack_rejected"]);
const OFFBOARDING_NUMBERS = ["receivedAt", "deadlineMs", "dueAt", "ackAttempts", "nextAckAt", "deletedAt"];

/** One exported queue entry, checked field by field; null if anything is off. */
function restoreOffboardingEntry(entry) {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
  const allowed = new Set(["offboardingId", "orgId", "state", "note", "cancelledAt", ...OFFBOARDING_NUMBERS]);
  if (Object.keys(entry).some((key) => !allowed.has(key))) return null;
  if (typeof entry.offboardingId !== "string" || entry.offboardingId.length < 1 || entry.offboardingId.length > 128) return null;
  if (!isId(entry.orgId) || !OFFBOARDING_STATES.has(entry.state)) return null;
  for (const key of OFFBOARDING_NUMBERS) {
    if (entry[key] !== undefined && !Number.isFinite(entry[key])) return null;
  }
  if (entry.note !== undefined && (typeof entry.note !== "string" || entry.note.length > 2_000)) return null;
  if (entry.cancelledAt !== undefined && typeof entry.cancelledAt !== "string") return null;
  if (entry.state === "queued" && !(Number.isFinite(entry.dueAt) && Number.isFinite(entry.deadlineMs))) return null;
  return { ...entry };
}

// ── org export ──────────────────────────────────────────────────────────────

/** The request body, strictly: `{ requestId, orgId, cursor }` and nothing else. */
export function parseExportRequest(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  if (!hasExactly(value, ["requestId", "orgId", "cursor"])) return null;
  if (typeof value.requestId !== "string" || value.requestId.length < 1 || value.requestId.length > 128) return null;
  if (!isId(value.orgId)) return null;
  if (value.cursor !== null && (typeof value.cursor !== "string" || value.cursor.length > 64)) return null;
  return value;
}

/**
 * One page of an export, in the §6.5.1 shape. `buckets` is a list of
 * `{ key, label, rows }`, each already scoped to the ONE organization and
 * already stripped of secrets. Pages walk the buckets in order, at most
 * `EXPORT_PAGE_ROWS` rows per page; the cursor is opaque to the workspace and
 * MUST advance. Returns null for a cursor this function did not issue.
 */
export function exportPage({ service, buckets, cursor, now = Date.now(), pageRows = EXPORT_PAGE_ROWS }) {
  let start = 0;
  if (cursor !== null) {
    if (!/^p[0-9]{1,9}$/.test(cursor)) return null;
    start = Number(cursor.slice(1));
  }
  const total = buckets.reduce((sum, bucket) => sum + bucket.rows.length, 0);
  if (start > total) return null;

  const out = [];
  let skip = start;
  let room = pageRows;
  for (const bucket of buckets) {
    if (skip >= bucket.rows.length) {
      skip -= bucket.rows.length;
      continue;
    }
    const rows = bucket.rows.slice(skip, skip + room);
    skip = 0;
    room -= rows.length;
    out.push({ key: bucket.key, label: bucket.label, count: bucket.rows.length, rows });
    if (room === 0) break;
  }
  const next = start + (pageRows - room);
  return {
    service,
    generatedAt: new Date(now).toISOString(),
    complete: true,
    buckets: out,
    nextCursor: next < total ? `p${next}` : null,
  };
}
