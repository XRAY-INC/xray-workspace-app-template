/**
 * builder-adapter: puts an app made in a no-code AI builder (Base44 here)
 * inside XRAY Workspace, behind the Workspace sign in.
 *
 *   Workspace frame  ->  this adapter (/embed)  ->  the builder's app (nested frame)
 *
 * The adapter is an ordinary registered Workspace app, and serves the whole
 * contract like the other two examples: health, manifest, owner-scoped
 * resources, ⌘K search and lookup, subject merge, organization export and
 * offboarding. It does the embed handshake exactly as embedded-team-app does
 * (and imports its modules), then swaps the verified Workspace identity for a
 * one time sign in to the builder's app through a connector
 * (connectors/connector.mjs). The builder's app never sees a Workspace token,
 * and the Workspace never sees a builder credential.
 *
 * Its records are APP ACCESS RECORDS (store.mjs): one per member per
 * organization, created the first time that member is verified. They are
 * what certification lists, searches and exports, through the same accessors
 * the launch writes. There is no probe-only code path.
 *
 * Builders that produce code (Lovable, Replit) do not need this: the app
 * itself can speak the handshake. See DIRECT-PATH.md.
 *
 * Exports a request handler, so a test can mount it on http or https.
 */
import { readFile } from "node:fs/promises";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import { authorizeRequest } from "../embedded-team-app/authorize.mjs";
import { isRealTenant, normalizeEmail, verifyIdentityToken } from "../embedded-team-app/identity-token.mjs";
import {
  MAX_NOTICE_BYTES,
  ORG_EXPORT_PATH,
  ORG_EXPORT_SCOPE,
  ORG_OFFBOARD_PATH,
  createOffboarding,
  exportPage,
  parseExportRequest,
  parseOffboardNotice,
  verifyNoticeSignature,
} from "../embedded-team-app/privacy.mjs";
import { themeFromSearch } from "../embedded-team-app/public/protocol.mjs";
import { assertConnector, checkLaunchAnswer } from "./connectors/connector.mjs";
import { createLedger } from "./ledger.mjs";
import { reconcile } from "./reconcile.mjs";
import { createAccessStore } from "./store.mjs";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));

const STATIC = new Map([
  ["/embed/protocol.mjs", [here("../embedded-team-app/public/protocol.mjs"), "text/javascript; charset=utf-8"]],
  ["/embed/adapter-client.mjs", [here("./public/adapter-client.mjs"), "text/javascript; charset=utf-8"]],
  ["/embed/window-client.mjs", [here("./public/window-client.mjs"), "text/javascript; charset=utf-8"]],
  ["/embed/adapter.css", [here("./public/adapter.css"), "text/css; charset=utf-8"]],
]);

const MAX_BODY_BYTES = 8 * 1024;
const ALLOWED_METHODS = new Set(["GET", "POST"]);
export const ADAPTER_VERSION = "1.0.0";

/** Base44 documents a limit per minute, so the page is told to wait about that long. */
const RATE_LIMIT_RETRY_SECONDS = 60;

// The same subject-merge body embedded-team-app accepts (docs/contract.md, Subject merge).
const mergeEmailSchema = z.string().trim().min(3).max(254).regex(/^[^\s@]+@[^\s@]+$/, "must be an email");
const mergeRequestSchema = z
  .object({
    requestId: z.string().trim().min(1).max(64),
    from: z.object({ emails: z.array(mergeEmailSchema).min(1).max(11) }).strict(),
    to: z.object({ email: mergeEmailSchema, emails: z.array(mergeEmailSchema).min(1).max(11) }).strict(),
    reason: z.enum(["linked_email", "account_unify", "support"]),
  })
  .strict();

const STATE_VERSION = 1;
const savedStateSchema = z
  .object({
    version: z.literal(STATE_VERSION),
    slug: z.string(),
    exportedAt: z.string().datetime(),
    // Each list is checked again, entry by entry, by the module that owns it.
    records: z.array(z.unknown()).max(1_000_000),
    ledger: z.array(z.unknown()).max(100_000),
    merges: z.array(z.tuple([z.string().max(400), z.record(z.string(), z.unknown())])).max(5_001),
    foldedInto: z.array(z.tuple([z.string().max(400), z.string().email().max(254)])).max(1_000_000),
    offboarding: z.array(z.unknown()).max(100_000),
  })
  .strict();

/** A saved state, or a throw: a process never starts on state it cannot trust, or on another app's. */
export function parseSavedState(value, slug) {
  const parsed = savedStateSchema.safeParse(value);
  if (!parsed.success) throw new Error("adapter: initialState is not a saved adapter state (version 1)");
  if (parsed.data.slug !== slug) throw new Error("adapter: initialState was saved by another app (its slug differs)");
  return parsed.data;
}

/** The page the Workspace frames. Only the Workspace may frame it; only the builder may be framed in it. */
export function embedCsp(config) {
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "connect-src 'self'",
    `frame-src ${config.builderOrigin}`,
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${config.workspaceOrigin}`,
  ].join("; ");
}

/**
 * The hand-off page for "Open in a new window": top level, never framed. It
 * takes the sign in link from the adapter frame that opened it, cuts
 * window.opener, and navigates itself to the builder app.
 */
export function windowCsp() {
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

function windowHtml(config) {
  const name = escapeAttr(config.displayName ?? "Builder app");
  return `<!doctype html>
<html lang="en" data-theme="dark">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="xray-builder-origin" content="${escapeAttr(config.builderOrigin)}" />
    <title>${name}</title>
    <link rel="stylesheet" href="/embed/adapter.css" />
    <script type="module" src="/embed/window-client.mjs"></script>
  </head>
  <body>
    <main>
      <h1 class="sr-only">${name}</h1>
      <p id="status" role="status">Signing you in…</p>
    </main>
  </body>
</html>`;
}

/**
 * The manifest declares exactly what this process serves, and no more.
 * `pages: false`: the adapter is a framed page, not server-driven UI.
 */
export function buildManifest(config) {
  return {
    service: config.slug,
    displayName: config.displayName ?? "Builder app",
    contractVersion: "v1",
    tagline: config.tagline ?? "An AI builder app, inside Workspace",
    description:
      "Signs a Workspace member into an app made in a no-code AI builder and frames it inside the workspace. Lists who has access to that app.",
    requiredTier: "free",
    capabilities: {
      pages: false,
      events: false,
      embed: { path: "/embed" },
      search: true,
      searchLookup: true,
      merge: true,
      orgExport: true,
      orgOffboard: true,
    },
    requestedGrants: {
      identity: {
        companyId: true,
        tier: false,
        tools: false,
        // The callback's current role decides admin or member in the builder
        // app. Without `access`, everyone is signed in as a member (fail
        // closed toward less power, never more).
        access: true,
      },
      facts: [],
      events: [],
      embed: true,
      byokRelayPaths: [],
    },
    certification: {
      healthPath: "/api/v1/health",
      resourcePath: "/api/v1/resources",
      recordPathTemplate: "/api/v1/resources/{id}",
    },
  };
}

function escapeAttr(value) {
  return String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function embedHtml(config, theme) {
  const name = escapeAttr(config.displayName ?? "Builder app");
  // `theme` is already narrowed to "light" or "dark" by themeFromSearch, so the
  // first paint matches the workspace (docs/contract.md, Theme handoff).
  const themeAttribute = theme ? ` data-theme="${theme}"` : "";
  return `<!doctype html>
<html lang="en"${themeAttribute}>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="xray-workspace-origin" content="${escapeAttr(config.workspaceOrigin)}" />
    <title>${name}</title>
    <link rel="stylesheet" href="/embed/adapter.css" />
    <script type="module" src="/embed/adapter-client.mjs"></script>
  </head>
  <body>
    <main>
      <h1 class="sr-only">${name}</h1>
      <p id="status" role="status">Signing you in…</p>
      <p id="fallback" hidden>
        <span>Signed out in this frame?</span>
        <button id="open-window" type="button">Open in a new window</button>
      </p>
      <iframe id="app" title="${name}" hidden
              sandbox="allow-scripts allow-forms allow-same-origin allow-popups allow-downloads"
              referrerpolicy="no-referrer"></iframe>
    </main>
  </body>
</html>`;
}

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

function sendJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    ...SECURITY_HEADERS,
    ...headers,
  });
  res.end(payload);
}
const ok = (res, data, status = 200) => sendJson(res, status, { data });
/** Every failure is one fixed code and one sentence we wrote: no exception text, ever. */
const fail = (res, status, code, message, headers) => sendJson(res, status, { error: { code, message } }, headers);

function constantTimeEquals(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

function bearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer ([A-Za-z0-9_.-]{10,4096})$/.exec(header);
  return match ? match[1] : null;
}

async function readRawBody(req, limit) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) return { error: "too_large" };
    chunks.push(chunk);
  }
  return { value: Buffer.concat(chunks).toString("utf8") };
}

async function readJsonBody(req) {
  const raw = await readRawBody(req, MAX_BODY_BYTES);
  if (raw.error) return raw;
  if (raw.value.length === 0) return { value: {} };
  try {
    const parsed = JSON.parse(raw.value);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { error: "not_object" };
    return { value: parsed };
  } catch {
    return { error: "malformed" };
  }
}

/**
 * @param {{
 *   config: {slug: string, embedKeys: readonly string[], workspaceOrigin: string,
 *            workspaceApiKey: string, signingKeys?: readonly string[],
 *            offboardGraceMs?: number, authorizeTimeoutMs: number,
 *            builderOrigin: string, displayName?: string, tagline?: string},
 *   connector: {name: string, appOrigin: string, launch: Function},
 *   store?: ReturnType<typeof createAccessStore>,
 *   ledger?: import("./ledger.mjs").Ledger,   // the provisioning ledger; in memory by default
 *   initialState?: object,  // what handle.exportState() returned, to carry everything across a restart
 *   authorize?: Function,   // defaults to the real callback; tests stub it
 *   fetchImpl?: typeof fetch, // the authorize callback's and the offboarding ack's fetch
 *   clock?: () => number,   // milliseconds
 *   onEvent?: (event: object) => void,  // audit hook; never receives a token, a link or an email
 * }} options
 */
export function createAdapterHandler(options) {
  const { config, fetchImpl, onEvent = () => {} } = options;
  const clock = options.clock ?? Date.now;
  const authorize = options.authorize ?? authorizeRequest;
  const connector = assertConnector(options.connector, config.builderOrigin);
  // A saved state is all or nothing, and only ever this adapter's own: a
  // state saved by another registration (another slug) is refused, so one
  // client's records can never be loaded into another client's deployment.
  const saved = options.initialState === undefined ? null : parseSavedState(options.initialState, config.slug);
  if (saved && (options.store || options.ledger)) throw new Error("adapter: pass initialState, or store and ledger, not both");
  const store =
    options.store ??
    createAccessStore({ builder: connector.name, appName: config.displayName ?? "Builder app", now: clock, initial: saved?.records });
  const ledger =
    options.ledger ??
    createLedger({ builder: connector.name, app: config.builder?.appId ?? config.builderOrigin, now: clock, initial: saved?.ledger });
  const manifest = buildManifest(config);
  const nowSeconds = () => Math.floor(clock() / 1000);

  /** Merge ledger and folded identities, per tenant. Kept durably in a real service: there is no unmerge. */
  const merges = new Map(saved?.merges ?? []);
  const foldedInto = new Map(saved?.foldedInto ?? []);
  const foldKey = (companyId, email) => JSON.stringify([companyId, email]);

  /** Everything this process holds for one organization, gone. */
  function purgeTenant(companyId) {
    const deleted = store.removeTenant(companyId);
    // The builder accounts are NOT deleted by this: they live in the builder.
    // Their ledger entries stay, flagged, until someone removes them there.
    const toRemove = ledger.flagTenant(companyId, "org_offboarded");
    if (toRemove > 0) onEvent({ type: "builder_accounts_to_remove", reason: "org_offboarded", count: toRemove });
    for (const map of [merges, foldedInto]) {
      for (const key of map.keys()) if (JSON.parse(key)[0] === companyId) map.delete(key);
    }
    return {
      deleted,
      // Told to the workspace with the ack, because it is true and nobody
      // else will say it: the adapter cannot delete the builder app's own
      // accounts or records. Whoever owns the builder app does that.
      note: `Removed the adapter's app access records. Accounts and data inside the ${connector.name} app itself are not deleted by the adapter; ${toRemove} builder account(s) are flagged for removal by the app's owner.`,
    };
  }

  const offboarding = createOffboarding({
    slug: config.slug,
    workspaceOrigin: config.workspaceOrigin,
    apiKey: config.workspaceApiKey,
    deleteOrg: purgeTenant,
    now: clock,
    fetchImpl,
    graceMs: config.offboardGraceMs,
    log: (level, event, fields) => onEvent({ type: event, level, ...fields }),
    initialState: saved?.offboarding,
  });

  const hasServiceKey = (req) => {
    const sent = req.headers["x-workspace-api-key"];
    return typeof sent === "string" && constantTimeEquals(sent, config.workspaceApiKey);
  };

  /**
   * The resource surface's identity: the service key AND a signed token, both
   * mandatory, exactly as embedded-team-app. `?email=` may only agree.
   * Read offline (no callback), because certification runs before the app is
   * live, which is the state the callback refuses.
   */
  function resolveIdentity(req, url) {
    if (!hasServiceKey(req)) return { status: 401, code: "UNAUTHENTICATED" };
    const raw = req.headers["x-workspace-token"] ?? bearerToken(req);
    if (typeof raw !== "string" || raw.length === 0) return { status: 401, code: "UNAUTHENTICATED" };
    const verified = verifyIdentityToken(raw, { secrets: config.embedKeys, audience: config.slug, now: nowSeconds() });
    if (!verified.ok) {
      onEvent({ type: "resource_token_rejected", reason: verified.reason });
      return { status: 401, code: "UNAUTHENTICATED" };
    }
    if (verified.identity.scope.includes(ORG_EXPORT_SCOPE)) return { status: 403, code: "SCOPE_INSUFFICIENT" };
    const hint = (url.searchParams.get("email") ?? "").trim().toLowerCase();
    if (hint.length > 0 && hint !== verified.identity.email) {
      onEvent({ type: "resource_hint_mismatch" });
      return { status: 403, code: "IDENTITY_MISMATCH" };
    }
    return { email: verified.identity.email, companyId: verified.identity.companyId };
  }

  const denial = (code) =>
    code === "IDENTITY_MISMATCH"
      ? "The requested identity does not match the signed token."
      : code === "SCOPE_INSUFFICIENT"
        ? "That token is for organization export only."
        : "This endpoint needs the service key and a signed identity token.";

  const recordView = (record) => ({
    id: record.id,
    // `title` is what the workspace (and the harness) reads as the record's name.
    title: record.appName,
    builder: record.builder,
    member: record.email,
    createdAt: record.createdAt,
    firstLaunchedAt: record.firstLaunchedAt,
    lastLaunchedAt: record.lastLaunchedAt,
    launches: record.launches,
  });

  /** A provisioning ledger entry, for the organization export. */
  const ledgerView = (entry) => ({
    member: entry.email,
    builder: entry.builder,
    app: entry.app,
    heldRole: entry.heldRole,
    wantedRole: entry.wantedRole,
    firstProvisionedAt: entry.firstProvisionedAt,
    lastProvisionedAt: entry.lastProvisionedAt,
    flags: entry.flags.map((f) => f.reason),
  });

  /** One access record as a ⌘K result. The link opens the app inside the workspace. */
  const searchResult = (record, score) => ({
    id: record.id,
    service: config.slug,
    type: "app",
    title: record.appName,
    snippet: record.lastLaunchedAt ? `Builder app · last opened ${record.lastLaunchedAt.slice(0, 10)}` : "Builder app",
    deepLink: `/svc/${config.slug}`,
    score,
  });

  async function launch(req, res) {
    const token = bearerToken(req);
    if (!token) return fail(res, 401, "UNAUTHENTICATED", "Send the workspace identity token as a bearer token.");

    const verified = verifyIdentityToken(token, {
      secrets: config.embedKeys,
      audience: config.slug,
      now: nowSeconds(),
      // Only a token minted for the frame opens the app. A read token from the
      // proxy, a merge token or an export token never signs anyone in.
      requireScope: "embed",
    });
    if (!verified.ok) {
      onEvent({ type: "launch_refused", stage: "token", reason: verified.reason });
      return verified.reason === "expired"
        ? fail(res, 401, "TOKEN_EXPIRED", "That workspace token has expired.")
        : fail(res, 401, "UNAUTHENTICATED", "That workspace token was not accepted.");
    }
    // Never provision a builder account for a demo or synthetic organization.
    if (!isRealTenant(verified.identity.companyId)) {
      onEvent({ type: "launch_refused", stage: "tenant", reason: "synthetic" });
      return fail(res, 403, "TENANT_NOT_ELIGIBLE", "This app does not serve demo or synthetic organizations.");
    }
    // One deployment serves ONE client's organization. Anyone else is refused
    // here, before the Workspace or the builder is asked, so a registration
    // installed for the wrong organization can never create builder accounts.
    if (config.companyId && verified.identity.companyId !== config.companyId) {
      onEvent({ type: "launch_refused", stage: "tenant", reason: "org_not_allowed" });
      return fail(res, 403, "ORG_NOT_ALLOWED", "This app is set up for another organization.");
    }

    // Ask the Workspace what is true NOW. A revoked or demoted member stops here.
    const current = await authorize({ token, identity: verified.identity, config, fetchImpl, clock });
    if (!current.ok) {
      onEvent({ type: "launch_refused", stage: "authorize", reason: current.reason });
      if (current.reason === "expired") return fail(res, 401, "TOKEN_EXPIRED", "That workspace token has expired.");
      // Only the workspace saying "no" is a 403. A timeout, a network error, a
      // 429 or 5xx, or an answer we could not trust means we could not FIND
      // OUT, which is still a refusal but not one to blame on the member's
      // access (the same split as embedded-team-app's `authenticate`).
      if (current.reason === "forbidden") {
        // A builder account made for this member earlier is now one they
        // should not have. The launch is refused either way; the flag is so
        // someone removes the account in the builder.
        if (ledger.flag(verified.identity.companyId, verified.identity.email, "access_revoked")) {
          onEvent({ type: "builder_accounts_to_remove", reason: "access_revoked", count: 1 });
        }
        return fail(res, 403, "NOT_AUTHORIZED", "Your workspace access to this app has changed.");
      }
      return fail(res, 503, "AUTHORIZATION_UNAVAILABLE", "Could not confirm your access. Try again.");
    }

    let answer;
    try {
      answer = checkLaunchAnswer(await connector.launch(current.access), config.builderOrigin);
    } catch {
      answer = { ok: false, reason: "connector_threw" };
    }
    // Whatever the outcome, write down what the builder now holds for this
    // member: that is the provisioning ledger, and it is how revocations,
    // role changes and offboarding get carried into the builder by hand.
    if (answer.provision) {
      const { companyId, email } = current.access;
      ledger.recordProvision({ companyId, email, ...answer.provision });
      if (answer.provision.heldRole !== answer.provision.wantedRole) {
        onEvent({ type: "builder_role_change_pending", builder: connector.name, companyId });
      }
      if (!answer.ok && answer.reason.endsWith("privileged_user")) ledger.flag(companyId, email, "privileged_user");
    }
    // Re-check at the last moment: the connector's round trips took time.
    if (clock() >= current.access.expiresAtMs) {
      return fail(res, 401, "TOKEN_EXPIRED", "That workspace token expired before you could be signed in.");
    }
    if (!answer.ok) {
      onEvent({ type: "launch_refused", stage: "connector", reason: answer.reason, ...(answer.kind ? { kind: answer.kind } : {}) });
      switch (answer.kind) {
        case "rate_limited":
          return fail(res, 429, "RATE_LIMITED", "Too many sign ins to this app just now. Try again in a minute.", {
            "retry-after": String(RATE_LIMIT_RETRY_SECONDS),
          });
        case "pending_access":
          return fail(res, 403, "ACCESS_PENDING_IN_APP", "Your access request is waiting for approval in the app.");
        case "role_change":
          return fail(res, 409, "ROLE_CHANGE_PENDING", "Your role changed and the app has not been updated yet.");
        case "operator":
          return fail(res, 502, "BUILDER_MISCONFIGURED", "This app is not set up to sign people in yet.");
        default:
          return fail(res, 502, "BUILDER_UNAVAILABLE", "The app could not sign you in.");
      }
    }
    store.recordLaunch(current.access.companyId, current.access.email);
    onEvent({ type: "launched", builder: connector.name, companyId: current.access.companyId });
    return ok(res, { launchUrl: answer.launchUrl, ...(answer.expiresInSeconds ? { expiresIn: answer.expiresInSeconds } : {}) });
  }

  async function subjectMerge(req, res) {
    if (!hasServiceKey(req)) return fail(res, 401, "UNAUTHENTICATED", "Missing or invalid service key.");
    const raw = req.headers["x-workspace-token"] ?? bearerToken(req);
    const verified = verifyIdentityToken(typeof raw === "string" ? raw : null, {
      secrets: config.embedKeys,
      audience: config.slug,
      now: nowSeconds(),
      requireScope: "merge",
    });
    if (!verified.ok) {
      return verified.reason === "scope"
        ? fail(res, 403, "SCOPE_INSUFFICIENT", "A subject merge needs a token of scope merge.")
        : fail(res, 401, "UNAUTHENTICATED", "This endpoint needs the service key and a merge token.");
    }
    const identity = verified.identity;
    const body = await readJsonBody(req);
    if (body.error === "too_large") return fail(res, 413, "PAYLOAD_TOO_LARGE", "That request body is too large.");
    const parsed = body.error ? null : mergeRequestSchema.safeParse(body.value);
    if (!parsed?.success) {
      return fail(res, 400, "VALIDATION_ERROR", "Send requestId, from.emails, to.email, to.emails and reason.");
    }
    const { requestId } = parsed.data;
    const toEmail = normalizeEmail(parsed.data.to.email);
    const fromEmails = [...new Set(parsed.data.from.emails.map(normalizeEmail))];
    if (fromEmails.includes(toEmail)) return fail(res, 400, "VALIDATION_ERROR", "The survivor cannot also be absorbed.");
    // The token is minted for the survivor; a body naming someone else is refused.
    if (identity.email !== toEmail) {
      onEvent({ type: "merge_identity_mismatch" });
      return fail(res, 403, "IDENTITY_MISMATCH", "to.email does not match the signed token.");
    }
    if (clock() >= identity.expiresAt * 1000) return fail(res, 401, "TOKEN_EXPIRED", "That workspace token has expired.");

    const { companyId } = identity;
    const ledgerKey = JSON.stringify([companyId, requestId]);
    const seen = merges.get(ledgerKey);
    if (seen) return ok(res, seen);
    if (foldedInto.has(foldKey(companyId, toEmail))) {
      return fail(res, 409, "MERGE_CONFLICT", "to has itself been merged into another person.");
    }
    const result = store.mergeOwners(companyId, fromEmails, toEmail);
    const alreadyFolded = fromEmails.every((email) => foldedInto.get(foldKey(companyId, email)) === toEmail);
    const changed = result.moved + result.dropped > 0;
    const status = changed || alreadyFolded ? "done" : "nothing_to_merge";
    if (status === "done") {
      // The builder still has accounts under the absorbed emails. They are
      // orphans now: flag them, so they are removed in the builder.
      for (const email of fromEmails) if (ledger.flag(companyId, email, "merged_away")) {
        onEvent({ type: "builder_accounts_to_remove", reason: "merged_away", count: 1 });
      }
      for (const email of fromEmails) foldedInto.set(foldKey(companyId, email), toEmail);
      for (const [key, survivor] of foldedInto) if (fromEmails.includes(survivor)) foldedInto.set(key, toEmail);
    }
    const answer = {
      requestId,
      status,
      moved: changed ? { appAccess: result.moved } : {},
      // One access record per person: where both had one, the survivor's is kept.
      conflicts: result.dropped > 0 ? [{ label: "app_access", kept: "to", count: result.dropped }] : [],
    };
    if (merges.size > 5_000) merges.clear();
    merges.set(ledgerKey, answer);
    onEvent({ type: "subject_merge", requestId, status, moved: result.moved, dropped: result.dropped });
    return ok(res, answer);
  }

  async function orgExport(req, res) {
    if (!hasServiceKey(req)) return fail(res, 401, "UNAUTHENTICATED", "Missing or invalid service key.");
    const raw = req.headers["x-workspace-token"] ?? bearerToken(req);
    const verified = verifyIdentityToken(typeof raw === "string" ? raw : null, {
      secrets: config.embedKeys,
      audience: config.slug,
      now: nowSeconds(),
      requireScope: ORG_EXPORT_SCOPE,
    });
    if (!verified.ok) {
      return verified.reason === "scope"
        ? fail(res, 403, "SCOPE_INSUFFICIENT", "An export needs a token of scope org-export.")
        : fail(res, 401, "UNAUTHENTICATED", "This endpoint needs the service key and an export token.");
    }
    const body = await readJsonBody(req);
    if (body.error === "too_large") return fail(res, 413, "PAYLOAD_TOO_LARGE", "That request body is too large.");
    const request = body.error ? null : parseExportRequest(body.value);
    if (!request) return fail(res, 400, "VALIDATION_ERROR", "Send exactly requestId, orgId and cursor.");
    if (request.orgId !== verified.identity.companyId) {
      onEvent({ type: "export_cross_tenant_refused", requestId: request.requestId });
      return fail(res, 403, "FORBIDDEN", "That token is not for this organization.");
    }
    const rows = store.listTenant(request.orgId).map(recordView);
    const accounts = ledger.listTenant(request.orgId).map(ledgerView);
    const page = exportPage({
      service: config.slug,
      buckets: [
        { key: "app-access", label: "App access", rows },
        { key: "builder-accounts", label: "Builder app accounts", rows: accounts },
      ],
      cursor: request.cursor,
      now: clock(),
    });
    if (!page) return fail(res, 400, "VALIDATION_ERROR", "That cursor was not issued here.");
    onEvent({ type: "org_export", requestId: request.requestId, rows: rows.length + accounts.length });
    return ok(res, page);
  }

  async function orgOffboard(req, res) {
    if (!hasServiceKey(req)) return fail(res, 401, "UNAUTHENTICATED", "Missing or invalid service key.");
    const raw = await readRawBody(req, MAX_NOTICE_BYTES);
    if (raw.error) return fail(res, 413, "PAYLOAD_TOO_LARGE", "That notice is too large.");
    const signature = verifyNoticeSignature({
      secrets: config.signingKeys ?? [],
      signatureHeader: req.headers["x-xr-signature"],
      timestampHeader: req.headers["x-xr-timestamp"],
      rawBody: raw.value,
      nowSeconds: nowSeconds(),
    });
    if (!signature.ok) {
      onEvent({ type: "offboard_signature_rejected", reason: signature.reason });
      return fail(res, 401, "UNAUTHENTICATED", "That notice is not signed by the workspace.");
    }
    let value;
    try {
      value = JSON.parse(raw.value);
    } catch {
      return fail(res, 400, "VALIDATION_ERROR", "Body must be JSON.");
    }
    const parsed = parseOffboardNotice(value);
    if (!parsed.ok) return fail(res, 400, "VALIDATION_ERROR", "Not an app.uninstalled or offboarding.cancelled notice.");
    const answer = offboarding.receive(parsed.notice);
    if (answer.code) return fail(res, answer.status, answer.code, answer.message);
    return ok(res, answer.body, answer.status);
  }

  async function route(req, res, url, path, method) {
    // ── public, never redirected ─────────────────────────────────────────
    if (method === "GET" && path === "/api/v1/health") return ok(res, { status: "ok" });
    if (method === "GET" && path === "/api/v1/ready") return ok(res, { status: "ready" });
    if (method === "GET" && path === "/api/v1/version") return ok(res, { version: ADAPTER_VERSION });
    if (method === "GET" && path === "/api/v1/manifest") return ok(res, manifest);

    // ── the framed page and its assets ───────────────────────────────────
    if (method === "GET" && path === "/embed") {
      const html = embedHtml(config, themeFromSearch(url.search));
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": embedCsp(config),
        ...SECURITY_HEADERS,
      });
      return res.end(html);
    }
    if (method === "GET" && path === "/embed/window") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": windowCsp(),
        ...SECURITY_HEADERS,
      });
      return res.end(windowHtml(config));
    }
    if (method === "GET" && STATIC.has(path)) {
      const [file, type] = STATIC.get(path);
      const body = await readFile(file);
      res.writeHead(200, { "content-type": type, "cache-control": "no-cache", "x-content-type-options": "nosniff" });
      return res.end(body);
    }

    // ── the resource handlers: the same rows the launch writes ───────────
    if (method === "GET" && (path === "/api/v1/resources" || path.startsWith("/api/v1/resources/"))) {
      const who = resolveIdentity(req, url);
      if (who.code) return fail(res, who.status, who.code, denial(who.code));
      const one = path.match(/^\/api\/v1\/resources\/([^/]+)$/);
      if (one) {
        const record = store.getForOwner(who.companyId, who.email, one[1]);
        return record ? ok(res, recordView(record)) : fail(res, 404, "NOT_FOUND", "No such record.");
      }
      if (path !== "/api/v1/resources") return fail(res, 404, "NOT_FOUND", "Not found.");
      // First authenticated read creates the member's access record, the same
      // path for everyone (see README, "Records"). A read that provisions is a
      // convenience of this in-memory example; a real adapter provisions at
      // first sign in, which the launch also does.
      store.ensure(who.companyId, who.email);
      return ok(res, { items: store.listOwn(who.companyId, who.email).map(recordView) });
    }

    if (method === "GET" && path === "/api/v1/search") {
      const who = resolveIdentity(req, url);
      if (who.code) return fail(res, who.status, who.code, denial(who.code));
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      if (q.length < 2 || q.length > 200) return fail(res, 400, "VALIDATION_ERROR", "q must be 2 to 200 characters.");
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 10, 1), 10);
      const words = q.split(/\s+/).filter(Boolean);
      const results = store
        .listOwn(who.companyId, who.email)
        .filter((record) => {
          const text = `${record.appName} ${record.builder}`.toLowerCase();
          return words.every((word) => text.includes(word));
        })
        .slice(0, limit)
        .map((record) => searchResult(record, record.appName.toLowerCase().startsWith(q) ? 0.9 : 0.6));
      return ok(res, { results });
    }

    const lookup = path.match(/^\/api\/v1\/search\/items\/([^/]+)$/);
    if (method === "GET" && lookup) {
      const who = resolveIdentity(req, url);
      if (who.code) return fail(res, who.status, who.code, denial(who.code));
      let id;
      try {
        id = decodeURIComponent(lookup[1]);
      } catch {
        return fail(res, 400, "VALIDATION_ERROR", "id must be 1 to 200 characters.");
      }
      if (id.length < 1 || id.length > 200) return fail(res, 400, "VALIDATION_ERROR", "id must be 1 to 200 characters.");
      const record = store.getForOwner(who.companyId, who.email, id);
      return record ? ok(res, { result: searchResult(record, 1) }) : fail(res, 404, "NOT_FOUND", "No such item.");
    }

    if (method === "POST" && path === "/api/v1/subject/merge") return subjectMerge(req, res);
    if (method === "POST" && path === ORG_EXPORT_PATH) return orgExport(req, res);
    if (method === "POST" && path === ORG_OFFBOARD_PATH) return orgOffboard(req, res);

    // ── the framed page's own backend ────────────────────────────────────
    if (method === "POST" && path === "/adapter/launch") return launch(req, res);

    return fail(res, 404, "NOT_FOUND", "Not found.");
  }

  async function handle(req, res) {
    let url;
    try {
      url = new URL(req.url ?? "/", "http://adapter.invalid");
    } catch {
      return fail(res, 400, "BAD_REQUEST", "Unreadable request.");
    }
    // A trailing slash is the same path, answered here: never a redirect.
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = req.method ?? "GET";
    if (!ALLOWED_METHODS.has(method)) {
      return fail(res, 405, "METHOD_NOT_ALLOWED", "Method not allowed.", { allow: "GET, POST" });
    }
    try {
      return await route(req, res, url, path, method);
    } catch {
      onEvent({ type: "unhandled", path });
      if (!res.headersSent) return fail(res, 500, "INTERNAL_ERROR", "Something went wrong.");
      return res.end();
    }
  }
  // The offboarding queue: the entry point runs `runDue()` every minute; tests drive it by hand.
  handle.offboarding = offboarding;
  handle.store = store;
  handle.ledger = ledger;
  /**
   * Everything this process must not lose, as plain JSON: the access records,
   * the ledger, the merge history and the offboarding queue. A deployment
   * saves it to its database and passes it back as `initialState` on start.
   * It names people: store it, never log it.
   */
  handle.exportState = () => ({
    version: STATE_VERSION,
    slug: config.slug,
    exportedAt: new Date(clock()).toISOString(),
    records: store.exportState(),
    ledger: ledger.exportState(),
    merges: [...merges].map(([key, answer]) => [key, JSON.parse(JSON.stringify(answer))]),
    foldedInto: [...foldedInto],
    offboarding: offboarding.exportState(),
  });
  /** Run reconciliation (reconcile.mjs) over this handler's ledger. `checkMember` is optional. */
  handle.reconcile = ({ checkMember } = {}) => reconcile({ ledger, connector, checkMember, now: clock, onEvent });
  return handle;
}
