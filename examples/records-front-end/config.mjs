/**
 * The records front end's OWN configuration. Every variable is prefixed
 * `RECORDS_` and belongs to this process; the workspace never reads any of them.
 *
 * Same rules as builder-adapter/config.mjs and embedded-team-app/config.mjs:
 * Zod, fail closed, refuse to boot on a missing or reused key, https origins
 * only, and never echo a value (an issue names the VARIABLE and the rule,
 * because the values are secrets).
 *
 * The vendor settings are validated just as hard, because some of them end up
 * inside an Airtable formula: a field name is written into `{...}` in
 * `filterByFormula`, so a field name that could close the brace is refused
 * here, at startup, rather than escaped later.
 */
import { z } from "zod";

import { SERVICE_SLUG_PATTERN, isLoopbackHost } from "../embedded-team-app/config.mjs";

/** The vendors this example has a transport for. Zapier Tables is the same model, not included. */
export const SUPPORTED_VENDORS = Object.freeze(["airtable"]);

/**
 * A field name we are willing to put inside `{...}` in a formula and use as a
 * JSON key. Letters, digits, space, `_`, `.` and `-`; no braces, quotes,
 * backslashes or anything else with meaning in a formula. Rename a column
 * that does not fit rather than loosening this.
 */
export const FIELD_NAME_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9 _.-]{0,62}[A-Za-z0-9_.-])?$/;

/** Airtable ids: a three letter prefix and 14 letters or digits [unverified: Airtable does not publish the format]. */
export const AIRTABLE_BASE_ID_PATTERN = /^app[A-Za-z0-9]{14}$/;
export const AIRTABLE_TABLE_ID_PATTERN = /^tbl[A-Za-z0-9]{14}$/;

const MAX_EXTRA_FIELDS = 10;

const secretString = z
  .string()
  .trim()
  .min(24, "must be at least 24 characters")
  .max(512, "is implausibly long");

const boolString = z
  .union([z.literal("true"), z.literal("false")])
  .transform((value) => value === "true");

const fieldName = z.string().trim().regex(FIELD_NAME_PATTERN, "must be 1-64 letters, digits, space, _ . or -");

const rawEnvSchema = z.object({
  RECORDS_PORT: z.coerce.number().int().min(1).max(65535).default(4804),
  RECORDS_SERVICE_SLUG: z
    .string()
    .trim()
    .regex(SERVICE_SLUG_PATTERN, "must be 3-32 lowercase letters/digits")
    .default("records"),
  /** What the workspace shows in its top bar. */
  RECORDS_DISPLAY_NAME: z.string().trim().min(2).max(60).default("Records"),
  /** The line under the name on members' home screens: about 30 characters. */
  RECORDS_TAGLINE: z.string().trim().min(1).max(90).default("Your team's records, in Workspace"),

  // ── the workspace side: identical in meaning to embedded-team-app ─────────
  RECORDS_EMBED_KEY: secretString,
  RECORDS_EMBED_KEY_PREVIOUS: secretString.optional(),
  RECORDS_WORKSPACE_ORIGIN: z.string().trim().min(8).max(200),
  RECORDS_WORKSPACE_API_KEY: secretString,
  RECORDS_SIGNING_KEY: secretString,
  RECORDS_SIGNING_KEY_NEXT: secretString.optional(),
  RECORDS_OFFBOARD_GRACE_HOURS: z.coerce.number().int().min(0).max(504).default(168),
  RECORDS_AUTHORIZE_TIMEOUT_MS: z.coerce.number().int().min(250).max(10_000).default(2_000),
  RECORDS_ALLOW_INSECURE_LOOPBACK: boolString.default(false),

  // ── the vendor side ────────────────────────────────────────────────────────
  RECORDS_VENDOR: z.enum(SUPPORTED_VENDORS),
  /** How long one vendor call may take before it is a refusal. */
  RECORDS_VENDOR_TIMEOUT_MS: z.coerce.number().int().min(250).max(20_000).default(5_000),
  /** The column holding the Workspace companyId. Set server side on every create; every read filters on it. */
  RECORDS_ORG_FIELD: fieldName,
  /** The column holding the creator's email. Set server side on every create. */
  RECORDS_OWNER_FIELD: fieldName,
  /** The column shown as each record's title, and the one field a create must send. */
  RECORDS_TITLE_FIELD: fieldName,
  /** OPTIONAL comma separated text columns a create may also set. Nothing else is writable. */
  RECORDS_EXTRA_FIELDS: z.string().trim().max(1_000).optional(),

  // Airtable (transport.mjs). Required when RECORDS_VENDOR=airtable.
  RECORDS_AIRTABLE_API_BASE: z.string().trim().min(8).max(200).default("https://api.airtable.com"),
  /** A personal access token scoped to ONE base, with data.records:read and data.records:write [unverified scope names]. */
  RECORDS_AIRTABLE_TOKEN: secretString.optional(),
  RECORDS_AIRTABLE_BASE_ID: z.string().trim().regex(AIRTABLE_BASE_ID_PATTERN, "must look like app followed by 14 letters or digits").optional(),
  RECORDS_AIRTABLE_TABLE_ID: z.string().trim().regex(AIRTABLE_TABLE_ID_PATTERN, "must look like tbl followed by 14 letters or digits").optional(),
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
    issues.push(`${name}: must be https (http only for loopback, with RECORDS_ALLOW_INSECURE_LOOPBACK=true)`);
    return null;
  } catch {
    issues.push(`${name}: is not a valid absolute URL`);
    return null;
  }
}

/** The comma separated extra fields, each checked like any other field name. */
function parseExtraFields(value, issues) {
  if (!value) return [];
  const names = value
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  if (names.length > MAX_EXTRA_FIELDS) issues.push(`RECORDS_EXTRA_FIELDS: at most ${MAX_EXTRA_FIELDS} fields`);
  for (const name of names) {
    if (!FIELD_NAME_PATTERN.test(name)) {
      issues.push("RECORDS_EXTRA_FIELDS: each must be 1-64 letters, digits, space, _ . or -");
      break;
    }
  }
  return names;
}

/**
 * Parse an env-shaped object into the frozen config the app runs on.
 * `{ ok: false, issues }` rather than a throw, so the caller decides how loudly to fail.
 */
export function parseRecordsConfig(env) {
  const parsed = rawEnvSchema.safeParse(env);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`),
    };
  }
  const raw = parsed.data;
  const issues = [];
  const loopback = raw.RECORDS_ALLOW_INSECURE_LOOPBACK;

  const workspaceOrigin = parseOrigin("RECORDS_WORKSPACE_ORIGIN", raw.RECORDS_WORKSPACE_ORIGIN, loopback, issues);

  // The three identity-bearing columns and every extra column are distinct,
  // compared without case because Airtable field names are not case
  // sensitive in formulas [unverified]. An extra field that IS the org or
  // owner column would let a request body write the tenant.
  const extraFields = parseExtraFields(raw.RECORDS_EXTRA_FIELDS, issues);
  const columns = [
    ["RECORDS_ORG_FIELD", raw.RECORDS_ORG_FIELD],
    ["RECORDS_OWNER_FIELD", raw.RECORDS_OWNER_FIELD],
    ["RECORDS_TITLE_FIELD", raw.RECORDS_TITLE_FIELD],
    ...extraFields.map((name) => ["RECORDS_EXTRA_FIELDS", name]),
  ];
  for (let i = 0; i < columns.length; i += 1) {
    for (let j = 0; j < i; j += 1) {
      if (columns[i][1].toLowerCase() === columns[j][1].toLowerCase()) {
        issues.push(`${columns[i][0]}: must name a different column from ${columns[j][0]}`);
      }
    }
  }

  let vendor = null;
  if (raw.RECORDS_VENDOR === "airtable") {
    for (const name of ["RECORDS_AIRTABLE_TOKEN", "RECORDS_AIRTABLE_BASE_ID", "RECORDS_AIRTABLE_TABLE_ID"]) {
      if (!raw[name]) issues.push(`${name}: is required when RECORDS_VENDOR=airtable`);
    }
    const apiBase = parseOrigin("RECORDS_AIRTABLE_API_BASE", raw.RECORDS_AIRTABLE_API_BASE, loopback, issues);
    if (apiBase && workspaceOrigin && apiBase === workspaceOrigin) {
      issues.push("RECORDS_AIRTABLE_API_BASE: must differ from RECORDS_WORKSPACE_ORIGIN");
    }
    vendor = Object.freeze({
      name: "airtable",
      apiBase,
      token: raw.RECORDS_AIRTABLE_TOKEN,
      baseId: raw.RECORDS_AIRTABLE_BASE_ID,
      tableId: raw.RECORDS_AIRTABLE_TABLE_ID,
      timeoutMs: raw.RECORDS_VENDOR_TIMEOUT_MS,
    });
  }

  // Every secret is distinct. A reused key turns one leak into two, and a
  // vendor token equal to a workspace key would hand the client's data to
  // whoever holds the other.
  const secrets = [
    ["RECORDS_EMBED_KEY", raw.RECORDS_EMBED_KEY],
    ["RECORDS_EMBED_KEY_PREVIOUS", raw.RECORDS_EMBED_KEY_PREVIOUS],
    ["RECORDS_WORKSPACE_API_KEY", raw.RECORDS_WORKSPACE_API_KEY],
    ["RECORDS_SIGNING_KEY", raw.RECORDS_SIGNING_KEY],
    ["RECORDS_SIGNING_KEY_NEXT", raw.RECORDS_SIGNING_KEY_NEXT],
    ["RECORDS_AIRTABLE_TOKEN", raw.RECORDS_AIRTABLE_TOKEN],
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
      port: raw.RECORDS_PORT,
      slug: raw.RECORDS_SERVICE_SLUG,
      displayName: raw.RECORDS_DISPLAY_NAME,
      tagline: raw.RECORDS_TAGLINE,
      embedKeys: Object.freeze([raw.RECORDS_EMBED_KEY, raw.RECORDS_EMBED_KEY_PREVIOUS].filter(Boolean)),
      workspaceOrigin,
      workspaceApiKey: raw.RECORDS_WORKSPACE_API_KEY,
      signingKeys: Object.freeze([raw.RECORDS_SIGNING_KEY, raw.RECORDS_SIGNING_KEY_NEXT].filter(Boolean)),
      offboardGraceMs: raw.RECORDS_OFFBOARD_GRACE_HOURS * 60 * 60_000,
      authorizeTimeoutMs: raw.RECORDS_AUTHORIZE_TIMEOUT_MS,
      allowInsecureLoopback: loopback,
      fields: Object.freeze({
        org: raw.RECORDS_ORG_FIELD,
        owner: raw.RECORDS_OWNER_FIELD,
        title: raw.RECORDS_TITLE_FIELD,
        extra: Object.freeze(extraFields),
      }),
      vendor,
    }),
  };
}
