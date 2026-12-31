/**
 * Reconciliation: carry Workspace membership changes into the builder app.
 *
 * The adapter makes builder accounts (connectors provision them) but the
 * Workspace never tells a service that one member left or changed role: it
 * sends an organization's uninstall (org/offboard) and nothing finer, offers
 * apps no member list, and its authorize callback needs the member's own
 * five minute token. So the adapter learns what changed only when it is in
 * the path: a refused launch, an uninstall, a subject merge. Those write flags
 * on the provisioning ledger (ledger.mjs). This job turns flags into actions:
 *
 *   1. If a `checkMember` is given (a membership source: none exists in the
 *      Workspace today; see docs/decisions/0001), ask it about every entry
 *      and flag the ones it says are gone. "unknown" or an error changes
 *      nothing: a membership source being down is never a removal.
 *   2. For every entry flagged for removal, call the connector's
 *      `deprovision` when the builder documents one, and resolve the entry
 *      when it succeeds. Base44 documents none, so its entries are reported
 *      for removal by hand, and stay flagged until someone confirms it.
 *   3. Report role changes still to be made in the builder, and privileged
 *      accounts to look at.
 *
 * The report names the accounts (an operator has to act on them), so it is
 * RETURNED, never logged; `onEvent` gets counts only. Where the report goes
 * (a Maintenance queue, a ticket) is the deploying service's choice.
 */

/** Flags that mean the builder account should not exist any more. */
export const REMOVAL_FLAGS = Object.freeze(["access_revoked", "org_offboarded", "merged_away", "not_a_member"]);

/**
 * @param {{
 *   ledger: import("./ledger.mjs").Ledger,
 *   connector: {name: string, deprovision?: Function},
 *   checkMember?: (who: {companyId: string, email: string}) => Promise<"active"|"inactive"|"unknown">,
 *   now?: () => number,
 *   onEvent?: (event: object) => void,
 * }} options
 */
export async function reconcile({ ledger, connector, checkMember, now = Date.now, onEvent = () => {} }) {
  if (typeof checkMember === "function") {
    for (const entry of ledger.listAll()) {
      let state = "unknown";
      try {
        state = await checkMember({ companyId: entry.companyId, email: entry.email });
      } catch {
        state = "unknown";
      }
      if (state === "inactive") ledger.flag(entry.companyId, entry.email, "not_a_member");
    }
  }

  const removeByHand = [];
  const changeRoleByHand = [];
  const checkPrivileged = [];
  let deprovisioned = 0;
  let deprovisionFailed = 0;

  for (const entry of ledger.listFlagged()) {
    const reasons = entry.flags.map((f) => f.reason);
    const who = { companyId: entry.companyId, email: entry.email, builder: entry.builder, app: entry.app };
    if (reasons.some((r) => REMOVAL_FLAGS.includes(r))) {
      if (typeof connector.deprovision === "function") {
        let result;
        try {
          result = await connector.deprovision(who);
        } catch {
          result = { ok: false };
        }
        if (result?.ok === true) {
          ledger.resolve(entry.companyId, entry.email, "removed");
          deprovisioned += 1;
          continue;
        }
        deprovisionFailed += 1;
      }
      removeByHand.push({ ...who, reasons: reasons.filter((r) => REMOVAL_FLAGS.includes(r)), heldRole: entry.heldRole });
      continue;
    }
    if (reasons.includes("role_change_pending")) {
      changeRoleByHand.push({ ...who, heldRole: entry.heldRole, wantedRole: entry.wantedRole });
    }
    if (reasons.includes("privileged_user")) checkPrivileged.push(who);
  }

  const report = Object.freeze({
    checkedAt: new Date(now()).toISOString(),
    builder: connector.name,
    entries: ledger.listAll().length,
    deprovisioned,
    removeByHand: Object.freeze(removeByHand),
    changeRoleByHand: Object.freeze(changeRoleByHand),
    checkPrivileged: Object.freeze(checkPrivileged),
  });
  onEvent({
    type: "reconciled",
    builder: connector.name,
    entries: report.entries,
    deprovisioned,
    deprovisionFailed,
    removeByHand: removeByHand.length,
    changeRoleByHand: changeRoleByHand.length,
    checkPrivileged: checkPrivileged.length,
  });
  return report;
}
