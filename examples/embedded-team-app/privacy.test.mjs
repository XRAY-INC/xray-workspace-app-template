/**
 * Organization export (§6.5.1) and app offboarding (§6.5.2): on by default.
 *
 * Runs against a real loopback server with a hand-driven clock and a stubbed
 * workspace for the ack. No sleeping, no network beyond loopback.
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, describe, test } from "node:test";

import {
  ackPath,
  exportPage,
  parseOffboardNotice,
  verifyNoticeSignature,
} from "./privacy.mjs";
import { buildManifest } from "./server.mjs";
import {
  COMPANY_A,
  COMPANY_B,
  NOW_MS,
  NOW_SECONDS,
  SERVICE_API_KEY,
  SIGNING_KEY,
  SLUG,
  WORKSPACE_ORIGIN,
  closeAllApps,
  controllableClock,
  idempotencyKey,
  makeToken,
  startApp,
  stubAuthorize,
  testConfig,
} from "./test-support.mjs";

after(() => closeAllApps());

const DAY = 24 * 60 * 60_000;
const NEXT_SIGNING_KEY = "example-staged-next-signing-key-for-tests";

/** Exactly how the workspace signs (src/lib/events/signature.ts). */
function sign(body, { key = SIGNING_KEY, ts = String(NOW_SECONDS) } = {}) {
  return `v1=${createHmac("sha256", key).update(`${ts}.${body}`).digest("hex")}`;
}

function uninstallNotice(overrides = {}) {
  const offboardingId = overrides.offboardingId ?? `off_${Math.random().toString(36).slice(2, 12)}`;
  return {
    type: "app.uninstalled",
    offboardingId,
    service: SLUG,
    orgId: COMPANY_A,
    uninstalledAt: new Date(NOW_MS).toISOString(),
    deadline: new Date(NOW_MS + 30 * DAY).toISOString(),
    ackPath: ackPath(SLUG, offboardingId),
    ...overrides,
  };
}

function cancelNotice(offboardingId, overrides = {}) {
  return {
    type: "offboarding.cancelled",
    offboardingId,
    service: SLUG,
    orgId: COMPANY_A,
    cancelledAt: new Date(NOW_MS + DAY).toISOString(),
    ...overrides,
  };
}

/** A stub workspace for the ack call: records every call, answers from a plan. */
function stubWorkspace(answer = () => ({ status: 200, body: { data: {} } })) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init, body: JSON.parse(init.body) });
    const { status, body } = answer(calls.length);
    return new Response(JSON.stringify(body ?? {}), { status });
  };
  return { calls, fetchImpl };
}

async function setup({ answer, config } = {}) {
  const clock = controllableClock(NOW_MS);
  const workspace = stubWorkspace(answer);
  const app = await startApp({
    now: clock,
    fetchImpl: workspace.fetchImpl,
    authorize: stubAuthorize(),
    config,
  });
  const notify = (notice, { key, ts, apiKey = SERVICE_API_KEY, signature } = {}) => {
    const body = JSON.stringify(notice);
    const stamp = ts ?? String(Math.floor(clock() / 1000));
    return app.request("/api/v1/org/offboard", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(apiKey ? { "X-Workspace-Api-Key": apiKey } : {}),
        "X-XR-Timestamp": stamp,
        ...(signature === null ? {} : { "X-XR-Signature": signature ?? sign(body, { key, ts: stamp }) }),
      },
      body,
    });
  };
  /** Give a member of `companyId` a note through the real write path. */
  const addNote = async (companyId, title) => {
    const token = makeToken({ companyId, now: Math.floor(clock() / 1000) });
    const res = await app.asUser("/app/notes", token, {
      method: "POST",
      body: JSON.stringify({ title }),
      headers: { "Idempotency-Key": idempotencyKey("privacy") },
    });
    assert.equal(res.status, 201, `seed note: ${JSON.stringify(res.body)}`);
  };
  const exportAs = (companyId, body, { scope = ["org-export"] } = {}) =>
    app.request("/api/v1/org/export", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Workspace-Api-Key": SERVICE_API_KEY,
        "X-Workspace-Token": makeToken({
          companyId,
          scope,
          sub: "admin@example.com",
          now: Math.floor(clock() / 1000),
        }),
      },
      body: JSON.stringify(body),
    });
  return { app, clock, workspace, notify, addNote, exportAs };
}

describe("on by default", () => {
  test("the manifest declares orgExport and orgOffboard", () => {
    const manifest = buildManifest(testConfig());
    assert.equal(manifest.capabilities.orgExport, true);
    assert.equal(manifest.capabilities.orgOffboard, true);
  });

  test("the process refuses to start without a registry signing key", async () => {
    const { parseExampleConfig } = await import("./config.mjs");
    const { TEST_ENV } = await import("./test-support.mjs");
    const env = { ...TEST_ENV };
    delete env.TEAMAPP_SIGNING_KEY;
    const parsed = parseExampleConfig(env);
    assert.equal(parsed.ok, false);
    assert.ok(parsed.issues.some((issue) => issue.startsWith("TEAMAPP_SIGNING_KEY")));
    const reused = parseExampleConfig({ ...TEST_ENV, TEAMAPP_SIGNING_KEY: SERVICE_API_KEY });
    assert.equal(reused.ok, false, "the signing key may not double as the API key");
  });

  test("both examples carry the same privacy.mjs, byte for byte", () => {
    const here = readFileSync(new URL("./privacy.mjs", import.meta.url), "utf8");
    const there = readFileSync(new URL("../sdui-todo/privacy.mjs", import.meta.url), "utf8");
    assert.equal(there, here, "copy examples/embedded-team-app/privacy.mjs to examples/sdui-todo/");
  });
});

describe("POST /api/v1/org/offboard: who may say an organization left", () => {
  test("no key, the key without a signature, a wrong key, or a stale stamp: 401, and nothing queued", async () => {
    const { app, notify } = await setup();
    const notice = uninstallNotice();
    assert.equal((await notify(notice, { apiKey: null })).status, 401, "no API key");
    assert.equal((await notify(notice, { signature: null })).status, 401, "API key, no signature");
    assert.equal(
      (await notify(notice, { key: "someone-elses-signing-key-entirely" })).status,
      401,
      "signed with another key",
    );
    assert.equal(
      (await notify(notice, { ts: String(NOW_SECONDS - 301) })).status,
      401,
      "a stamp more than 5 minutes old",
    );
    assert.equal((await notify(notice, { signature: "v1=zz" })).status, 401, "not hex");
    assert.equal(app.server.offboarding.snapshot().size, 0);
  });

  test("the signature covers the exact bytes: a body changed after signing is refused", async () => {
    const { app } = await setup();
    const signed = JSON.stringify(uninstallNotice());
    const tampered = signed.replace(COMPANY_A, COMPANY_B);
    const res = await app.request("/api/v1/org/offboard", {
      method: "POST",
      headers: {
        "X-Workspace-Api-Key": SERVICE_API_KEY,
        "X-XR-Timestamp": String(NOW_SECONDS),
        "X-XR-Signature": sign(signed),
      },
      body: tampered,
    });
    assert.equal(res.status, 401);
  });

  test("the staged next signing key verifies during a rotation", async () => {
    const config = testConfig({ TEAMAPP_SIGNING_KEY_NEXT: NEXT_SIGNING_KEY });
    const { notify } = await setup({ config });
    assert.equal((await notify(uninstallNotice(), { key: NEXT_SIGNING_KEY })).status, 200);
  });

  test("a signed notice for another service, or of an unknown type, is a 400", async () => {
    const { notify } = await setup();
    assert.equal((await notify(uninstallNotice({ service: "otherapp" }))).status, 400);
    assert.equal((await notify({ ...uninstallNotice(), type: "app.deleted" })).status, 400);
    assert.equal((await notify({ ...uninstallNotice(), extra: true })).status, 400);
  });
});

describe("POST /api/v1/org/offboard: what happens to the data", () => {
  test("delete after the grace period, only that organization, then acknowledge", async () => {
    const { app, clock, workspace, notify, addNote, exportAs } = await setup();
    await addNote(COMPANY_A, "A's plan");
    await addNote(COMPANY_B, "B's plan");

    const notice = uninstallNotice();
    const res = await notify(notice);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data, { received: true });

    // Inside the grace period nothing is deleted and nothing is acknowledged.
    clock.advance(6 * DAY);
    await app.server.offboarding.runDue();
    assert.equal(workspace.calls.length, 0);

    clock.advance(1 * DAY + 1);
    await app.server.offboarding.runDue();

    // A is gone, B is untouched.
    const a = await exportAs(COMPANY_A, { requestId: "r1", orgId: COMPANY_A, cursor: null });
    assert.deepEqual(a.body.data.buckets, []);
    const b = await exportAs(COMPANY_B, { requestId: "r2", orgId: COMPANY_B, cursor: null });
    assert.equal(b.body.data.buckets[0].rows.length, 1);

    // The ack: our own path, our API key, never following a redirect.
    assert.equal(workspace.calls.length, 1);
    const [call] = workspace.calls;
    assert.equal(call.url, `${WORKSPACE_ORIGIN}${ackPath(SLUG, notice.offboardingId)}`);
    assert.equal(call.init.headers["X-Workspace-Api-Key"], SERVICE_API_KEY);
    assert.equal(call.init.redirect, "manual");
    assert.deepEqual(call.body, { outcome: "deleted" });
    assert.equal(app.server.offboarding.snapshot().get(notice.offboardingId).state, "acknowledged");
  });

  test("never later than two days before the deadline, whatever the grace period", async () => {
    const config = testConfig({ TEAMAPP_OFFBOARD_GRACE_HOURS: "504" });
    const { app, clock, notify } = await setup({ config });
    const notice = uninstallNotice({ deadline: new Date(NOW_MS + 10 * DAY).toISOString() });
    await notify(notice);
    clock.advance(8 * DAY);
    await app.server.offboarding.runDue();
    assert.equal(app.server.offboarding.snapshot().get(notice.offboardingId).state, "acknowledged");
  });

  test("a retried notice is a no-op", async () => {
    const { app, notify } = await setup();
    const notice = uninstallNotice();
    await notify(notice);
    const again = await notify(notice);
    assert.equal(again.status, 200);
    assert.equal(again.body.data.replay, true);
    assert.equal(app.server.offboarding.snapshot().size, 1);
  });

  test("a reinstall inside the grace period calls the deletion off", async () => {
    const { app, clock, workspace, notify, addNote, exportAs } = await setup();
    await addNote(COMPANY_A, "keep me");
    const notice = uninstallNotice();
    await notify(notice);
    clock.advance(DAY);
    const cancelled = await notify(cancelNotice(notice.offboardingId));
    assert.equal(cancelled.status, 200);
    clock.advance(30 * DAY);
    await app.server.offboarding.runDue();
    assert.equal(workspace.calls.length, 0, "nothing deleted, so nothing to acknowledge");
    const a = await exportAs(COMPANY_A, { requestId: "r3", orgId: COMPANY_A, cursor: null });
    assert.equal(a.body.data.buckets[0].rows[0].title, "keep me");
  });

  test("a cancellation that overtakes its notice still wins", async () => {
    const { app, clock, notify } = await setup();
    const notice = uninstallNotice();
    assert.equal((await notify(cancelNotice(notice.offboardingId))).status, 200);
    assert.equal((await notify(notice)).status, 200);
    clock.advance(30 * DAY);
    await app.server.offboarding.runDue();
    assert.equal(app.server.offboarding.snapshot().get(notice.offboardingId).state, "cancelled");
  });

  test("an ack the workspace could not take is retried; a cancelled one is recorded", async () => {
    let plan = () => ({ status: 503 });
    const { app, clock, workspace, notify } = await setup({ answer: (n) => plan(n) });
    const notice = uninstallNotice();
    await notify(notice);
    clock.advance(8 * DAY);
    await app.server.offboarding.runDue();
    assert.equal(workspace.calls.length, 1);
    assert.equal(app.server.offboarding.snapshot().get(notice.offboardingId).state, "deleted");

    // Not again before the retry is due.
    await app.server.offboarding.runDue();
    assert.equal(workspace.calls.length, 1);

    plan = () => ({ status: 409, body: { error: { code: "OFFBOARDING_CANCELLED" } } });
    clock.advance(60_000);
    await app.server.offboarding.runDue();
    assert.equal(workspace.calls.length, 2);
    assert.equal(
      app.server.offboarding.snapshot().get(notice.offboardingId).state,
      "cancelled_after_delete",
    );
  });
});

describe("POST /api/v1/org/export", () => {
  test("A's export token gets A's notes in the §6.5.1 shape, and nothing of B's", async () => {
    const { addNote, exportAs } = await setup();
    await addNote(COMPANY_A, "A one");
    await addNote(COMPANY_B, "B one");
    const res = await exportAs(COMPANY_A, { requestId: "req-1", orgId: COMPANY_A, cursor: null });
    assert.equal(res.status, 200);
    const data = res.body.data;
    assert.equal(data.service, SLUG);
    assert.equal(data.complete, true);
    assert.equal(data.nextCursor, null);
    assert.ok(Number.isFinite(Date.parse(data.generatedAt)));
    assert.equal(data.buckets.length, 1);
    assert.equal(data.buckets[0].key, "team-notes");
    assert.equal(data.buckets[0].count, 1);
    assert.deepEqual(
      data.buckets[0].rows.map((row) => row.title),
      ["A one"],
    );
    assert.ok(!JSON.stringify(data).includes("B one"));
  });

  test("B's token for A's organization is a 403; no identity is a 401; wrong scope is a 403", async () => {
    const { app, exportAs } = await setup();
    const forA = { requestId: "req-2", orgId: COMPANY_A, cursor: null };
    assert.equal((await exportAs(COMPANY_B, forA)).status, 403);
    assert.equal((await exportAs(COMPANY_A, forA, { scope: ["read"] })).status, 403);
    const anonymous = await app.request("/api/v1/org/export", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(forA),
    });
    assert.equal(anonymous.status, 401);
    const keyOnly = await app.request("/api/v1/org/export", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Workspace-Api-Key": SERVICE_API_KEY },
      body: JSON.stringify(forA),
    });
    assert.equal(keyOnly.status, 401);
  });

  test("an unknown organization is 200 with no buckets; a strange body or cursor is a 400", async () => {
    const { exportAs } = await setup();
    const empty = await exportAs(COMPANY_A, { requestId: "req-3", orgId: COMPANY_A, cursor: null });
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.data.buckets, []);
    assert.equal(
      (await exportAs(COMPANY_A, { requestId: "r", orgId: COMPANY_A, cursor: null, x: 1 })).status,
      400,
    );
    assert.equal(
      (await exportAs(COMPANY_A, { requestId: "r", orgId: COMPANY_A, cursor: "../etc" })).status,
      400,
    );
  });

  test("an export token opens nothing else", async () => {
    const { app } = await setup();
    const token = makeToken({ companyId: COMPANY_A, scope: ["org-export"] });
    assert.equal((await app.asProxy("/api/v1/resources", token)).status, 403);
    assert.equal((await app.asProxy("/api/v1/search?q=plan", token)).status, 403);
    assert.equal((await app.asUser("/app/notes", token)).status, 403);
  });

  test("pages advance and cover every row exactly once", () => {
    const rows = Array.from({ length: 7 }, (_, i) => ({ i }));
    const buckets = [
      { key: "a", label: "A", rows: rows.slice(0, 3) },
      { key: "b", label: "B", rows: rows.slice(3) },
    ];
    const seen = [];
    let cursor = null;
    let pages = 0;
    do {
      const page = exportPage({ service: SLUG, buckets, cursor, pageRows: 2 });
      for (const bucket of page.buckets) seen.push(...bucket.rows.map((row) => row.i));
      assert.notEqual(page.nextCursor, cursor, "the cursor must advance");
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor !== null);
    assert.deepEqual(seen, [0, 1, 2, 3, 4, 5, 6]);
    assert.equal(pages, 4);
    assert.equal(exportPage({ service: SLUG, buckets, cursor: "p99" }), null);
  });
});

describe("privacy.mjs, unit", () => {
  test("verifies the workspace's own known answer", () => {
    // A fixed vector: key, timestamp and body in, the hex the workspace's
    // `signEventPayload` produces out. If this fails, the scheme drifted.
    const body = '{"type":"app.uninstalled"}';
    const header = `v1=${createHmac("sha256", "k".repeat(32)).update(`1790000000.${body}`).digest("hex")}`;
    assert.deepEqual(
      verifyNoticeSignature({
        secrets: ["k".repeat(32)],
        signatureHeader: header,
        timestampHeader: "1790000000",
        rawBody: body,
        nowSeconds: 1790000000,
      }),
      { ok: true },
    );
    assert.equal(
      verifyNoticeSignature({
        secrets: ["k".repeat(32)],
        signatureHeader: header,
        timestampHeader: "1790000000.0",
        rawBody: body,
        nowSeconds: 1790000000,
      }).ok,
      false,
      "the MAC covers the raw timestamp header, not the number",
    );
  });

  test("both notice types parse; nothing else does", () => {
    assert.equal(parseOffboardNotice(uninstallNotice()).ok, true);
    assert.equal(parseOffboardNotice(cancelNotice("off_1")).ok, true);
    assert.equal(parseOffboardNotice(null).ok, false);
    assert.equal(parseOffboardNotice({ type: "offboarding.cancelled" }).ok, false);
    assert.equal(parseOffboardNotice(uninstallNotice({ ackPath: "https://evil.test/ack" })).ok, false);
  });
});
