/**
 * The adapter's OWN configuration. Every variable is prefixed `ADAPTER_` and
 * belongs to this process; the workspace never reads any of them.
 *
 * Same rules as embedded-team-app/config.mjs, which this mirrors: Zod, fail
 * closed, refuse to boot on a missing or reused key, and never echo a value
 * (issue strings name the VARIABLE and the rule, because the values are
 * secrets). The builder's settings are validated the same way, so a typo in an
 * app id or an http origin stops the process instead of reaching a member.
 */
import { z } from "zod";

import { SERVICE_SLUG_PATTERN, isLoopbackHost } from "../embedded-team-app/config.mjs";
import { isRealTenant } from "../embedded-team-app/identity-token.mjs";
import { CREDENTIAL_TYPES } from "./connectors/base44.mjs";
import { isIdentityProviderHost } from "./connectors/connector.mjs";

/** The builders this adapter has a connector for. Zite is a design note, not a connector (connectors/README.md). */
export const SUPPORTED_BUILDERS = Object.freeze(["base44"]);

const secretString = z
  .string()
  .trim()
  .min(24, "must be at least 24 characters")
  .max(512, "is implausibly long");

const boolString = z
  .union([z.literal("true"), z.literal("false")])
  .transform((value) => value === "true");

/** A Base44 role name: plain, short, and never something that could smuggle a path or a header. */
const roleName = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9_-]{0,31}$/, "must be 1-32 lowercase letters, digits, - or _");

const rawEnvSchema = z.object({
  ADAPTER_PORT: z.coerce.number().int().min(1).max(65535).default(4803),
  ADAPTER_SERVICE_SLUG: z
    .string()
    .trim()
    .regex(SERVICE_SLUG_PATTERN, "must be 3-32 lowercase letters/digits")
    .default("builderadapter"),
  /** What the workspace shows in its top bar, and what the access records name. */
  ADAPTER_DISPLAY_NAME: z.string().trim().min(1).max(60).default("Builder app"),
  /** The line under the name on members' home screens: about 30 characters. */
  ADAPTER_TAGLINE: z.string().trim().min(1).max(90).default("An AI builder app, inside Workspace"),

  // ── the workspace side: identical in meaning to embedded-team-app ─────────
  ADAPTER_EMBED_KEY: secretString,
  ADAPTER_EMBED_KEY_PREVIOUS: secretString.optional(),
  ADAPTER_WORKSPACE_ORIGIN: z.string().trim().min(8).max(200),
  ADAPTER_WORKSPACE_API_KEY: secretString,
  ADAPTER_SIGNING_KEY: secretString,
  ADAPTER_SIGNING_KEY_NEXT: secretString.optional(),
  ADAPTER_OFFBOARD_GRACE_HOURS: z.coerce.number().int().min(0).max(504).default(168),
  ADAPTER_AUTHORIZE_TIMEOUT_MS: z.coerce.number().int().min(250).max(10_000).default(2_000),
  ADAPTER_ALLOW_INSECURE_LOOPBACK: boolString.default(false),

  // ── the builder side ───────────────────────────────────────────────────────
  ADAPTER_BUILDER: z.enum(SUPPORTED_BUILDERS),
  /** The ONLY origin the adapter will frame, and the only one a sign-in link may point at. */
  ADAPTER_BUILDER_APP_ORIGIN: z.string().trim().min(8).max(200),

  // Base44 (connectors/base44.mjs). Required when ADAPTER_BUILDER=base44.
  /** Base44's API host. Not confirmed against the live API: see connectors/base44.mjs. */
  ADAPTER_BASE44_API_BASE: z.string().trim().min(8).max(200).optional(),
  ADAPTER_BASE44_APP_ID: z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/, "must be letters, digits, - or _").optional(),
  ADAPTER_BASE44_API_KEY: secretString.optional(),
  /**
   * Which kind of credential ADAPTER_BASE44_API_KEY is. A personal access
   * token works on Base44's Builder plan and up; a workspace API key needs
   * Enterprise (Base44 changelog, 2026). Sent differently, so it is never guessed.
   */
  ADAPTER_BASE44_CREDENTIAL: z.enum(CREDENTIAL_TYPES).optional(),
  ADAPTER_BASE44_WORKSPACE_ID: z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/, "must be letters, digits, - or _").optional(),
  ADAPTER_BASE44_TARGET: z.enum(["live_site", "latest_preview", "live_preview"]).default("live_site"),
  /** The Base44 role a Workspace OWNER or ADMIN gets. Confirm the names in your Base44 app. */
  ADAPTER_BASE44_ADMIN_ROLE: roleName.default("admin"),
  /** The Base44 role everyone else gets. */
  ADAPTER_BASE44_MEMBER_ROLE: roleName.default("user"),

  // ── upkeep: reconcile.mjs and health-check.mjs ─────────────────────────────
  /** How often the provisioning ledger is reconciled, in minutes. */
  ADAPTER_RECONCILE_MINUTES: z.coerce.number().int().min(5).max(1440).default(60),
  /**
   * This adapter's own public origin (where /embed is served). Optional; the
   * health check uses it to confirm the builder app lets the adapter frame it.
   */
  ADAPTER_PUBLIC_ORIGIN: z.string().trim().min(8).max(200).optional(),
  /**
   * An ORDINARY member of the builder app (not its owner or an editor) the
   * health check signs in to prove a mint still works. Optional; without it
   * the health check skips the mint and says so.
   */
  ADAPTER_HEALTH_MEMBER_EMAIL: z.string().trim().toLowerCase().email().max(254).optional(),

  // ── tenancy ─────────────────────────────────────────────────────────────────
  /**
   * The ONE Workspace organization (companyId) whose members may be signed
   * into the builder app. Optional in this reference; a deployment for a
   * client sets it (docs/decisions/0001). A launch from any other
   * organization is refused before the Workspace or the builder is asked.
   * The records routes are not locked: certification uses synthetic
   * organizations there, and they never reach the builder.
   */
  ADAPTER_COMPANY_ID: z.string().trim().min(1).max(64).optional(),
});

/**
 * An origin, https only (or loopback http when explicitly opted in).
 * Returns the normalized origin, or pushes an issue and returns null.
 */
function parseOrigin(name, value, allowLoopback, issues) {
  try {
    const url = new URL(value);
    if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
      issues.push(`${name}: must be an origin only (no path, query, fragment or credentials)`);
      return null;
    }
    if (url.protocol === "https:") return url.origin;
    if (url.protocol === "http:" && isLoopbackHost(url.hostname) && allowLoopback) return url.origin;
    issues.push(`${name}: must be https (http only for loopback, with ADAPTER_ALLOW_INSECURE_LOOPBACK=true)`);
    return null;
  } catch {
    issues.push(`${name}: is not a valid absolute URL`);
    return null;
  }
}

/**
 * Parse an env-shaped object into the frozen config the adapter runs on.
 * `{ ok: false, issues }` rather than a throw, so the caller decides how loudly to fail.
 */
export function parseAdapterConfig(env) {
  const parsed = rawEnvSchema.safeParse(env);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`),
    };
  }
  const raw = parsed.data;
  const issues = [];
  const loopback = raw.ADAPTER_ALLOW_INSECURE_LOOPBACK;

  const workspaceOrigin = parseOrigin("ADAPTER_WORKSPACE_ORIGIN", raw.ADAPTER_WORKSPACE_ORIGIN, loopback, issues);
  const builderOrigin = parseOrigin("ADAPTER_BUILDER_APP_ORIGIN", raw.ADAPTER_BUILDER_APP_ORIGIN, loopback, issues);
  if (workspaceOrigin && builderOrigin && workspaceOrigin === builderOrigin) {
    issues.push("ADAPTER_BUILDER_APP_ORIGIN: must differ from ADAPTER_WORKSPACE_ORIGIN");
  }
  const publicOrigin = raw.ADAPTER_PUBLIC_ORIGIN
    ? parseOrigin("ADAPTER_PUBLIC_ORIGIN", raw.ADAPTER_PUBLIC_ORIGIN, loopback, issues)
    : null;
  // An identity provider's sign in page refuses to be framed (X-Frame-Options:
  // DENY), so a builder origin that IS one can never work inside Workspace.
  if (builderOrigin && isIdentityProviderHost(new URL(builderOrigin).hostname)) {
    issues.push("ADAPTER_BUILDER_APP_ORIGIN: is an identity provider's sign in page, which cannot be framed (connectors/README.md)");
  }

  // A placeholder or synthetic id can never be a client's organization.
  if (raw.ADAPTER_COMPANY_ID !== undefined && !isRealTenant(raw.ADAPTER_COMPANY_ID)) {
    issues.push("ADAPTER_COMPANY_ID: must be a real Workspace organization id, not a demo or placeholder");
  }

  let builder = null;
  if (raw.ADAPTER_BUILDER === "base44") {
    for (const name of [
      "ADAPTER_BASE44_API_BASE",
      "ADAPTER_BASE44_APP_ID",
      "ADAPTER_BASE44_API_KEY",
      "ADAPTER_BASE44_CREDENTIAL",
      "ADAPTER_BASE44_WORKSPACE_ID",
    ]) {
      if (!raw[name]) issues.push(`${name}: is required when ADAPTER_BUILDER=base44`);
    }
    const apiBase = raw.ADAPTER_BASE44_API_BASE
      ? parseOrigin("ADAPTER_BASE44_API_BASE", raw.ADAPTER_BASE44_API_BASE, loopback, issues)
      : null;
    if (raw.ADAPTER_BASE44_ADMIN_ROLE === raw.ADAPTER_BASE44_MEMBER_ROLE) {
      // Not an error in Base44's eyes, but almost always a mistake: it would
      // make every member an admin, or every admin a member, silently.
      issues.push("ADAPTER_BASE44_ADMIN_ROLE: must differ from ADAPTER_BASE44_MEMBER_ROLE");
    }
    builder = Object.freeze({
      name: "base44",
      apiBase,
      appId: raw.ADAPTER_BASE44_APP_ID,
      apiKey: raw.ADAPTER_BASE44_API_KEY,
      credential: raw.ADAPTER_BASE44_CREDENTIAL,
      workspaceId: raw.ADAPTER_BASE44_WORKSPACE_ID,
      target: raw.ADAPTER_BASE44_TARGET,
      roles: Object.freeze({ admin: raw.ADAPTER_BASE44_ADMIN_ROLE, member: raw.ADAPTER_BASE44_MEMBER_ROLE }),
    });
  }

  // Every secret is distinct. A reused key turns one leak into two, and an
  // embed key equal to the API key would let a browser-visible-adjacent
  // credential stand in for the platform's.
  const secrets = [
    ["ADAPTER_EMBED_KEY", raw.ADAPTER_EMBED_KEY],
    ["ADAPTER_EMBED_KEY_PREVIOUS", raw.ADAPTER_EMBED_KEY_PREVIOUS],
    ["ADAPTER_WORKSPACE_API_KEY", raw.ADAPTER_WORKSPACE_API_KEY],
    ["ADAPTER_SIGNING_KEY", raw.ADAPTER_SIGNING_KEY],
    ["ADAPTER_SIGNING_KEY_NEXT", raw.ADAPTER_SIGNING_KEY_NEXT],
    ["ADAPTER_BASE44_API_KEY", raw.ADAPTER_BASE44_API_KEY],
  ].filter(([, value]) => value);
  for (let i = 0; i < secrets.length; i += 1) {
    for (let j = 0; j < i; j += 1) {
      if (secrets[i][1] === secrets[j][1]) issues.push(`${secrets[i][0]}: must differ from ${secrets[j][0]}`);
    }
  }

  if (issues.length > 0) return { ok: false, issues };

  return {
    ok: true,
    config: Object.freeze({
      port: raw.ADAPTER_PORT,
      slug: raw.ADAPTER_SERVICE_SLUG,
      displayName: raw.ADAPTER_DISPLAY_NAME,
      tagline: raw.ADAPTER_TAGLINE,
      embedKeys: Object.freeze([raw.ADAPTER_EMBED_KEY, raw.ADAPTER_EMBED_KEY_PREVIOUS].filter(Boolean)),
      workspaceOrigin,
      workspaceApiKey: raw.ADAPTER_WORKSPACE_API_KEY,
      signingKeys: Object.freeze([raw.ADAPTER_SIGNING_KEY, raw.ADAPTER_SIGNING_KEY_NEXT].filter(Boolean)),
      offboardGraceMs: raw.ADAPTER_OFFBOARD_GRACE_HOURS * 60 * 60_000,
      authorizeTimeoutMs: raw.ADAPTER_AUTHORIZE_TIMEOUT_MS,
      allowInsecureLoopback: loopback,
      builderOrigin,
      builder,
      reconcileMs: raw.ADAPTER_RECONCILE_MINUTES * 60_000,
      healthMemberEmail: raw.ADAPTER_HEALTH_MEMBER_EMAIL ?? null,
      publicOrigin,
      companyId: raw.ADAPTER_COMPANY_ID ?? null,
    }),
  };
}
