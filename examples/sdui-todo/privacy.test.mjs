/**
 * sdui-todo: organization export and app offboarding, on by default.
 * The queue and the signature are unit-tested once, in
 * examples/embedded-team-app/privacy.test.mjs (the same privacy.mjs); this
 * file proves THIS app's wiring: its gate, its per-person data, its grants.
 */
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import { ackPath } from "./privacy.mjs";
import { createApp, manifest, mintTestToken } from "./server.mjs";

const SLUG = "sduitodo";
const EMBED_KEY = "xre_fixture_test_key";
const API_KEY = "xrk_fixture_test_key";
const SIGNING_KEY = "xrs_fixture_test_signing_key";
const ORIGIN = "https://workspace.xray.tech";
const DAY = 24 * 60 * 60_000;

let clock = Date.now();
const acks = [];
const fetchImpl = async (url, init) => {
  acks.push({ url: String(url), body: JSON.parse(init.body), headers: init.headers });
  return new Response("{}", { status: 200 });
};

let server;
let base;
let unsigned;
let unsignedBase;
before(async () => {
  const shared = { slug: SLUG, embedKey: EMBED_KEY, apiKey: API_KEY, workspaceOrigin: ORIGIN, fetchImpl, now: () => clock };
  server = createApp({ ...shared, signingKeys: [SIGNING_KEY] });
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  unsigned = createApp({ ...shared, signingKeys: [] });
  await new Promise((resolve) => unsigned.listen(0, resolve));
  unsignedBase = `http://127.0.0.1:${unsigned.address().port}`;
});
after(() => {
  for (const s of [server, unsigned]) {
    s.closeAllConnections();
    s.close();
  }
});

const person = (tag) => `${tag}.${randomUUID().slice(0, 8)}@example.com`;
const tokenFor = (email, companyId, scope = ["read"]) =>
  mintTestToken(EMBED_KEY, { sub: email, companyId, scope, now: Math.floor(clock / 1000) });

/** First use seeds three to-dos and records which organization it came from. */
const use = (email, companyId) =>
  fetch(`${base}/api/v1/resources`, {
    headers: { "X-Workspace-Api-Key": API_KEY, "X-Workspace-Token": tokenFor(email, companyId) },
  });

const exportFor = (companyId, orgId, scope = ["org-export"]) =>
  fetch(`${base}/api/v1/org/export`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Workspace-Api-Key": API_KEY,
      "X-Workspace-Token": tokenFor("admin@example.com", companyId, scope),
    },
    body: JSON.stringify({ requestId: randomUUID(), orgId, cursor: null }),
  });

function notify(at, notice, { signed = true } = {}) {
  const body = JSON.stringify(notice);
  const ts = String(Math.floor(clock / 1000));
  return fetch(`${at}/api/v1/org/offboard`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Workspace-Api-Key": API_KEY,
      "X-XR-Timestamp": ts,
      ...(signed
        ? { "X-XR-Signature": `v1=${createHmac("sha256", SIGNING_KEY).update(`${ts}.${body}`).digest("hex")}` }
        : {}),
    },
    body,
  });
}

function uninstall(orgId) {
  const offboardingId = `off_${randomUUID().slice(0, 12)}`;
  return {
    type: "app.uninstalled",
    offboardingId,
    service: SLUG,
    orgId,
    uninstalledAt: new Date(clock).toISOString(),
    deadline: new Date(clock + 30 * DAY).toISOString(),
    ackPath: ackPath(SLUG, offboardingId),
  };
}

describe("sdui-todo privacy, on by default", () => {
  test("the manifest declares both, and asks for the organization it needs", () => {
    assert.equal(manifest.capabilities.orgExport, true);
    assert.equal(manifest.capabilities.orgOffboard, true);
    assert.equal(manifest.requestedGrants.identity.companyId, true);
  });

  test("an unsigned notice is refused; with no signing key configured it is a retryable 503", async () => {
    assert.equal((await notify(base, uninstall("org_unsigned01"), { signed: false })).status, 401);
    assert.equal((await notify(unsignedBase, uninstall("org_unsigned01"))).status, 503);
  });

  test("export is the organization's members' to-dos, and only for that organization's token", async () => {
    const a = person("ana");
    const b = person("ben");
    await use(a, "org_exporta001");
    await use(b, "org_exportb001");
    const res = await exportFor("org_exporta001", "org_exporta001");
    assert.equal(res.status, 200);
    const { data } = await res.json();
    assert.equal(data.buckets[0].key, "todos");
    assert.ok(data.buckets[0].rows.every((row) => row.owner === a));
    assert.equal((await exportFor("org_exportb001", "org_exporta001")).status, 403);
    assert.equal((await exportFor("org_exporta001", "org_exporta001", ["read"])).status, 403);
    const asRead = await fetch(`${base}/api/v1/resources`, {
      headers: {
        "X-Workspace-Api-Key": API_KEY,
        "X-Workspace-Token": tokenFor(a, "org_exporta001", ["org-export"]),
      },
    });
    assert.equal(asRead.status, 403, "an export token opens nothing else");
  });

  test("offboarding deletes the organization's people after the grace period, keeps a shared person's list, and acks", async () => {
    const only = person("only");
    const shared = person("shared");
    const other = person("other");
    await use(only, "org_leaving001");
    await use(shared, "org_leaving001");
    await use(shared, "org_staying01");
    await use(other, "org_staying01");

    const notice = uninstall("org_leaving001");
    assert.equal((await notify(base, notice)).status, 200);
    clock += 8 * DAY;
    await server.offboarding.runDue();

    const leaving = await (await exportFor("org_leaving001", "org_leaving001")).json();
    assert.deepEqual(leaving.data.buckets, [], "nothing left for the organization that left");
    const staying = await (await exportFor("org_staying01", "org_staying01")).json();
    const owners = new Set(staying.data.buckets[0].rows.map((row) => row.owner));
    assert.ok(owners.has(shared) && owners.has(other), "the other organization's people keep theirs");

    const ack = acks.find((call) => call.url.endsWith(ackPath(SLUG, notice.offboardingId)));
    assert.ok(ack, "acknowledged");
    assert.equal(ack.body.outcome, "deleted");
    assert.match(ack.body.note, /1 people also use this app/);
    assert.equal(ack.headers["X-Workspace-Api-Key"], API_KEY);
  });
});
