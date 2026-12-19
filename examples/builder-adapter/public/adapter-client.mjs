/**
 * The adapter page, in the browser.
 *
 * 1. Announce `ready` to the Workspace and accept its token only from the
 *    exact Workspace origin and the parent window (the shared protocol.mjs
 *    rule, unchanged).
 * 2. Send the token to the adapter's own backend, once, as a Bearer header.
 * 3. Frame the one time launch URL the backend returns.
 *
 * The token stays in this module's memory. It is never put in a URL, in
 * storage, in a cookie or in the console, and it is never given to the
 * builder's frame.
 */
import { acceptTokenMessage, readyMessage } from "./protocol.mjs";

const workspaceOrigin = document.querySelector('meta[name="xray-workspace-origin"]')?.content ?? "";
const status = document.getElementById("status");
const frame = document.getElementById("app");

let launched = false;

function show(text) {
  status.textContent = text;
  status.hidden = false;
}

async function launch(token) {
  launched = true;
  let response;
  try {
    response = await fetch("/adapter/launch", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      credentials: "omit",
      cache: "no-store",
    });
  } catch {
    return show("We couldn’t reach this app. Re-open it from the workspace to try again.");
  }
  if (!response.ok) {
    return show(
      response.status === 403
        ? "You don’t have access to this app. Ask an organization admin."
        : response.status === 429
          ? "Too many sign ins to this app just now. Try again in a minute."
          : response.status === 503
            ? "We couldn’t confirm your access just now. Re-open the app in a moment to try again."
          : "This app couldn’t sign you in. Re-open it from the workspace to try again.",
    );
  }
  let launchUrl;
  try {
    launchUrl = (await response.json())?.data?.launchUrl;
  } catch {
    launchUrl = undefined;
  }
  // The backend already pinned the link to the builder's origin, and the
  // page's CSP (frame-src) allows nothing else; a missing link is a failure.
  if (typeof launchUrl !== "string") {
    return show("This app couldn’t sign you in. Re-open it from the workspace to try again.");
  }
  frame.src = launchUrl;
  frame.hidden = false;
  status.hidden = true;
}

window.addEventListener("message", (event) => {
  if (launched) return; // one launch per page load; the builder keeps its own session
  const accepted = acceptTokenMessage(event, {
    expectedOrigin: workspaceOrigin,
    parentWindow: window.parent,
    selfWindow: window,
  });
  if (!accepted.ok) return;
  void launch(accepted.token);
});

if (window.parent === window) {
  show("Open this app from XRAY Workspace.");
} else {
  window.parent.postMessage(readyMessage(), workspaceOrigin);
  setTimeout(() => {
    if (!launched) show("The workspace didn’t answer. Re-open this app from the workspace.");
  }, 10_000);
}
