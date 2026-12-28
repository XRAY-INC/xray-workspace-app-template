/**
 * The page's half of the direct path: get the member's XRAY Workspace token
 * from the frame, keep it in memory, renew it, and send it to this app's own
 * server only.
 *
 *   import { createWorkspaceSession } from "./workspace-session.mjs";
 *   const session = createWorkspaceSession({ workspaceOrigin: "https://workspace.xray.tech" });
 *   session.start();
 *   const response = await session.api("/api/app/orders");
 *
 * The rules, all of them here so the app's own code never touches the token:
 *
 *   · Announce `xray:embed:ready` to `window.parent`, targeted at the exact
 *     Workspace origin, never "*".
 *   · Accept a token ONLY through the kit's `acceptTokenMessage`, with the
 *     origin pinned to the configured Workspace origin AND the sender required
 *     to be `window.parent`. Either check alone is bypassable.
 *   · The token lives in one variable in this closure. Never the URL,
 *     localStorage, sessionStorage, a cookie, a data attribute or a log.
 *   · It goes to this app's own server only, as `Authorization: Bearer`, on a
 *     same origin path. `api()` refuses an absolute URL.
 *   · There is no refresh endpoint: announcing `ready` again IS the renewal.
 *     Re-announce shortly before the token expires and on a 401
 *     `TOKEN_EXPIRED`, and stop after a bounded number of attempts.
 *
 * The same file runs in a browser and, for the tests, in Node with a fake
 * window. It imports only the kit's protocol module.
 */
import { acceptTokenMessage, readyMessage } from "./workspace-kit/protocol.mjs";

/** Re-announce this long before the token expires. */
export const RENEW_LEAD_MS = 20_000;
/** How long to wait for a token after announcing. */
export const HANDSHAKE_TIMEOUT_MS = 8_000;
/** Announcements in a row without a usable token before giving up. */
export const MAX_ATTEMPTS = 3;
/** The Workspace's ceiling on a token's lifetime. */
const MAX_LIFETIME_SECONDS = 300;

/** The lifetime the token claims (exp - iat), in seconds. Used for timing only, never for trust. */
function lifetimeSeconds(token) {
  try {
    const payload = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const claims = JSON.parse(atob(payload.padEnd(Math.ceil(payload.length / 4) * 4, "=")));
    const lifetime = claims.exp - claims.iat;
    if (Number.isSafeInteger(lifetime) && lifetime > 0) return Math.min(lifetime, MAX_LIFETIME_SECONDS);
  } catch {
    // Unreadable: renew early rather than late.
  }
  return 60;
}

function exactHttpsOrigin(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value;
  } catch {
    return false;
  }
}

/**
 * @param {{
 *   workspaceOrigin: string,                 // exactly "https://workspace.xray.tech"
 *   window?: Window,                         // injectable for tests
 *   fetchImpl?: typeof fetch,
 *   setTimer?: typeof setTimeout,
 *   clearTimer?: typeof clearTimeout,
 *   renewLeadMs?: number,
 *   handshakeTimeoutMs?: number,
 *   maxAttempts?: number,
 *   onChange?: (state: "starting" | "signed_in" | "renewing" | "ended" | "not_framed") => void,
 * }} options
 */
export function createWorkspaceSession(options) {
  const {
    workspaceOrigin,
    window: win = globalThis.window,
    fetchImpl = (...args) => globalThis.fetch(...args),
    setTimer = (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimer = (id) => globalThis.clearTimeout(id),
    renewLeadMs = RENEW_LEAD_MS,
    handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS,
    maxAttempts = MAX_ATTEMPTS,
    onChange = () => {},
  } = options ?? {};
  if (!exactHttpsOrigin(workspaceOrigin)) {
    throw new Error("workspace session: workspaceOrigin must be exactly an https origin, like https://workspace.xray.tech");
  }
  if (!win || typeof win.addEventListener !== "function") throw new Error("workspace session: needs a window");

  /** The credential. This closure, nothing else. */
  let token = null;
  /** The token the server just refused, so the host cannot hand it straight back. */
  let refused = null;
  let state = "starting";
  let attempts = 0;
  let renewTimer = null;
  let handshakeTimer = null;
  let waiters = [];

  const setState = (next) => {
    if (state === next) return;
    state = next;
    try {
      onChange(next);
    } catch {
      // The app's listener never changes the session.
    }
  };

  const settleWaiters = () => {
    const pending = waiters;
    waiters = [];
    for (const waiter of pending) waiter(token);
  };

  function end() {
    clearTimer(renewTimer);
    clearTimer(handshakeTimer);
    token = null;
    setState("ended");
    settleWaiters();
  }

  /** Ask the Workspace for a (new) token. Bounded: after `maxAttempts` in a row, stop. */
  function announce() {
    if (state === "ended" || state === "not_framed") return;
    if (attempts >= maxAttempts) return end();
    attempts += 1;
    win.parent.postMessage(readyMessage(), workspaceOrigin);
    clearTimer(handshakeTimer);
    handshakeTimer = setTimer(announce, handshakeTimeoutMs);
  }

  function onMessage(event) {
    const accepted = acceptTokenMessage(event, {
      expectedOrigin: workspaceOrigin,
      parentWindow: win.parent,
      selfWindow: win,
    });
    if (!accepted.ok) return;
    if (state === "ended" || accepted.token === refused) return;
    token = accepted.token;
    attempts = 0;
    clearTimer(handshakeTimer);
    clearTimer(renewTimer);
    const lead = Math.min(renewLeadMs, lifetimeSeconds(token) * 500);
    renewTimer = setTimer(renew, Math.max(lifetimeSeconds(token) * 1000 - lead, 1_000));
    setState("signed_in");
    settleWaiters();
  }

  function renew() {
    if (state === "ended" || state === "not_framed") return;
    setState("renewing");
    announce();
  }

  /** Resolves with the current token, or null once the session has ended. */
  function current() {
    if (token) return Promise.resolve(token);
    if (state === "ended" || state === "not_framed") return Promise.resolve(null);
    return new Promise((resolve) => waiters.push(resolve));
  }

  async function send(path, init, bearer) {
    return fetchImpl(path, {
      ...init,
      credentials: "omit",
      headers: { ...(init.headers ?? {}), authorization: `Bearer ${bearer}` },
    });
  }

  async function expired(response) {
    if (response.status !== 401) return false;
    try {
      const body = await response.clone().json();
      return body?.error?.code === "TOKEN_EXPIRED";
    } catch {
      return false;
    }
  }

  return Object.freeze({
    /**
     * Listen, then announce. Outside a frame there is no Workspace to ask.
     * Starting again after `stop()` works: React's StrictMode does exactly that.
     */
    start() {
      if (state === "ended") {
        attempts = 0;
        setState("starting");
      }
      if (!win.parent || win.parent === win) {
        setState("not_framed");
        settleWaiters();
        return;
      }
      win.addEventListener("message", onMessage);
      announce();
    },

    stop() {
      win.removeEventListener("message", onMessage);
      end();
    },

    get state() {
      return state;
    },

    /** Whether a token is held. Never the token itself. */
    get signedIn() {
      return token !== null;
    },

    /**
     * Call this app's own server with the member's token. Same origin paths
     * only. On a 401 TOKEN_EXPIRED, renews once and retries once.
     *
     * @param {string} path  e.g. "/api/app/orders"
     * @param {RequestInit} [init]
     */
    async api(path, init = {}) {
      if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || path.includes("\\")) {
        throw new Error("workspace session: api() takes a same origin path like /api/app/orders");
      }
      const bearer = await current();
      if (!bearer) throw new Error("workspace session: not signed in; re-open this app from the workspace");
      const response = await send(path, init, bearer);
      if (!(await expired(response))) return response;
      // Several calls can fail on the same token at once: only the first asks for a new one.
      if (token === bearer) {
        refused = bearer;
        token = null;
        renew();
      }
      const fresh = await current();
      if (!fresh) return response;
      return send(path, init, fresh);
    },
  });
}
