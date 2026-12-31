/**
 * App access records: the adapter's one honest kind of data.
 *
 * The adapter holds none of the builder app's records (those live in the
 * builder), so what it can truthfully list is WHO has access to the app it
 * fronts: one record per member per organization, created the first time that
 * member is verified (a launch, or their first authenticated read). That is
 * what `/api/v1/resources`, search, export, merge and offboarding all serve.
 *
 * PERSIST THIS. Like every store in this repository it is a `Map` that dies
 * with the process. A real adapter keeps these rows (and the offboarding queue
 * in privacy.mjs) in a database: they are the audit trail of who was signed
 * into a client's builder app, and an export has to return them.
 * `exportState()` and the `initial` option carry them across a restart (the
 * adapter's handle.exportState() gathers every part).
 *
 * Same shape as embedded-team-app/store.mjs, for the same reasons: every
 * accessor takes its scope (tenant AND person) as an argument, so another
 * identity's id answers exactly like an id that never existed. There is no
 * separate "certification" store; the harness reads these same rows.
 */
import { randomUUID } from "node:crypto";

import { z } from "zod";

/** A ceiling on rows per tenant, so a misbehaving caller cannot grow memory forever. */
const MAX_RECORDS_PER_TENANT = 10_000;

/**
 * @typedef {{
 *   id: string,
 *   companyId: string,
 *   email: string,
 *   builder: string,
 *   appName: string,
 *   createdAt: string,
 *   firstLaunchedAt: string | null,
 *   lastLaunchedAt: string | null,
 *   launches: number,
 * }} AccessRecord
 */

const isoTime = z.string().datetime();
/** One exported record, exactly: anything else in a saved state is refused at start up. */
const accessRecordSchema = z
  .object({
    id: z.string().uuid(),
    companyId: z.string().min(1).max(64),
    email: z.string().email().max(254),
    builder: z.string().min(1).max(64),
    appName: z.string().min(1).max(200),
    createdAt: isoTime,
    firstLaunchedAt: isoTime.nullable(),
    lastLaunchedAt: isoTime.nullable(),
    launches: z.number().int().min(0),
  })
  .strict();

/**
 * @param {{builder: string, appName: string, now?: () => number, initial?: AccessRecord[]}} options
 *   `builder` and `appName` describe the ONE app this adapter fronts.
 *   `initial` is what `exportState()` returned, to carry the records across a
 *   restart; a malformed or repeated record throws, so the process never
 *   starts on data it cannot trust.
 */
export function createAccessStore({ builder, appName, now = Date.now, initial = [] }) {
  /** @type {Map<string, AccessRecord>} */
  const records = new Map();
  for (const raw of initial) {
    const parsed = accessRecordSchema.safeParse(raw);
    if (!parsed.success) throw new Error("access store: initial state holds a record that is not an access record");
    const record = parsed.data;
    if (records.has(record.id)) throw new Error("access store: initial state repeats a record id");
    if ([...records.values()].some((r) => r.companyId === record.companyId && r.email === record.email)) {
      throw new Error("access store: initial state holds two records for one person in one organization");
    }
    records.set(record.id, Object.freeze(record));
  }
  const iso = () => new Date(now()).toISOString();

  const inTenant = (companyId) => [...records.values()].filter((r) => r.companyId === companyId);
  const find = (companyId, email) =>
    [...records.values()].find((r) => r.companyId === companyId && r.email === email);

  function create(companyId, email) {
    if (typeof companyId !== "string" || companyId.length === 0) return undefined;
    if (inTenant(companyId).length >= MAX_RECORDS_PER_TENANT) return undefined;
    const record = Object.freeze({
      id: randomUUID(),
      companyId,
      email,
      builder,
      appName,
      createdAt: iso(),
      firstLaunchedAt: null,
      lastLaunchedAt: null,
      launches: 0,
    });
    records.set(record.id, record);
    return record;
  }

  return {
    /**
     * This person's record in this tenant, created if it is their first time.
     * Any verified subject takes this path: a real member and a certification
     * identity are indistinguishable here, which is the point.
     */
    ensure(companyId, email) {
      return find(companyId, email) ?? create(companyId, email);
    },

    /** A successful launch: stamp it on the person's record (creating it if needed). */
    recordLaunch(companyId, email) {
      const record = this.ensure(companyId, email);
      if (!record) return undefined;
      const at = iso();
      const next = Object.freeze({
        ...record,
        firstLaunchedAt: record.firstLaunchedAt ?? at,
        lastLaunchedAt: at,
        launches: record.launches + 1,
      });
      records.set(next.id, next);
      return next;
    },

    /** This person's records in one tenant (zero or one today; a list so the shape can grow). */
    listOwn(companyId, email) {
      const own = find(companyId, email);
      return own ? [own] : [];
    },

    /** Owner-scoped single read. Someone else's id is `undefined`, like a made-up one. */
    getForOwner(companyId, email, id) {
      const record = records.get(id);
      return record && record.companyId === companyId && record.email === email ? record : undefined;
    },

    /** Every record in one tenant: the organization export's read. */
    listTenant(companyId) {
      return inTenant(companyId).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },

    /**
     * Fold people into a survivor, inside ONE tenant (subject merge).
     *
     * One record per person is the rule, so this is the collision case the
     * contract describes: where the survivor already has a record, the
     * absorbed one is dropped and its launch history folded into the
     * survivor's (earliest first launch, latest last launch, launches summed),
     * and the drop is counted. Where the survivor has none, the absorbed
     * record is re-keyed to them. Nothing outside `companyId` is reachable.
     */
    mergeOwners(companyId, fromEmails, toEmail) {
      const from = new Set(fromEmails);
      let moved = 0;
      let dropped = 0;
      const absorbed = inTenant(companyId)
        .filter((r) => from.has(r.email))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      for (const record of absorbed) {
        const survivor = find(companyId, toEmail);
        if (!survivor) {
          records.set(record.id, Object.freeze({ ...record, email: toEmail }));
          moved += 1;
          continue;
        }
        const earliest = [survivor.firstLaunchedAt, record.firstLaunchedAt].filter(Boolean).sort()[0] ?? null;
        const latest = [survivor.lastLaunchedAt, record.lastLaunchedAt].filter(Boolean).sort().at(-1) ?? null;
        records.set(
          survivor.id,
          Object.freeze({
            ...survivor,
            firstLaunchedAt: earliest,
            lastLaunchedAt: latest,
            launches: survivor.launches + record.launches,
          }),
        );
        records.delete(record.id);
        dropped += 1;
      }
      return { moved, dropped };
    },

    /** Every record, as plain JSON for a database. Names people: never log it. */
    exportState() {
      return [...records.values()].map((record) => ({ ...record }));
    },

    /** Every record of one organization, for offboarding. Returns how many went. */
    removeTenant(companyId) {
      let removed = 0;
      for (const [id, record] of records) {
        if (record.companyId === companyId) {
          records.delete(id);
          removed += 1;
        }
      }
      return removed;
    },
  };
}
