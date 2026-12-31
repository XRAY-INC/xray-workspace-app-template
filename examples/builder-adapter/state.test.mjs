/**
 * Saved state: what a deployment writes to its database and reads back on
 * start (handle.exportState() and the initialState option).
 *
 * A restart must lose nothing the contract or the ledger depends on: the
 * access records (certification and the export read them), the ledger (who
 * must be removed from the builder), the merge history (a replayed merge
 * answers the same body) and the offboarding queue (a deletion still due).
 * And a state that is malformed, or saved by ANOTHER app, must stop the
 * process instead of being half loaded.
 */
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";

import { createAdapterHandler, parseSavedState } from "./adapter.mjs";
import { createAccessStore } from "./store.mjs";
import { createLedger } from "./ledger.mjs";
import { createOffboarding } from "../embedded-team-app/privacy.mjs";
import {
  API_KEY,
  COMPANY_A,
  COMPANY_B,
  MEMBER,
  NOW_MS,
  SLUG,
  base44Options,
  closeAll,
  config,
  fakeBase44,
  signNotice,
  startAdapter,
  token,
} from "./test-support.mjs";
import { createBase44Connector } from "./connectors/base44.mjs";

after(closeAll);

const HOUR = 3_600_000;
const OTHER_MEMBER = "colleague@example.com";
const ackOk = async () => new Response(JSON.stringify({ data: { acknowledged: true } }), { status: 200 });

/** A state with something in every part: records, a flagged ledger, a merge, a queued offboarding. */
async function busyAdapter() {
  const fake = fakeBase44();
  const first = await startAdapter({ fake, ackFetch: ackOk, configOverrides: { offboardGraceMs: HOUR } });
  assert.equal((await first.launch(token())).status, 200);
  assert.equal((await first.launch(token({ sub: OTHER_MEMBER, companyId: COMPANY_B }))).status, 200);
  first.handler.ledger.flag(COMPANY_A, MEMBER, "access_revoked");

  const mergeBody = JSON.stringify({
    requestId: "merge_0000000001",
    from: { emails: ["old.address@example.com"] },
    to: { email: MEMBER, emails: [MEMBER] },
    reason: "linked_email",
  });
  // The absorbed address had its own record first, so the merge has something to fold.
  await first.asProxy("/api/v1/resources", token({ sub: "old.address@example.com", scope: ["read"] }));
  const merged = await first.asProxy("/api/v1/subject/merge", token({ scope: ["merge"] }), { method: "POST", body: mergeBody });
  assert.equal(merged.status, 200);

  const signed = signNotice({
    type: "app.uninstalled",
    offboardingId: "off_0000000042",
    service: SLUG,
    orgId: COMPANY_B,
    uninstalledAt: new Date(NOW_MS).toISOString(),
    deadline: new Date(NOW_MS + 30 * 24 * HOUR).toISOString(),
    ackPath: `/api/v1/registry/${SLUG}/offboardings/off_0000000042/ack`,
  });
  const queued = await first.request("/api/v1/org/offboard", {
    method: "POST",
    headers: { "x-workspace-api-key": API_KEY, "content-type": "application/json", ...signed.headers },
    body: signed.raw,
  });
  assert.equal(queued.status, 200);
  return { first, fake, mergeBody, merged };
}

/** What a database would hand back: JSON, not live objects. */
const throughJson = (state) => JSON.parse(JSON.stringify(state));
const withoutStamp = ({ exportedAt, ...rest }) => rest;

describe("saved state: a restart loses nothing", () => {
  test("every part survives the round trip, exactly", async () => {
    const { first, fake } = await busyAdapter();
    const saved = throughJson(first.handler.exportState());
    assert.equal(saved.version, 1);
    assert.equal(saved.slug, SLUG);
    assert.ok(saved.records.length >= 2 && saved.ledger.length === 2 && saved.merges.length === 1 && saved.offboarding.length === 1);

    const second = await startAdapter({ fake, initialState: saved, ackFetch: ackOk, configOverrides: { offboardGraceMs: HOUR } });
    assert.deepEqual(withoutStamp(throughJson(second.handler.exportState())), withoutStamp(saved));
  });

  test("after a restart: the same record, the same ledger flags, the same merge answer on replay", async () => {
    const { first, fake, mergeBody, merged } = await busyAdapter();
    const before = await first.asProxy("/api/v1/resources", token({ scope: ["read"] }));
    const second = await startAdapter({ fake, initialState: throughJson(first.handler.exportState()), ackFetch: ackOk });

    const after = await second.asProxy("/api/v1/resources", token({ scope: ["read"] }));
    assert.deepEqual(after.body, before.body, "the member's access record keeps its id and history");
    assert.deepEqual(second.handler.ledger.get(COMPANY_A, MEMBER).flags.map((f) => f.reason), ["access_revoked"]);
    const replay = await second.asProxy("/api/v1/subject/merge", token({ scope: ["merge"] }), { method: "POST", body: mergeBody });
    assert.deepEqual(replay.body, merged.body, "a replayed merge answers the same body, not a second merge");
    const report = await second.handler.reconcile();
    assert.deepEqual(report.removeByHand.map((r) => [r.companyId, r.email]), [[COMPANY_A, MEMBER]]);
  });

  test("a deletion queued before the restart still runs after it, on time, and is acked", async () => {
    const { first, fake } = await busyAdapter();
    const saved = throughJson(first.handler.exportState());
    const acks = [];
    const later = await startAdapter({
      fake,
      initialState: saved,
      clock: () => NOW_MS + 2 * HOUR,
      ackFetch: async (url) => {
        acks.push(String(url));
        return ackOk();
      },
    });
    assert.equal(later.handler.store.listTenant(COMPANY_B).length, 1, "nothing deleted at start up");
    await later.handler.offboarding.runDue();
    assert.equal(later.handler.store.listTenant(COMPANY_B).length, 0);
    assert.equal(later.handler.store.listTenant(COMPANY_A).length, 1, "only the uninstalled organization");
    assert.deepEqual(later.handler.ledger.listTenant(COMPANY_B).map((e) => e.flags.map((f) => f.reason)), [["org_offboarded"]]);
    assert.equal(acks.length, 1);
  });
});

describe("saved state: refused whole, never half loaded", () => {
  const connector = () => createBase44Connector({ ...base44Options(), fetchImpl: async () => new Response("{}", { status: 500 }) });
  const boot = (initialState, overrides = {}) => createAdapterHandler({ config, connector: connector(), initialState, ...overrides });

  test("a state saved by another app (another slug) never loads", async () => {
    const { first } = await busyAdapter();
    const saved = throughJson(first.handler.exportState());
    assert.throws(() => boot({ ...saved, slug: "anotherapp" }), /saved by another app/);
    assert.throws(() => parseSavedState(saved, "anotherapp"), /saved by another app/);
  });

  test("a wrong version, a missing part or an extra one is refused", async () => {
    const { first } = await busyAdapter();
    const saved = throughJson(first.handler.exportState());
    const { ledger, ...missing } = saved;
    for (const bad of [{ ...saved, version: 2 }, missing, { ...saved, extra: [] }, null, [], "state"]) {
      assert.throws(() => boot(bad), /not a saved adapter state/, JSON.stringify(bad)?.slice(0, 40));
    }
  });

  test("a bad entry in any part stops the start, naming the part", async () => {
    const { first } = await busyAdapter();
    const saved = throughJson(first.handler.exportState());
    const record = saved.records[0];
    const entry = saved.ledger[0];
    const queued = saved.offboarding[0];
    const cases = [
      [{ ...saved, records: [{ ...record, admin: true }] }, /access store/],
      [{ ...saved, records: [{ ...record, launches: -1 }] }, /access store/],
      [{ ...saved, records: [record, { ...record }] }, /access store/],
      [{ ...saved, ledger: [{ ...entry, flags: [{ reason: "made_up", at: entry.firstProvisionedAt }] }] }, /ledger/],
      [{ ...saved, ledger: [{ ...entry, email: "not an email" }] }, /ledger/],
      [{ ...saved, offboarding: [{ ...queued, state: "maybe" }] }, /offboarding/],
      [{ ...saved, offboarding: [{ ...queued, dueAt: "soon" }] }, /offboarding/],
      [{ ...saved, offboarding: [queued, queued] }, /offboarding/],
      [{ ...saved, foldedInto: [["key", "not an email"]] }, /not a saved adapter state/],
    ];
    for (const [bad, message] of cases) assert.throws(() => boot(bad), message);
  });

  test("initialState with a store or a ledger of its own is ambiguous, and refused", async () => {
    const { first } = await busyAdapter();
    const saved = throughJson(first.handler.exportState());
    assert.throws(() => boot(saved, { store: createAccessStore({ builder: "base44", appName: "x" }) }), /not both/);
    assert.throws(() => boot(saved, { ledger: createLedger({ builder: "base44", app: "x" }) }), /not both/);
  });

  test("each module also refuses bad state on its own", () => {
    assert.throws(() => createAccessStore({ builder: "base44", appName: "x", initial: [{}] }), /access store/);
    assert.throws(() => createLedger({ builder: "base44", app: "x", initial: [{}] }), /ledger/);
    assert.throws(() => createOffboarding({ slug: SLUG, deleteOrg: () => ({}), initialState: [{}] }), /offboarding/);
    assert.equal(createOffboarding({ slug: SLUG, deleteOrg: () => ({}), initialState: [] }).exportState().length, 0);
  });
});
