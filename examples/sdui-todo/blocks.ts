/**
 * Server-driven UI — the block vocabulary (reference implementation).
 *
 * This is the JSON contract a headless service returns from `/api/v1/pages/{id}`.
 * The workspace renders it natively; the service ships no UI of its own.
 *
 * It is exactly the vocabulary XRAY Workspace accepts — nine block types, the
 * token lists and limits below — and nothing more. The workspace validates
 * every page on its way through and refuses the WHOLE page if one field is
 * off, so a sample that allowed more would teach you to ship pages that fail.
 * `contract/page-document.schema.json` is the same contract as JSON Schema,
 * and `todo-contract.test.ts` holds this file to the workspace's own verdicts
 * in `contract/workspace-v1.json`.
 *
 * The app's own organization (and XRAY's platform admins) see why a page was
 * refused, field by field, in place of the page: for example
 * "The service returned an invalid page (schema: blocks.2.accent: …)".
 *
 * Design rule: styling is TOKENS ONLY. A block never carries a hex
 * colour or CSS — it picks a semantic `accent`, `icon` or `emphasis`
 * from a fixed allowlist and the shell owns every actual style rule.
 */

import { z } from "zod";

/* ------------------------------------------------------------------ tokens */

/**
 * Card accents. The shell maps each to a real colour. These are the exact
 * values XRAY Workspace accepts (`contract/workspace-v1.json` →
 * `sdui.blocks.accents`); anything else and the whole page is refused.
 */
export const AccentToken = z.enum(["neutral", "brand", "success", "warning", "danger", "info"]);
export type AccentToken = z.infer<typeof AccentToken>;

/** Card icons the workspace accepts (`sdui.blocks.icons`). */
export const IconToken = z.enum([
  "activity",
  "alert",
  "bell",
  "calendar",
  "chart",
  "check",
  "clock",
  "file",
  "folder",
  "inbox",
  "info",
  "link",
  "list",
  "mail",
  "search",
  "settings",
  "star",
  "tag",
  "user",
  "users",
  "warning",
  "zap",
]);
export type IconToken = z.infer<typeof IconToken>;

export const Emphasis = z.enum(["default", "strong", "muted"]);
export type Emphasis = z.infer<typeof Emphasis>;

/** The workspace's ceilings (`sdui.blocks.limits`). */
export const LIMITS = {
  blocks: 200,
  listItems: 500,
  tableRows: 500,
  tableColumns: 24,
  formFields: 40,
} as const;

/* -------------------------------------------------------- safe primitives */

/**
 * A workspace-relative path, and nothing else. `"/settings"` yes;
 * `"//evil.example"`, `"/\evil.example"` and `"javascript:…"` no — the first
 * two are protocol-relative URLs that most routers and browsers will follow
 * off-origin, which turns any block a service controls into an open redirect.
 *
 * This is the SAME rule the workspace enforces on every document it renders
 * (its `deepLinkSchema`; `todo-contract.test.ts` checks the two agree). It is duplicated
 * here on purpose: this file is the contract a service validates its OWN output
 * against, and a service that ships a link the workspace will reject should
 * find out in its own tests, not in production. Keep the two in step.
 */
/**
 * Markdown a service returns for a `text` block.
 *
 * The field used to be a bare `z.string()` under a comment reading
 * "Constrained markdown — bold/italic/links only, never raw HTML". The comment
 * was not the constraint; this is. Same trap `deepLink` carried.
 *
 * ── WHAT THIS DOES NOT DO, deliberately
 *
 * The workspace's own scanner (`checkSafeMarkdown`) additionally normalizes every link, image, autolink and
 * reference-definition target — angle-bracket unwrap, entity decode, percent
 * decode, control-character strip — and holds them to a positive scheme
 * allowlist, so `javascript:` cannot masquerade as a relative path however it
 * is dressed up. That is 139 lines of security code and it is NOT reproduced
 * here.
 *
 * Copying a HALF of it would be worse than copying none: a service would
 * believe it had link safety it does not have. So this schema screens raw HTML
 * — cheap, self-contained, and exactly what the comment claimed — and stops
 * there. The workspace still runs the full scanner on every document it
 * renders, so an unsafe LINK is refused at the boundary either way; your
 * service simply will not find out until then. `todo-contract.test.ts` pins
 * this gap so it stays deliberate rather than becoming a surprise.
 */
const RAW_HTML = /<\s*[a-zA-Z/!]/;

/** Matches the workspace's own ceiling (`MAX_MARKDOWN_CHARS`). */
export const MAX_MARKDOWN_CHARS = 8_000;

export const SafeMarkdown = z
  .string()
  .max(MAX_MARKDOWN_CHARS)
  .refine((v) => !RAW_HTML.test(v), { message: "markdown must not contain raw HTML" });
export type SafeMarkdown = z.infer<typeof SafeMarkdown>;

/**
 * The URL parser REMOVES tab/LF/CR wherever they appear and strips leading and
 * trailing controls, so `"/\t/evil.example"` is `"//evil.example"` once a
 * browser reads it. Refuse every control and whitespace character outright
 * (as the workspace's own in-app path check does).
 */
// eslint-disable-next-line no-control-regex -- matching control chars is the point
const CONTROL_OR_WHITESPACE = /[\u0000-\u001F\u007F-\u009F\s]/;
const PROBE_ORIGIN = "https://in-app-path.invalid";

function isWorkspaceRelativePath(v: string): boolean {
  if (!v.startsWith("/") || v.startsWith("//") || v.includes("\\")) return false;
  if (CONTROL_OR_WHITESPACE.test(v)) return false;
  try {
    return new URL(v, PROBE_ORIGIN).origin === PROBE_ORIGIN;
  } catch {
    return false;
  }
}

export const DeepLink = z.string().max(2048).refine(isWorkspaceRelativePath, {
  message:
    "deepLink must be a workspace-relative path (start with / but not // or /\\, no whitespace or control characters)",
});
export type DeepLink = z.infer<typeof DeepLink>;

/* --------------------------------------------------------- plain text */

/**
 * Every field except a `text` block's `md` is plain text. The workspace
 * escapes it anyway, and also refuses it outright if it holds anything that
 * opens a tag.
 */
const RAW_MARKUP = /<\s*[a-zA-Z/!]/;
const plainText = (max: number, min = 0) =>
  z
    .string()
    .min(min)
    .max(max)
    .refine((v) => !RAW_MARKUP.test(v), {
      message: "plain-text fields must not contain raw HTML/markup",
    });

/* ----------------------------------------------------------------- actions */

/**
 * An action id becomes part of `POST /api/v1/actions/{id}`, so the workspace
 * allows letters, digits, `-` and `_` only. To carry a target, join with a
 * separator from that set: `complete--t3`, not `complete:t3`.
 */
export const ActionId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+$/, "action id must be [a-zA-Z0-9_-] (no path separators)");

/**
 * A button. The shell renders it; clicking POSTs to `/api/v1/actions/{id}`
 * through the workspace with an Idempotency-Key. `style` is required.
 */
export const ActionRef = z.object({
  id: ActionId,
  label: plainText(200, 1),
  style: z.enum(["primary", "secondary", "danger"]),
  /** The shell asks for confirmation with this copy before firing. */
  confirm: plainText(500).optional(),
});
export type ActionRef = z.infer<typeof ActionRef>;

/* ------------------------------------------------------------ form fields */

/** Input types a page may collect. There is no `password`, by design. */
export const FieldType = z.enum(["text", "number", "email", "select", "textarea", "date"]);
export type FieldType = z.infer<typeof FieldType>;

/**
 * The workspace refuses a field whose name or label asks for a credential
 * (password, API key, card number, one-time code, …): a third-party page
 * collecting those is how phishing looks.
 */
const CREDENTIAL_SOLICITATION =
  /\b(password|passwd|passcode|secret|api[\s_-]?key|private[\s_-]?key|credit[\s_-]?card|card[\s_-]?number|\bcvv\b|\bcvc\b|\bssn\b|social[\s_-]?security|seed[\s_-]?phrase|mnemonic|one[\s_-]?time[\s_-]?(code|password)|\botp\b|2fa[\s_-]?code|mfa[\s_-]?code|routing[\s_-]?number|account[\s_-]?number|pin\b)/i;

/** One form field. Its value reaches your action under `name`. */
export const Field = z
  .object({
    name: z.string().min(1).max(128),
    label: plainText(200, 1),
    type: FieldType,
    required: z.boolean().optional(),
    /** For `select`: the choices, as plain strings. */
    options: z.array(plainText(200)).max(100).optional(),
  })
  .refine((f) => !CREDENTIAL_SOLICITATION.test(f.name) && !CREDENTIAL_SOLICITATION.test(f.label), {
    message: "form fields must not solicit passwords or other credentials",
  });
export type Field = z.infer<typeof Field>;

/* ------------------------------------------------------------------ blocks */

const HeadingBlock = z.object({
  type: z.literal("heading"),
  text: plainText(500, 1),
  level: z.union([z.literal(2), z.literal(3)]),
});

const TextBlock = z.object({
  type: z.literal("text"),
  /** Constrained markdown — never raw HTML. Enforced, not just documented. */
  md: SafeMarkdown,
});

const StatBlock = z.object({
  type: z.literal("stat"),
  label: plainText(200),
  value: plainText(200),
  trend: z.enum(["up", "down", "flat"]).optional(),
  emphasis: Emphasis.optional(),
});

const TableBlock = z.object({
  type: z.literal("table"),
  columns: z
    .array(z.object({ key: z.string().max(128), label: plainText(200) }))
    .max(LIMITS.tableColumns),
  rows: z
    .array(z.record(z.string(), z.union([plainText(2000), z.number(), z.boolean(), z.null()])))
    .max(LIMITS.tableRows),
  /** Buttons shown on every row. */
  rowActions: z.array(ActionRef).max(10).optional(),
});

const ListItem = z.object({
  title: plainText(500),
  body: plainText(2000).optional(),
  /**
   * Makes the row's text a link. Workspace-relative only; to open another of
   * your pages use `/svc/<your slug>/<page id>` — the page id need not be in
   * your page list, so a detail page per record works.
   */
  deepLink: DeepLink.optional(),
  /** Buttons on the row (outside the link). */
  actions: z.array(ActionRef).max(10).optional(),
});

/** A list. An empty `items` is fine; say so in a `text` block if it helps. */
const ListBlock = z.object({
  type: z.literal("list"),
  items: z.array(ListItem).max(LIMITS.listItems),
});

const CardBlock = z.object({
  type: z.literal("card"),
  title: plainText(500),
  body: plainText(2000).optional(),
  icon: IconToken.optional(),
  accent: AccentToken.optional(),
  actions: z.array(ActionRef).max(10).optional(),
});

/**
 * An image. The workspace shows it only from an https origin registered for
 * your app; any other origin refuses the page (`contract/workspace-v1.json`
 * has both cases). This file cannot know your origin, so check it yourself.
 */
const MediaBlock = z.object({
  type: z.literal("media"),
  url: z.string().url().max(2048),
  alt: plainText(500),
});

const FormBlock = z.object({
  type: z.literal("form"),
  fields: z.array(Field).max(LIMITS.formFields),
  submit: ActionRef,
});

/** A row of buttons — at least one. */
const ActionsBlock = z.object({
  type: z.literal("actions"),
  buttons: z.array(ActionRef).min(1).max(20),
});

export const Block = z.discriminatedUnion("type", [
  HeadingBlock,
  TextBlock,
  StatBlock,
  TableBlock,
  ListBlock,
  CardBlock,
  MediaBlock,
  FormBlock,
  ActionsBlock,
]);
export type Block = z.infer<typeof Block>;

/* --------------------------------------------------------------- documents */

export const PageDocument = z.object({
  blockVersion: z.literal("v1"),
  /** The page's name. The workspace shows it in its top bar. */
  title: plainText(300, 1),
  /** One plain line on what the page is for; the workspace shows it right under the bar. */
  subtitle: plainText(500).optional(),
  blocks: z.array(Block).max(LIMITS.blocks),
  nextCursor: z.string().max(1024).optional(),
});
export type PageDocument = z.infer<typeof PageDocument>;

/** One entry of `GET /api/v1/pages` — the tabs the workspace shows. */
export const PageRef = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
});
export type PageRef = z.infer<typeof PageRef>;

/** `POST /api/v1/actions/{id}` result. */
export const ActionResult = z.object({
  ok: z.boolean(),
  /** Plain text the shell shows after the action. */
  message: z
    .string()
    .max(300)
    .regex(/^[^<]*$/, "plain text only")
    .optional(),
  /** Blocks to swap in for the page's blocks, validated like a page. */
  patch: z.array(Block).max(LIMITS.blocks).optional(),
  /** Ask the shell to fetch the page again. */
  refresh: z.boolean().optional(),
});
export type ActionResult = z.infer<typeof ActionResult>;
