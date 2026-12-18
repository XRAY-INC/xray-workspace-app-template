/**
 * In-memory notes. ONE store, one set of rows, one scoping rule.
 *
 * This is a TEACHING fixture: the store is a Map, it dies with the process,
 * and it holds nothing but strings someone typed into the demo. Use a real
 * database in a real service — but keep the SHAPE, because the shape is the
 * lesson.
 *
 * There is deliberately NO separate "certification" store. Certification requires
 * the harness to probe the REAL resource handlers: a service that answers
 * probes from a side channel passes certification and still leaks at runtime,
 * which is precisely the failure the harness exists to catch. So the
 * certification surface and the app surface read these same rows through
 * these same accessors.
 *
 * Every accessor takes its scope as an ARGUMENT rather than trusting a
 * caller-supplied id, which buys the property the harness checks:
 * `getForOwner(company, a, idOwnedByB)` returns undefined, so a foreign id is
 * indistinguishable from a made-up one. A caller cannot learn that another
 * identity's row EXISTS — the leak that a "403 if not yours / 404 if unknown"
 * split quietly creates.
 *
 * Every row has a tenant. The same person may belong to multiple client
 * organizations, so an email-only accessor is not an isolation boundary.
 */
import { randomUUID } from "node:crypto";

const MAX_NOTES_PER_OWNER = 100;

export function createStore() {
  /** @type {Map<string, object>} */
  const notes = new Map();

  const newestFirst = (rows) => rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const owned = (companyId, ownerEmail) =>
    [...notes.values()].filter(
      (note) => note.companyId === companyId && note.ownerEmail === ownerEmail,
    );

  return {
    /** This person's notes inside one tenant. */
    listOwn(companyId, ownerEmail) {
      return newestFirst(owned(companyId, ownerEmail));
    },
    /** Every note in one tenant. The admin plane's read. */
    listTenant(companyId) {
      return newestFirst([...notes.values()].filter((note) => note.companyId === companyId));
    },
    /** Owner-scoped single read. */
    getForOwner(companyId, ownerEmail, id) {
      const note = notes.get(id);
      return note && note.companyId === companyId && note.ownerEmail === ownerEmail
        ? note
        : undefined;
    },
    /** Tenant-scoped single read. */
    getInTenant(companyId, id) {
      const note = notes.get(id);
      return note && note.companyId === companyId ? note : undefined;
    },
    add({ companyId, ownerEmail, title, dept = null }) {
      if (typeof companyId !== "string" || companyId.length === 0) {
        return { ok: false, reason: "scope" };
      }
      if (owned(companyId, ownerEmail).length >= MAX_NOTES_PER_OWNER) {
        return { ok: false, reason: "quota" };
      }
      const note = Object.freeze({
        id: randomUUID(),
        title,
        ownerEmail,
        companyId,
        dept: typeof dept === "string" && dept.length > 0 ? dept : null,
        createdAt: new Date().toISOString(),
      });
      notes.set(note.id, note);
      return { ok: true, note };
    },
    /**
     * Fold one person into another, inside ONE tenant (subject merge).
     *
     * Every note owned by any of `fromEmails` in `companyId` is re-keyed to
     * `toEmail`. Nothing outside the tenant is reachable from here, so a merge
     * asked for by one organization cannot move another organization's rows.
     *
     * `uniqueTitle` names the one note each person has at most one of (the
     * starter note). Where the survivor already has it, the absorbed copy is
     * dropped and counted: the survivor wins collisions. Everything else
     * moves; a merge moves data, it does not erase it.
     *
     * The per-owner quota is not applied: it bounds what a person can ADD,
     * and refusing a merge over it would strand the absorbed rows.
     */
    mergeOwners(companyId, fromEmails, toEmail, { uniqueTitle } = {}) {
      const from = new Set(fromEmails);
      let survivorHasUnique = owned(companyId, toEmail).some((note) => note.title === uniqueTitle);
      let moved = 0;
      let dropped = 0;
      // Oldest first, so the survivor keeps the earliest copy it is given.
      const absorbed = [...notes.values()]
        .filter((note) => note.companyId === companyId && from.has(note.ownerEmail))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      for (const note of absorbed) {
        if (uniqueTitle !== undefined && note.title === uniqueTitle) {
          if (survivorHasUnique) {
            notes.delete(note.id);
            dropped += 1;
            continue;
          }
          survivorHasUnique = true;
        }
        notes.set(note.id, Object.freeze({ ...note, ownerEmail: toEmail }));
        moved += 1;
      }
      return { moved, dropped };
    },
    /**
     * Every note of one organization, for app offboarding. Returns how many
     * went. Scoped by the tenant it is given, like everything else here.
     */
    removeTenant(companyId) {
      let removed = 0;
      for (const [id, note] of notes) {
        if (note.companyId === companyId) {
          notes.delete(id);
          removed += 1;
        }
      }
      return removed;
    },
    /** Tenant-scoped delete: cannot reach out of the tenant it was given. */
    removeInTenant(companyId, id) {
      const note = this.getInTenant(companyId, id);
      if (!note) return false;
      return notes.delete(id);
    },
  };
}
