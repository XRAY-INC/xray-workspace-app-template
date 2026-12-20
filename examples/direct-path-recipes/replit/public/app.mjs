/**
 * The Order tracker's page. Everything about the token is in
 * workspace-session.mjs: this file never sees it.
 */
import { createWorkspaceSession } from "./workspace-session.mjs";

const workspaceOrigin = document.querySelector('meta[name="xray-workspace-origin"]').content;
const status = document.getElementById("status");
const list = document.getElementById("orders");
const form = document.getElementById("add");

const MESSAGES = {
  not_framed: "Open the Order tracker from XRAY Workspace: it signs you in.",
  ended: "Your workspace session has ended. Re-open this app from the workspace.",
};

const session = createWorkspaceSession({
  workspaceOrigin,
  onChange(state) {
    if (MESSAGES[state]) {
      status.textContent = MESSAGES[state];
      form.hidden = true;
    }
  },
});

function render(items) {
  list.replaceChildren(
    ...items.map((item) => {
      const row = document.createElement("li");
      row.textContent = `${item.title} · ${item.status}`;
      return row;
    }),
  );
}

async function load() {
  const response = await session.api("/api/app/orders");
  if (!response.ok) {
    status.textContent = "Could not load your orders.";
    return;
  }
  render((await response.json()).data.items);
  status.textContent = "";
  form.hidden = false;
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const title = form.elements.title.value.trim();
  if (!title) return;
  const response = await session.api("/api/app/orders", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title }),
  });
  status.textContent = response.ok ? "Order added." : "Could not add that order. Your access may have changed.";
  if (response.ok) {
    form.reset();
    await load();
  }
});

session.start();
load().catch(() => {
  // The session's onChange already told the member what happened.
});
