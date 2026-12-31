/**
 * Keeping a builder app in step with the Workspace: the provisioning ledger,
 * reconciliation, the health check, and that every module is importable
 * without side effects (so a deployed service can assemble them).
 *
 *   node --test examples/builder-adapter/upkeep.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import http from "node:http";
import { readdirSync } from "node:fs";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { createBase44Connector } from "./connectors/base44.mjs";
import { checkBuilderApp, frameAncestorsOf, judgeFramePolicy } from "./health-check.mjs";
import { FLAG_REASONS, createLedger } from "./ledger.mjs";
import { REMOVAL_FLAGS, reconcile } from "./reconcile.mjs";
import { BUILDER, MEMBER, NOW_MS, WORKSPACE, base44Options, fakeBase44, fetchInto } from "./test-support.mjs";

const ORG = "org-0000aaaa1111bbbb";
const OTHER = "org-9999zzzz8888yyyy";
const newLedger = () => createLedger({ builder: "base44", app: "app123", now: () => NOW_MS });
const provision = (ledger, email, heldRole, wantedRole = heldRole, companyId = ORG) =>
  ledger.recordProvision({ companyId, email, status: "created", heldRole, wantedRole });

describe("the provisioning ledger", () => {
  test("one entry per member per organization, with what the builder holds and when", () => {
    const ledger = newLedger();
    provision(ledger, MEMBER, "user");
    provision(ledger, MEMBER, "user", "user", OTHER);
    provision(ledger, MEMBER, "user"); // again: same entry
    assert.equal(ledger.listAll().length, 2);
    const entry = ledger.get(ORG, MEMBER);
    assert.equal(entry.heldRole, "user");
    assert.equal(entry.app, "app123");
    assert.equal(entry.firstProvisionedAt, new Date(NOW_MS).toISOString());
    assert.deepEqual(entry.flags, []);
    assert.ok(Object.isFrozen(entry));
  });

  test("a role mismatch is flagged, and clears itself once the builder holds the right role", () => {
    const ledger = newLedger();
    provision(ledger, MEMBER, "user", "admin");
    assert.deepEqual(ledger.get(ORG, MEMBER).flags.map((f) => f.reason), ["role_change_pending"]);
    provision(ledger, MEMBER, "admin", "admin");
    assert.deepEqual(ledger.get(ORG, MEMBER).flags, []);
    assert.deepEqual(
      ledger.get(ORG, MEMBER).history.map((h) => h.event),
      ["created", "role_wanted", "flagged_role_change_pending", "role_seen"],
    );
  });

  test("removal flags stay until someone confirms the builder account is gone", () => {
    const ledger = newLedger();
    provision(ledger, MEMBER, "user");
    provision(ledger, "other@example.com", "user", "user", OTHER);
    assert.equal(ledger.flagTenant(ORG, "org_offboarded"), 1);
    assert.equal(ledger.flag(ORG, MEMBER, "org_offboarded").flags.length, 1, "a flag is recorded once");
    assert.equal(ledger.flag(ORG, "nobody@example.com", "access_revoked"), undefined);
    provision(ledger, MEMBER, "user"); // a later provision does not clear a removal flag
    assert.deepEqual(ledger.get(ORG, MEMBER).flags.map((f) => f.reason), ["org_offboarded"]);
    assert.deepEqual(ledger.listFlagged().map((e) => e.companyId), [ORG]);
    assert.equal(ledger.resolve(ORG, MEMBER, "removed"), true);
    assert.equal(ledger.get(ORG, MEMBER), undefined);
    assert.throws(() => ledger.flag(OTHER, "other@example.com", "made_up"), /unknown flag/);
    assert.ok(REMOVAL_FLAGS.every((r) => FLAG_REASONS.includes(r)));
  });
});

describe("reconciliation", () => {
  const base44 = { name: "base44" };

  test("flags become a report of what to do by hand; events carry counts, never an email", async () => {
    const ledger = newLedger();
    provision(ledger, "gone@example.com", "user");
    provision(ledger, "promoted@example.com", "user", "admin");
    provision(ledger, "owner@example.com", "user");
    provision(ledger, "fine@example.com", "user");
    ledger.flag(ORG, "gone@example.com", "access_revoked");
    ledger.flag(ORG, "owner@example.com", "privileged_user");
    const events = [];
    const report = await reconcile({ ledger, connector: base44, now: () => NOW_MS, onEvent: (e) => events.push(e) });
    assert.deepEqual(report.removeByHand.map((r) => [r.email, r.reasons]), [["gone@example.com", ["access_revoked"]]]);
    assert.deepEqual(report.changeRoleByHand.map((r) => [r.email, r.heldRole, r.wantedRole]), [["promoted@example.com", "user", "admin"]]);
    assert.deepEqual(report.checkPrivileged.map((r) => r.email), ["owner@example.com"]);
    assert.equal(report.entries, 4);
    assert.equal(events.length, 1);
    assert.equal(events[0].removeByHand, 1);
    assert.doesNotMatch(JSON.stringify(events), /@/);
    // Nothing was resolved: the builder account still exists until someone removes it.
    assert.equal(ledger.listFlagged().length, 3);
  });

  test("a membership source can flag people who left; 'unknown' or an outage never removes anyone", async () => {
    const ledger = newLedger();
    provision(ledger, "left@example.com", "user");
    provision(ledger, "stays@example.com", "user");
    provision(ledger, "unsure@example.com", "user");
    provision(ledger, "outage@example.com", "user");
    const answers = { "left@example.com": "inactive", "stays@example.com": "active", "unsure@example.com": "unknown" };
    const checkMember = async ({ email }) => {
      if (email === "outage@example.com") throw new Error("membership source down");
      return answers[email];
    };
    const report = await reconcile({ ledger, connector: base44, checkMember });
    assert.deepEqual(report.removeByHand.map((r) => [r.email, r.reasons]), [["left@example.com", ["not_a_member"]]]);
  });

  test("a connector that can deprovision is used, and the entry resolves only when it succeeds", async () => {
    const ledger = newLedger();
    provision(ledger, "a@example.com", "user");
    provision(ledger, "b@example.com", "user");
    ledger.flagTenant(ORG, "org_offboarded");
    const asked = [];
    const connector = {
      name: "base44",
      deprovision: async (who) => {
        asked.push(who.email);
        return { ok: who.email === "a@example.com" };
      },
    };
    const report = await reconcile({ ledger, connector });
    assert.deepEqual(asked.sort(), ["a@example.com", "b@example.com"]);
    assert.equal(report.deprovisioned, 1);
    assert.equal(ledger.get(ORG, "a@example.com"), undefined);
    assert.deepEqual(report.removeByHand.map((r) => r.email), ["b@example.com"]);
  });
});

describe("health check", () => {
  const servers = [];
  after(() => Promise.all(servers.map((s) => new Promise((r) => s.close(r)))));

  async function builderApp(fake) {
    const server = http.createServer((req, res) => fake.handleApp(req, res));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    servers.push(server);
    return `http://127.0.0.1:${server.address().port}`;
  }

  async function run({ frameAncestors = [WORKSPACE, "https://adapter.example.test"], memberEmail = "health@example.com", tweak } = {}) {
    const fake = fakeBase44({ frameAncestors });
    tweak?.(fake);
    const origin = await builderApp(fake);
    // The connector reaches the stand-in's API in process; its links are on BUILDER.
    const connector = createBase44Connector({ ...base44Options(), fetchImpl: fetchInto(fake) });
    return checkBuilderApp({
      builderOrigin: origin,
      workspaceOrigin: WORKSPACE,
      adapterOrigin: "https://adapter.example.test",
      connector: { ...connector, launch: async (a) => rebase(await connector.launch(a), origin) },
      healthMemberEmail: memberEmail,
      now: () => NOW_MS,
    });
  }
  // The stand-in mints links on BUILDER; the app under test is on loopback.
  const rebase = (answer, origin) =>
    answer.ok ? { ...answer, launchUrl: answer.launchUrl.replace(BUILDER, origin) } : answer;
  const byName = (report) => Object.fromEntries(report.checks.map((c) => [c.name, c]));

  test("a builder app that lets both origins frame it, and can mint, is healthy; the report holds no link or email", async () => {
    const report = await run();
    assert.equal(report.ok, true, JSON.stringify(report.checks));
    assert.match(byName(report).mint.detail, /valid 60 s/);
    assert.doesNotMatch(JSON.stringify(report), /embed-login|token=|health@example\.com/);
  });

  test("an app that refuses the adapter's origin, or refuses framing outright, fails frame_policy", async () => {
    assert.equal(byName(await run({ frameAncestors: [WORKSPACE] })).frame_policy.ok, false);
    assert.equal(byName(await run({ frameAncestors: [] })).frame_policy.ok, false);
  });

  test("a signed out visit that goes to an identity provider fails login_redirect", async () => {
    const report = await run({ tweak: (fake) => (fake.settings.loginRedirect = "https://accounts.google.com/o/oauth2/auth?x=1") });
    assert.equal(report.ok, false);
    assert.match(byName(report).login_redirect.detail, /accounts\.google\.com, an identity provider/);
  });

  test("mint failures name the likely cause; no test member means mint is skipped, not passed silently", async () => {
    const privileged = await run({ tweak: (fake) => fake.settings.privileged.add("health@example.com") });
    assert.match(byName(privileged).mint.detail, /privileged_user.*ordinary member/);
    const skipped = await run({ memberEmail: null });
    assert.match(byName(skipped).mint.detail, /^skipped/);
  });

  test("frame-ancestors parsing: every policy must allow each origin; X-Frame-Options alone is judged too", () => {
    assert.deepEqual(frameAncestorsOf(["default-src 'none'; frame-ancestors https://a.test https://b.test"]), [["https://a.test", "https://b.test"]]);
    assert.equal(frameAncestorsOf(["default-src 'none'"]), null);
    const headers = (h) => new Headers(h);
    const must = ["https://workspace.test", "https://adapter.test"];
    assert.equal(judgeFramePolicy(headers({ "content-security-policy": "frame-ancestors 'self'" }), must).ok, false);
    assert.equal(judgeFramePolicy(headers({ "content-security-policy": "frame-ancestors https://*.test" }), must).ok, true);
    assert.equal(judgeFramePolicy(headers({ "content-security-policy": "frame-ancestors https://workspace.test https://adapter.test", "x-frame-options": "DENY" }), must).ok, true);
    assert.equal(judgeFramePolicy(headers({ "x-frame-options": "SAMEORIGIN" }), must).ok, false);
    assert.equal(judgeFramePolicy(headers({}), must).ok, true);
  });
});

describe("importable: no module starts anything when imported", () => {
  test("every module of the adapter imports in a fresh process that then exits on its own, printing nothing", () => {
    const dir = fileURLToPath(new URL("./", import.meta.url));
    const modules = [
      ...readdirSync(dir).filter((f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs") && f !== "server.mjs" && f !== "test-support.mjs"),
      ...readdirSync(new URL("./connectors/", import.meta.url)).filter((f) => f.endsWith(".mjs")).map((f) => `connectors/${f}`),
    ];
    assert.ok(modules.includes("health-check.mjs") && modules.includes("reconcile.mjs") && modules.includes("ledger.mjs"));
    const script = `for (const m of ${JSON.stringify(modules)}) await import(new URL(m, ${JSON.stringify(new URL("./", import.meta.url).href)}));`;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 10_000 });
    assert.equal(out, "");
  });
});
