/**
 * The framed page, in the browser.
 *
 * The handshake is embedded-team-app's, through the same shared protocol.mjs
 * (served unchanged at /embed/protocol.mjs):
 *   1. announce `ready` to the Workspace origin;
 *   2. accept a theme or a token only from the exact Workspace origin AND the
 *      parent window;
 *   3. send the token to this app's own backend only, as a Bearer header;
 *   4. renew by announcing again shortly before expiry, a bounded number of
 *      times, and never with a token the server already refused.
 *
 * The token lives in one module-scoped variable. It is never put in a URL,
 * in storage, in a cookie, in the DOM or in the console.
 */
import { EMBED_MESSAGE, acceptThemeMessage, acceptTokenMessage, navigateMessage, readyMessage } from "./protocol.mjs";

const HANDSHAKE_TIMEOUT_MS = 8_000;
const RENEW_LEAD_MS = 20_000;
const MAX_RENEW_ATTEMPTS = 3;

const workspaceOrigin = document.querySelector('meta[name="xray-workspace-origin"]')?.content ?? "";
const el = (id) => document.getElementById(id);
const statusLine = el("status");
const alertBox = el("alert");
const signedIn = el("signed-in");
const list = el("records");
const empty = el("records-empty");
const form = el("create-form");
const titleInput = el("record-title");

/** The credential. Module scope, nothing else. */
let identityToken = null;
let lastRejectedToken = null;
let renewAttempts = 0;
let renewTimer = null;
let handshakeTimer = null;

/** `?record=<id>`: ⌘K opened the page at one record. An id only; it marks, it never widens. */
const linkedRecordId = new URLSearchParams(window.location.search).get("record");

function setStatus(text) {
  statusLine.textContent = text;
  statusLine.hidden = false;
}
function showAlert(text) {
  alertBox.textContent = text;
  alertBox.hidden = false;
}
function clearAlert() {
  alertBox.textContent = "";
  alertBox.hidden = true;
}

function giveUp() {
  clearTimeout(handshakeTimer);
  clearTimeout(renewTimer);
  identityToken = null;
  signedIn.hidden = true;
  setStatus("Not signed in.");
  showAlert("Your workspace session for this app has ended. Re-open it from the workspace to continue.");
}

function announce() {
  if (window.parent === window) {
    setStatus("Open this app from XRAY Workspace.");
    return;
  }
  window.parent.postMessage(readyMessage(), workspaceOrigin);
  clearTimeout(handshakeTimer);
  handshakeTimer = setTimeout(() => {
    if (!identityToken) giveUp();
  }, HANDSHAKE_TIMEOUT_MS);
}

/** There is no refresh endpoint: announcing again IS the renewal. Bounded. */
function reHandshake() {
  lastRejectedToken = identityToken;
  identityToken = null;
  clearTimeout(renewTimer);
  renewAttempts += 1;
  if (renewAttempts > MAX_RENEW_ATTEMPTS) return giveUp();
  setStatus("Reconnecting to your workspace…");
  announce();
}

// ── the theme: workspace colours through the CSSOM, after a strict check ─────

const THEME_PROPERTIES = Object.freeze({
  background: "--ground",
  foreground: "--ink",
  mutedForeground: "--muted",
  border: "--line",
  destructive: "--alert",
});

function applyTheme(theme) {
  const root = document.documentElement;
  root.dataset.theme = theme.mode;
  for (const [token, property] of Object.entries(THEME_PROPERTIES)) {
    const value = theme.tokens[token];
    if (value) root.style.setProperty(property, value);
    else root.style.removeProperty(property);
  }
  root.style.setProperty("--radius", theme.radius);
}

// nosemgrep: javascript.browser.security.insufficient-postmessage-origin-validation.insufficient-postmessage-origin-validation -- acceptThemeMessage and acceptTokenMessage (protocol.mjs) check the exact origin AND that the source is the parent window.
window.addEventListener("message", (event) => {
  const ctx = { expectedOrigin: workspaceOrigin, parentWindow: window.parent, selfWindow: window };
  if (event.data && typeof event.data === "object" && event.data.type === EMBED_MESSAGE.theme) {
    const theme = acceptThemeMessage(event, ctx);
    if (theme.ok) applyTheme(theme.theme);
    return;
  }
  const verdict = acceptTokenMessage(event, ctx);
  if (!verdict.ok) return;
  // The host answers every announcement, so it can hand back the token the
  // server just refused. Accepting it would loop.
  if (verdict.token === lastRejectedToken) return giveUp();
  clearTimeout(handshakeTimer);
  identityToken = verdict.token;
  void refresh();
});

// ── this app's own backend ──────────────────────────────────────────────────

async function call(path, init = {}) {
  if (!identityToken) return { expired: true };
  let response;
  try {
    response = await fetch(path, {
      ...init,
      credentials: "omit",
      cache: "no-store",
      headers: {
        Accept: "application/json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers ?? {}),
        Authorization: `Bearer ${identityToken}`,
      },
    });
  } catch {
    return { status: 0, body: null };
  }
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (response.status === 401 && body?.error?.code === "TOKEN_EXPIRED") return { expired: true };
  return { status: response.status, body };
}

function render(records) {
  list.replaceChildren();
  for (const record of records) {
    const item = document.createElement("li");
    if (linkedRecordId && record.id === linkedRecordId) {
      item.classList.add("is-linked");
      item.setAttribute("aria-current", "true");
      queueMicrotask(() => item.scrollIntoView({ block: "center" }));
    }
    const title = document.createElement("span");
    // textContent, never innerHTML: a record title is someone else's text.
    title.textContent = record.title;
    item.append(title);
    if (record.mine) {
      const tag = document.createElement("span");
      tag.className = "tag";
      tag.textContent = "Yours";
      item.append(tag);
    }
    list.append(item);
  }
  empty.hidden = records.length > 0;
}

async function refresh() {
  const result = await call("/app/records");
  if (result.expired) return reHandshake();
  if (result.status !== 200) {
    setStatus("Not signed in.");
    showAlert(result.body?.error?.message ?? "The workspace could not confirm your access.");
    return;
  }
  // A working session clears the brakes: the next expiry gets a fresh budget.
  renewAttempts = 0;
  lastRejectedToken = null;
  clearAlert();
  statusLine.hidden = true;
  signedIn.hidden = false;
  render(result.body.data.records);
  const lead = Date.parse(result.body.data.expiresAt) - Date.now() - RENEW_LEAD_MS;
  clearTimeout(renewTimer);
  renewTimer = setTimeout(reHandshake, Math.max(lead, 1_000));
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!titleInput.value.trim()) return;
  // Each input names its column in `data-field`, written by the server from its config.
  const fields = {};
  for (const input of form.querySelectorAll("input[data-field]")) {
    const value = input.value.trim();
    if (value) fields[input.dataset.field] = value;
  }
  // Only the fields. The server sets the organization and the owner from the
  // verified token, and refuses a body that tries to.
  const result = await call("/app/records", {
    method: "POST",
    headers: { "Idempotency-Key": crypto.randomUUID() },
    body: JSON.stringify({ fields }),
  });
  if (result.expired) return reHandshake();
  if (result.status !== 201) {
    showAlert(result.body?.error?.message ?? "That record could not be saved.");
    return;
  }
  form.reset();
  await refresh();
});

announce();
if (window.parent !== window && workspaceOrigin) {
  window.parent.postMessage(navigateMessage(window.location.pathname, window.location.search), workspaceOrigin);
}
