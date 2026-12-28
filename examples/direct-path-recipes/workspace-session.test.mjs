/**
 * The page's handshake client (`lovable/src/workspace-session.mjs`), in Node
 * with a fake window: a real `EventTarget`, real `MessageEvent`s, and real
 * `MessagePort`s standing in for the parent and a sibling window (Node's
 * `MessageEvent` only takes a port as its `source`).
 *
 *   node --test examples/direct-path-recipes/workspace-session.test.mjs
 *
 * Two of these tests exist to fail when a check is removed:
 *
 *   · "a token from any other origin is ignored"  fails if the origin pin goes
 *   · "a token from a window other than the parent is ignored"  fails if the
 *     `event.source === window.parent` check goes
 *
 * The PR that added them records the mutation run: each check removed, the
 * test watched failing, the check restored.
 */
import assert from "node:assert/strict";
import { MessageChannel } from "node:worker_threads";
import { after, describe, test } from "node:test";

import { MAX_ATTEMPTS, createWorkspaceSession } from "./lovable/src/workspace-session.mjs";
import { EMBED_MESSAGE } from "./lovable/src/workspace-kit/protocol.mjs";
import { SLUG, WORKSPACE, mintToken } from "./test-support.mjs";

const ports = [];
after(() => {
  for (const port of ports) port.close();
});

/** A window-like port whose postMessage records instead of sending. */
function fakeWindowPort() {
  const { port1, port2 } = new MessageChannel();
  ports.push(port1, port2);
  port1.unref?.();
  port2.unref?.();
  const sent = [];
  Object.defineProperty(port1, "postMessage", { value: (message, targetOrigin) => sent.push({ message, targetOrigin }) });
  port1.sent = sent;
  return port1;
}

/** A browser page inside the Workspace frame, as far as the session can tell. */
function fakeFrame({ framed = true } = {}) {
  const win = new EventTarget();
  win.parent = framed ? fakeWindowPort() : win;
  // Places a token must never go. Each records any write.
  const writes = [];
  const storage = (name) => ({
    setItem: (k) => writes.push(`${name}.setItem(${k})`),
    getItem: () => null,
    removeItem: () => {},
  });
  win.localStorage = storage("localStorage");
  win.sessionStorage = storage("sessionStorage");
  win.document = {};
  Object.defineProperty(win.document, "cookie", { set: (v) => writes.push(`cookie=${v}`), get: () => "" });
  win.location = { href: "https://orders.example.test/?theme=dark" };
  win.writes = writes;
  return win;
}

/** Timers the test fires by hand: no waiting, no real time. */
function manualTimers() {
  const pending = new Map();
  let next = 1;
  return {
    setTimer: (fn, ms) => {
      const id = next++;
      pending.set(id, { fn, ms });
      return id;
    },
    clearTimer: (id) => pending.delete(id),
    /** Fire the earliest pending timer; returns its delay. */
    fire() {
      const [id, timer] = [...pending.entries()].sort((a, b) => a[1].ms - b[1].ms)[0] ?? [];
      if (!timer) return null;
      pending.delete(id);
      timer.fn();
      return timer.ms;
    },
    get delays() {
      return [...pending.values()].map((t) => t.ms);
    },
  };
}

function tokenMessage(win, token, { origin = WORKSPACE, source = win.parent } = {}) {
  win.dispatchEvent(new MessageEvent("message", { data: { type: EMBED_MESSAGE.token, token }, origin, source }));
}

function recordingFetch() {
  const fn = async (path, init) => {
    fn.calls.push({ path, init });
    return fn.answer(path, init);
  };
  fn.calls = [];
  fn.answer = () => new Response(JSON.stringify({ data: { ok: true } }), { status: 200 });
  return fn;
}

function session(win, extra = {}) {
  const timers = manualTimers();
  const fetchImpl = recordingFetch();
  const states = [];
  const s = createWorkspaceSession({
    workspaceOrigin: WORKSPACE,
    window: win,
    fetchImpl,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    onChange: (state) => states.push(state),
    ...extra,
  });
  return { s, timers, fetchImpl, states };
}

const token = (options = {}) => mintToken({ aud: SLUG, ...options });

describe("the handshake", () => {
  test("announces ready to the parent, targeted at the exact Workspace origin, never *", () => {
    const win = fakeFrame();
    const { s } = session(win);
    s.start();
    assert.deepEqual(win.parent.sent, [{ message: { type: EMBED_MESSAGE.ready }, targetOrigin: WORKSPACE }]);
  });

  test("a token from the Workspace origin AND the parent window is accepted and sent as a bearer header", async () => {
    const win = fakeFrame();
    const { s, fetchImpl } = session(win);
    s.start();
    const minted = token();
    tokenMessage(win, minted);
    assert.equal(s.state, "signed_in");
    await s.api("/api/app/orders");
    assert.equal(fetchImpl.calls.length, 1);
    assert.equal(fetchImpl.calls[0].path, "/api/app/orders");
    assert.equal(fetchImpl.calls[0].init.headers.authorization, `Bearer ${minted}`);
    assert.equal(fetchImpl.calls[0].init.credentials, "omit");
  });

  test("a token from any other origin is ignored (the origin pin)", async () => {
    const win = fakeFrame();
    const { s, fetchImpl } = session(win);
    s.start();
    // The real parent window, but a different origin: a page that framed us
    // from somewhere else, or the Workspace origin spelled differently.
    for (const origin of ["https://evil.example.test", "https://workspace.xray.tech.evil.example.test", "http://workspace.xray.tech", "null"]) {
      tokenMessage(win, token({ sub: "attacker@example.test" }), { origin });
    }
    assert.equal(s.signedIn, false, "a token from another origin was accepted");
    assert.equal(s.state, "starting");
    // The real one still works afterwards.
    const real = token();
    tokenMessage(win, real);
    await s.api("/api/app/me");
    assert.equal(fetchImpl.calls[0].init.headers.authorization, `Bearer ${real}`);
  });

  test("a token from a window other than the parent is ignored (the source check)", async () => {
    const win = fakeFrame();
    const sibling = fakeWindowPort();
    const { s, fetchImpl } = session(win);
    s.start();
    // The right origin, but sent by another window at that origin: a popup or
    // a sibling frame the Workspace opened, not the frame host.
    tokenMessage(win, token({ sub: "attacker@example.test" }), { source: sibling });
    tokenMessage(win, token({ sub: "attacker@example.test" }), { source: null });
    assert.equal(s.signedIn, false, "a token from a window other than the parent was accepted");
    const real = token();
    tokenMessage(win, real);
    await s.api("/api/app/me");
    assert.equal(fetchImpl.calls[0].init.headers.authorization, `Bearer ${real}`);
  });

  test("a malformed message, a wrong type, or an oversized token is ignored", () => {
    const win = fakeFrame();
    const { s } = session(win);
    s.start();
    for (const data of [null, "token", { type: EMBED_MESSAGE.ready, token: token() }, { type: EMBED_MESSAGE.token, token: "not a jwt" }, { type: EMBED_MESSAGE.token, token: `a.${"b".repeat(5000)}.c` }]) {
      win.dispatchEvent(new MessageEvent("message", { data, origin: WORKSPACE, source: win.parent }));
    }
    assert.equal(s.signedIn, false);
  });

  test("outside a frame there is no Workspace to ask: nothing is announced", async () => {
    const win = fakeFrame({ framed: false });
    const { s, fetchImpl } = session(win);
    s.start();
    assert.equal(s.state, "not_framed");
    await assert.rejects(s.api("/api/app/orders"), /not signed in/);
    assert.equal(fetchImpl.calls.length, 0);
  });

  test("the Workspace origin must be exact", () => {
    for (const workspaceOrigin of ["*", "http://workspace.xray.tech", "https://workspace.xray.tech/", "workspace.xray.tech", ""]) {
      assert.throws(() => createWorkspaceSession({ workspaceOrigin, window: fakeFrame() }), /exactly an https origin/);
    }
  });
});

describe("the token stays in memory and goes to this app's server only", () => {
  test("nothing is written to storage, cookies or the URL", async () => {
    const win = fakeFrame();
    const { s } = session(win);
    s.start();
    tokenMessage(win, token());
    await s.api("/api/app/orders");
    assert.deepEqual(win.writes, []);
    assert.equal(win.location.href, "https://orders.example.test/?theme=dark");
  });

  test("api() refuses anything but a same origin path, so the token cannot be sent elsewhere", async () => {
    const win = fakeFrame();
    const { s, fetchImpl } = session(win);
    s.start();
    tokenMessage(win, token());
    for (const path of ["https://elsewhere.example.test/api", "//elsewhere.example.test/api", "api/app/orders", "/\\elsewhere.example.test"]) {
      await assert.rejects(s.api(path), /same origin path/, path);
    }
    assert.equal(fetchImpl.calls.length, 0);
  });

  test("the session never exposes the token", () => {
    const win = fakeFrame();
    const { s } = session(win);
    s.start();
    const minted = token();
    tokenMessage(win, minted);
    assert.ok(!JSON.stringify(s).includes(minted));
    assert.ok(!Object.values(s).some((value) => value === minted));
  });
});

describe("renewal: ask again before expiry, bounded", () => {
  test("re-announces 20 seconds before a 300 second token expires, and uses the new token", async () => {
    const win = fakeFrame();
    const { s, timers, fetchImpl } = session(win);
    s.start();
    tokenMessage(win, token({ ttlSeconds: 300 }));
    assert.deepEqual(timers.delays, [280_000]);
    timers.fire();
    assert.equal(win.parent.sent.length, 2, "re-announced");
    assert.equal(s.state, "renewing");
    const fresh = token({ ttlSeconds: 300 });
    tokenMessage(win, fresh);
    assert.equal(s.state, "signed_in");
    await s.api("/api/app/orders");
    assert.equal(fetchImpl.calls[0].init.headers.authorization, `Bearer ${fresh}`);
  });

  test(`stops after ${MAX_ATTEMPTS} announcements with no answer, and says the session ended`, async () => {
    const win = fakeFrame();
    const { s, timers, states } = session(win);
    s.start();
    for (let i = 0; i < 10; i += 1) timers.fire();
    assert.equal(win.parent.sent.length, MAX_ATTEMPTS);
    assert.equal(s.state, "ended");
    assert.deepEqual(states, ["ended"]);
    await assert.rejects(s.api("/api/app/orders"), /re-open this app/);
  });

  test("a 401 TOKEN_EXPIRED renews once and retries once with the new token", async () => {
    const win = fakeFrame();
    const { s, fetchImpl } = session(win);
    s.start();
    const old = token();
    tokenMessage(win, old);
    fetchImpl.answer = (path, init) =>
      init.headers.authorization === `Bearer ${old}`
        ? new Response(JSON.stringify({ error: { code: "TOKEN_EXPIRED", message: "expired" } }), { status: 401 })
        : new Response(JSON.stringify({ data: { ok: true } }), { status: 200 });
    const pending = s.api("/api/app/orders");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(win.parent.sent.length, 2, "re-announced after the 401");
    // The host handing back the token the server just refused is ignored.
    tokenMessage(win, old);
    const fresh = token();
    tokenMessage(win, fresh);
    const response = await pending;
    assert.equal(response.status, 200);
    assert.deepEqual(
      fetchImpl.calls.map((c) => c.init.headers.authorization),
      [`Bearer ${old}`, `Bearer ${fresh}`],
    );
  });

  test("a 401 for any other reason is returned as is, with no renewal", async () => {
    const win = fakeFrame();
    const { s, fetchImpl } = session(win);
    s.start();
    tokenMessage(win, token());
    fetchImpl.answer = () => new Response(JSON.stringify({ error: { code: "UNAUTHENTICATED", message: "no" } }), { status: 401 });
    const response = await s.api("/api/app/orders");
    assert.equal(response.status, 401);
    assert.equal(win.parent.sent.length, 1);
    assert.equal(fetchImpl.calls.length, 1);
  });

  test("five calls refused at once ask for one new token, and all five are retried with it", async () => {
    const win = fakeFrame();
    const { s, fetchImpl } = session(win);
    s.start();
    const old = token();
    tokenMessage(win, old);
    fetchImpl.answer = (path, init) =>
      init.headers.authorization === `Bearer ${old}`
        ? new Response(JSON.stringify({ error: { code: "TOKEN_EXPIRED", message: "expired" } }), { status: 401 })
        : new Response(JSON.stringify({ data: { ok: true } }), { status: 200 });
    const pending = Promise.all(Array.from({ length: 5 }, () => s.api("/api/app/orders")));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(s.state, "renewing", "a page that loads five things at once lost its session");
    assert.equal(win.parent.sent.length, 2, "asked once at the start and once to renew");
    tokenMessage(win, token());
    assert.deepEqual((await pending).map((r) => r.status), [200, 200, 200, 200, 200]);
  });

  test("start, stop, start (React's StrictMode) signs in", async () => {
    const win = fakeFrame();
    const { s } = session(win);
    s.start();
    s.stop();
    s.start();
    tokenMessage(win, token());
    assert.equal(s.state, "signed_in");
    assert.equal((await s.api("/api/app/orders")).status, 200);
  });

  test("stop() forgets the token and stops listening", async () => {
    const win = fakeFrame();
    const { s } = session(win);
    s.start();
    tokenMessage(win, token());
    s.stop();
    assert.equal(s.signedIn, false);
    tokenMessage(win, token());
    assert.equal(s.signedIn, false);
  });
});
