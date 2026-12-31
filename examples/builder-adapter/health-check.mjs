#!/usr/bin/env node
/**
 * Health check for one builder app behind the adapter: is it still possible
 * to open it inside the XRAY Workspace?
 *
 *   npm run adapter:health          # reads examples/builder-adapter/.env; exit 1 on any failure
 *
 * Three things break silently when someone changes a builder app's settings
 * or the builder changes its API, and each is checked here:
 *
 *   frame_policy  The builder app must let BOTH the Workspace and this adapter
 *                 frame it (CSP frame-ancestors; no X-Frame-Options DENY or
 *                 SAMEORIGIN). New Base44 apps refuse framing by default
 *                 (`prevent_iframe_embedding: true`), which shows up here.
 *   login_redirect  A signed out visit must not bounce to an identity
 *                 provider's sign in page: those refuse to be framed
 *                 (connectors/README.md), so the app could never load.
 *   mint          The connector can still provision and mint a sign in link
 *                 for an ordinary test member (ADAPTER_HEALTH_MEMBER_EMAIL),
 *                 which also proves the pinned endpoints still answer. Skipped,
 *                 and said so, when no test member is configured.
 *
 * The output is a JSON report for the Maintenance queue. It never contains a
 * sign in link, a key or the test member's email. Scheduling it is the
 * deploying service's job (docs/decisions/0001-builder-adapter-deployment.md).
 */
import { pathToFileURL } from "node:url";

import { isIdentityProviderHost } from "./connectors/connector.mjs";

const MAX_REDIRECTS = 3;

/** The frame-ancestors sources of every CSP header given, or null when none restricts framing. */
export function frameAncestorsOf(cspHeaders) {
  const lists = [];
  for (const header of cspHeaders) {
    for (const directive of header.split(",").flatMap((policy) => policy.split(";"))) {
      const [name, ...sources] = directive.trim().split(/\s+/);
      if (name?.toLowerCase() === "frame-ancestors") lists.push(sources);
    }
  }
  return lists.length > 0 ? lists : null;
}

/** Does one frame-ancestors source list allow `origin` as an ancestor? */
function sourceListAllows(sources, origin) {
  const target = new URL(origin);
  return sources.some((raw) => {
    const source = raw.replace(/^'|'$/g, "").toLowerCase();
    if (source === "none") return false;
    if (source === "*") return true;
    if (source === `${target.protocol.replace(":", "")}:`) return true;
    if (source === "self") return false; // the builder's own origin is never ours
    try {
      if (source.startsWith("https://*.")) {
        return target.protocol === "https:" && target.hostname.endsWith(source.slice("https://*".length));
      }
      return new URL(source).origin === target.origin;
    } catch {
      return false;
    }
  });
}

/**
 * Judge a response's framing headers for the two origins that must frame it.
 * Every CSP present must allow both (policies combine by intersection).
 */
export function judgeFramePolicy(headers, mustAllow) {
  const xfo = (headers.get("x-frame-options") ?? "").trim().toUpperCase();
  const csp = headers.get("content-security-policy");
  const lists = frameAncestorsOf(csp ? [csp] : []);
  if (lists) {
    // frame-ancestors overrides X-Frame-Options in every current browser.
    const blocked = mustAllow.filter((origin) => !lists.every((sources) => sourceListAllows(sources, origin)));
    return blocked.length === 0
      ? { ok: true, detail: "frame-ancestors allows the Workspace and the adapter" }
      : { ok: false, detail: `frame-ancestors does not allow ${blocked.join(" and ")}` };
  }
  if (xfo === "DENY" || xfo === "SAMEORIGIN" || xfo.startsWith("ALLOW-FROM")) {
    return { ok: false, detail: `X-Frame-Options ${xfo.split(" ")[0]} refuses framing (set frame-ancestors instead)` };
  }
  return { ok: true, detail: "no framing restriction at all (any site may frame it; consider frame-ancestors)" };
}

/**
 * @param {{
 *   builderOrigin: string,
 *   workspaceOrigin: string,
 *   adapterOrigin?: string | null,     // this adapter's public origin; frame check is partial without it
 *   connector: {name: string, launch: Function},
 *   healthMemberEmail?: string | null,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   now?: () => number,
 * }} options
 */
export async function checkBuilderApp({
  builderOrigin,
  workspaceOrigin,
  adapterOrigin = null,
  connector,
  healthMemberEmail = null,
  fetchImpl = fetch,
  timeoutMs = 5_000,
  now = Date.now,
}) {
  const checks = [];
  const add = (name, ok, detail) => checks.push(Object.freeze({ name, ok, detail }));

  // ── frame_policy and login_redirect: a signed out visit to the app ──────
  let url = new URL("/", builderOrigin);
  let response = null;
  let redirectedTo = null;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      response = await fetchImpl(url, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
      const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
      if (!location) break;
      const next = new URL(location, url);
      if (next.origin !== new URL(builderOrigin).origin) {
        redirectedTo = next;
        break;
      }
      url = next;
    }
  } catch {
    response = null;
  }
  if (!response) {
    add("frame_policy", false, "the builder app did not answer");
    add("login_redirect", false, "the builder app did not answer");
  } else if (redirectedTo) {
    const idp = isIdentityProviderHost(redirectedTo.hostname);
    add(
      "login_redirect",
      !idp,
      idp
        ? `a signed out visit goes to ${redirectedTo.hostname}, an identity provider that refuses to be framed`
        : `a signed out visit leaves for ${redirectedTo.origin}; check that it can be framed`,
    );
    add("frame_policy", false, "not checked: the app redirected away before serving a page");
  } else {
    add("login_redirect", true, "a signed out visit stays on the builder app");
    const mustAllow = [workspaceOrigin, ...(adapterOrigin ? [adapterOrigin] : [])];
    const verdict = judgeFramePolicy(response.headers, mustAllow);
    add(
      "frame_policy",
      verdict.ok,
      adapterOrigin ? verdict.detail : `${verdict.detail} (adapter origin not configured, Workspace only)`,
    );
  }

  // ── mint: the connector end to end, for an ordinary test member ───────────
  if (!healthMemberEmail) {
    add("mint", true, "skipped: ADAPTER_HEALTH_MEMBER_EMAIL is not set");
  } else {
    let answer;
    try {
      answer = await connector.launch({ email: healthMemberEmail, companyId: "health-check", isAdmin: false });
    } catch {
      answer = { ok: false, reason: "connector_threw" };
    }
    if (answer?.ok === true) {
      const onOrigin = (() => {
        try {
          return new URL(answer.launchUrl).origin === new URL(builderOrigin).origin;
        } catch {
          return false;
        }
      })();
      add(
        "mint",
        onOrigin,
        onOrigin
          ? `a sign in link was minted${answer.expiresInSeconds ? `, valid ${answer.expiresInSeconds} s` : ""} (not used, not shown)`
          : "the minted link is not on the builder origin",
      );
    } else {
      const reason = typeof answer?.reason === "string" ? answer.reason : "connector_refused";
      const hint = /_404$|not_found/.test(reason)
        ? " (a pinned endpoint may be gone: check the builder's changelog)"
        : reason.endsWith("privileged_user")
          ? " (the test member owns or edits the app: use an ordinary member)"
          : "";
      add("mint", false, `refused: ${reason}${hint}`);
    }
  }

  return Object.freeze({
    checkedAt: new Date(now()).toISOString(),
    builder: connector.name,
    builderOrigin,
    ok: checks.every((c) => c.ok),
    checks: Object.freeze(checks),
  });
}

/* c8 ignore start -- the command line wrapper; the checks above are what the tests hold. */
async function main() {
  const { parseAdapterConfig } = await import("./config.mjs");
  const { connectorFromConfig } = await import("./connectors/connector.mjs");
  const parsed = parseAdapterConfig(process.env);
  if (!parsed.ok) {
    console.error("builder-adapter health check: configuration refused.");
    for (const issue of parsed.issues) console.error(`  · ${issue}`);
    process.exit(2);
  }
  const { config } = parsed;
  const report = await checkBuilderApp({
    builderOrigin: config.builderOrigin,
    workspaceOrigin: config.workspaceOrigin,
    adapterOrigin: config.publicOrigin,
    connector: connectorFromConfig(config),
    healthMemberEmail: config.healthMemberEmail,
  });
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
/* c8 ignore stop */
