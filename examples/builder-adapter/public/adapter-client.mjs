/**
 * The adapter page, in the browser.
 *
 * 1. Announce `ready` to the Workspace and accept its token only from the
 *    exact Workspace origin and the parent window (the shared protocol.mjs
 *    rule, unchanged).
 * 2. Send the token to the adapter's own backend, once, as a Bearer header.
 * 3. Frame the one time launch URL the backend returns.
 * 4. Offer "Open in a new window": the same launch, with a FRESH token and a
 *    FRESH link, in a top level window (via the hand-off page,
 *    window-client.mjs, so the builder's page never gets window.opener). That is the fallback when the
 *    builder's session cookie is refused inside a frame (third party cookies
 *    blocked: Safari, Chrome with blocking on, phones' web views), because in
 *    a top level window the builder's cookie is first party.
 *
 * The token stays in this module's memory. It is never put in a URL, in
 * storage, in a cookie or in the console, and it is never given to the
 * builder's frame or window.
 */
import { acceptTokenMessage, readyMessage } from "./protocol.mjs";

const workspaceOrigin = document.querySelector('meta[name="xray-workspace-origin"]')?.content ?? "";
const status = document.getElementById("status");
const frame = document.getElementById("app");
const fallback = document.getElementById("fallback");
const openWindow = document.getElementById("open-window");

const TOKEN_WAIT_MS = 10_000;
const RETRY = "Re-open it from the workspace to try again.";

/** What the member reads for each refusal the backend can give (adapter.mjs `launch`). */
const MESSAGES = {
  UNAUTHENTICATED: `Your workspace sign in wasn’t accepted. ${RETRY}`,
  TOKEN_EXPIRED: `Your workspace sign in expired. ${RETRY}`,
  NOT_AUTHORIZED: "You don’t have access to this app. Ask an organization admin.",
  TENANT_NOT_ELIGIBLE: "This app isn’t available to this organization.",
  AUTHORIZATION_UNAVAILABLE: "We couldn’t confirm your access just now. Re-open the app in a moment to try again.",
  RATE_LIMITED: "Too many sign ins to this app just now. Try again in a minute.",
  ORG_NOT_ALLOWED: "This app is set up for a different organization. Open it from the organization it was installed for.",
  ACCESS_PENDING_IN_APP: "Your access to this app is waiting for approval in the app.",
  ROLE_CHANGE_PENDING: "Your role changed and the app hasn’t been updated yet. Ask an organization admin.",
  BUILDER_MISCONFIGURED: "This app isn’t set up to sign people in yet. Ask an organization admin.",
};
const GENERIC = `This app couldn’t sign you in. ${RETRY}`;

let framed = false;
/** Resolvers waiting for the next token the workspace sends (re-announce). */
const waiting = [];

function show(text) {
  status.textContent = text;
  status.hidden = false;
}

/** POST the token to the adapter's own backend. Returns { url } or { message }. */
async function requestLaunch(token) {
  let response;
  try {
    response = await fetch("/adapter/launch", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      credentials: "omit",
      cache: "no-store",
    });
  } catch {
    return { message: `We couldn’t reach this app. ${RETRY}` };
  }
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok) return { message: MESSAGES[body?.error?.code] ?? GENERIC };
  const url = body?.data?.launchUrl;
  // The backend already pinned the link to the builder's origin, and the
  // page's CSP (frame-src) allows nothing else; a missing link is a failure.
  return typeof url === "string" ? { url } : { message: GENERIC };
}

/** Ask the workspace for a fresh token: re-announce `ready` and wait for the answer. */
function freshToken() {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const index = waiting.indexOf(done);
      if (index >= 0) waiting.splice(index, 1);
      resolve(null);
    }, TOKEN_WAIT_MS);
    function done(token) {
      clearTimeout(timer);
      resolve(token);
    }
    waiting.push(done);
    window.parent.postMessage(readyMessage(), workspaceOrigin);
  });
}

async function launchInFrame(token) {
  framed = true;
  const result = await requestLaunch(token);
  if (!result.url) return show(result.message);
  frame.src = result.url;
  frame.hidden = false;
  fallback.hidden = false;
  status.hidden = true;
}

async function launchInWindow() {
  // Open the window NOW, inside the click, or the browser blocks it. It opens
  // on the adapter's own hand-off page (public/window-client.mjs), which takes
  // the link from us, cuts window.opener and navigates itself.
  const popup = window.open("/embed/window", "_blank");
  if (!popup) return show("Your browser blocked the new window. Allow pop ups for the workspace and try again.");
  const ready = new Promise((resolve) => {
    const onReady = (event) => {
      if (event.source !== popup || event.origin !== window.location.origin) return;
      if (event.data?.type !== "xray:adapter:window-ready") return;
      window.removeEventListener("message", onReady);
      resolve(true);
    };
    window.addEventListener("message", onReady);
    setTimeout(() => resolve(false), TOKEN_WAIT_MS);
  });
  const token = await freshToken();
  const result = token ? await requestLaunch(token) : { message: `The workspace didn’t answer. ${RETRY}` };
  if (!result.url || !(await ready)) {
    popup.close();
    return show(result.message ?? GENERIC);
  }
  popup.postMessage({ type: "xray:adapter:launch", url: result.url }, window.location.origin);
}

window.addEventListener("message", (event) => {
  const accepted = acceptTokenMessage(event, {
    expectedOrigin: workspaceOrigin,
    parentWindow: window.parent,
    selfWindow: window,
  });
  if (!accepted.ok) return;
  if (waiting.length > 0) return waiting.shift()(accepted.token);
  if (!framed) void launchInFrame(accepted.token); // one framed launch per page load
});

openWindow.addEventListener("click", () => void launchInWindow());

if (window.parent === window) {
  show("Open this app from XRAY Workspace.");
} else {
  window.parent.postMessage(readyMessage(), workspaceOrigin);
  setTimeout(() => {
    if (!framed) show("The workspace didn’t answer. Re-open this app from the workspace.");
  }, TOKEN_WAIT_MS);
}
