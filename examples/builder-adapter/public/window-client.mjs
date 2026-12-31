/**
 * The "Open in a new window" hand-off page, in the browser.
 *
 * The adapter frame opens this page (same origin as the adapter) inside the
 * member's click, so the browser allows the window. Then:
 *
 * 1. This page tells its opener it is ready.
 * 2. The opener sends the one time sign in link by postMessage. It is taken
 *    only from this page's own origin AND from the exact window that opened
 *    it, and only if it points at the builder app's origin.
 * 3. This page cuts window.opener (so the builder's page can never reach back
 *    into the adapter frame) and navigates ITSELF to the link. A window may
 *    always navigate itself, whatever sandbox it inherited.
 *
 * The link is never put in this page's URL, in storage or in a cookie.
 */
const builderOrigin = document.querySelector('meta[name="xray-builder-origin"]')?.content ?? "";
const status = document.getElementById("status");
const opener = window.opener;
let done = false;

window.addEventListener("message", (event) => {
  if (done) return;
  if (event.origin !== window.location.origin || !opener || event.source !== opener) return;
  const data = event.data;
  if (!data || typeof data !== "object" || data.type !== "xray:adapter:launch") return;
  let target;
  try {
    target = new URL(String(data.url));
  } catch {
    return;
  }
  if (target.origin !== builderOrigin) return;
  done = true;
  window.opener = null;
  window.location.replace(target.href);
});

if (opener) {
  opener.postMessage({ type: "xray:adapter:window-ready" }, window.location.origin);
} else {
  status.textContent = "Open this app from XRAY Workspace.";
}
setTimeout(() => {
  if (!done) status.textContent = "This window didn’t get a sign in link. Close it and try again from the workspace.";
}, 20_000);
