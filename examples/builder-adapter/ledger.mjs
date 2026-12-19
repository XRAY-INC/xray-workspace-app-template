/**
 * The provisioning ledger: every account the adapter has made, or found, in
 * the builder app, and what has to happen to it.
 *
 * Why it exists: the adapter provisions builder accounts, and Base44 documents
 * no way to remove one or change its role (connectors/base44.mjs). An account
 * the adapter made is the adapter's to account for. So every provision is
 * written here (who, which organization, which builder app, which role the
 * builder says they hold), and every reason the account should no longer be
 * what it is becomes a FLAG on the entry:
 *
 *   access_revoked       the Workspace said no at a launch (authorize: forbidden)
 *   role_change_pending  the builder still holds a different role than the
 *                        member's current Workspace role
 *   org_offboarded       the organization uninstalled the app (signed notice)
 *   merged_away          this email was merged into another person; the
 *                        builder account under the old email is orphaned
 *   not_a_member         a membership check (reconcile.mjs) said they left
 *   privileged_user      the builder refused to sign them in because they own
 *                        or edit the app; an operator has to look
 *
 * A flagged entry stays until an operator (or a connector's `deprovision`,
 * when a builder offers one) confirms the account is gone or fixed:
 * `resolve()`. That includes offboarded organizations: the access records go
 * at offboarding, but the ledger keeps the email of every builder account
 * still to remove, because deleting the note of an account that still exists
 * would hide it. Nothing else is kept (no names, no tokens, no links).
 *
 * PERSIST THIS. Like every store in this repository it is a `Map` that dies
 * with the process. The interface is the contract a real store implements.
 *
 * @typedef {"access_revoked"|"role_change_pending"|"org_offboarded"|"merged_away"|"not_a_member"|"privileged_user"} FlagReason
 * @typedef {{
 *   companyId: string,
 *   email: string,
 *   builder: string,
 *   app: string,
 *   heldRole: string | null,
 *   wantedRole: string | null,
 *   firstProvisionedAt: string,
 *   lastProvisionedAt: string,
 *   flags: ReadonlyArray<{reason: FlagReason, at: string}>,
 *   history: ReadonlyArray<{at: string, event: string, role?: string}>,
 * }} LedgerEntry
 * @typedef {{
 *   recordProvision(input: {companyId: string, email: string, status: "created"|"exists", heldRole: string, wantedRole: string}): LedgerEntry,
 *   flag(companyId: string, email: string, reason: FlagReason): LedgerEntry | undefined,
 *   flagTenant(companyId: string, reason: FlagReason): number,
 *   resolve(companyId: string, email: string, how: "removed"|"fixed"): boolean,
 *   get(companyId: string, email: string): LedgerEntry | undefined,
 *   listTenant(companyId: string): LedgerEntry[],
 *   listFlagged(): LedgerEntry[],
 *   listAll(): LedgerEntry[],
 * }} Ledger
 */

export const FLAG_REASONS = Object.freeze([
  "access_revoked",
  "role_change_pending",
  "org_offboarded",
  "merged_away",
  "not_a_member",
  "privileged_user",
]);

/** Enough history to see what happened, never enough to grow without bound. */
const MAX_HISTORY = 50;
const MAX_ENTRIES = 100_000;

/**
 * @param {{builder: string, app: string, now?: () => number}} options
 *   `app` names the ONE builder app this adapter fronts (its app id).
 * @returns {Ledger}
 */
export function createLedger({ builder, app, now = Date.now }) {
  /** @type {Map<string, LedgerEntry>} */
  const entries = new Map();
  const iso = () => new Date(now()).toISOString();
  // A NUL cannot occur in a verified email or a companyId, so keys cannot collide.
  const keyOf = (companyId, email) => `${companyId}\u0000${email}`;

  const push = (list, item) => Object.freeze([...list, Object.freeze(item)].slice(-MAX_HISTORY));

  function put(entry) {
    const frozen = Object.freeze(entry);
    entries.set(keyOf(entry.companyId, entry.email), frozen);
    return frozen;
  }

  function addFlag(entry, reason) {
    if (!FLAG_REASONS.includes(reason)) throw new Error(`ledger: unknown flag ${String(reason)}`);
    if (entry.flags.some((f) => f.reason === reason)) return entry;
    const at = iso();
    return put({
      ...entry,
      flags: push(entry.flags, { reason, at }),
      history: push(entry.history, { at, event: `flagged_${reason}` }),
    });
  }

  return {
    recordProvision({ companyId, email, status, heldRole, wantedRole }) {
      const at = iso();
      const existing = entries.get(keyOf(companyId, email));
      if (!existing && entries.size >= MAX_ENTRIES) throw new Error("ledger: full");
      const base = existing ?? {
        companyId,
        email,
        builder,
        app,
        heldRole: null,
        wantedRole: null,
        firstProvisionedAt: at,
        lastProvisionedAt: at,
        flags: Object.freeze([]),
        history: Object.freeze([]),
      };
      let history = base.history;
      if (!existing) history = push(history, { at, event: status === "created" ? "created" : "found_existing", role: heldRole });
      else if (existing.heldRole !== heldRole) history = push(history, { at, event: "role_seen", role: heldRole });
      if (wantedRole !== heldRole && base.wantedRole !== wantedRole) {
        history = push(history, { at, event: "role_wanted", role: wantedRole });
      }
      // The role the builder holds matches the role Workspace grants: any
      // earlier role flag is settled. Every other flag needs a human.
      const flags =
        wantedRole === heldRole ? Object.freeze(base.flags.filter((f) => f.reason !== "role_change_pending")) : base.flags;
      let entry = put({ ...base, heldRole, wantedRole, lastProvisionedAt: at, flags, history });
      if (wantedRole !== heldRole) entry = addFlag(entry, "role_change_pending");
      return entry;
    },

    flag(companyId, email, reason) {
      const entry = entries.get(keyOf(companyId, email));
      return entry ? addFlag(entry, reason) : undefined;
    },

    flagTenant(companyId, reason) {
      let flagged = 0;
      for (const entry of [...entries.values()]) {
        if (entry.companyId !== companyId) continue;
        addFlag(entry, reason);
        flagged += 1;
      }
      return flagged;
    },

    /**
     * An operator (or a connector's deprovision) confirms the builder account
     * is gone (`removed`: the entry goes) or now right (`fixed`: flags clear).
     */
    resolve(companyId, email, how) {
      const key = keyOf(companyId, email);
      const entry = entries.get(key);
      if (!entry) return false;
      if (how === "removed") return entries.delete(key);
      if (how === "fixed") {
        put({ ...entry, flags: Object.freeze([]), history: push(entry.history, { at: iso(), event: "resolved" }) });
        return true;
      }
      throw new Error(`ledger: unknown resolution ${String(how)}`);
    },

    get(companyId, email) {
      return entries.get(keyOf(companyId, email));
    },

    listTenant(companyId) {
      return [...entries.values()].filter((e) => e.companyId === companyId);
    },

    listFlagged() {
      return [...entries.values()].filter((e) => e.flags.length > 0);
    },

    listAll() {
      return [...entries.values()];
    },
  };
}
