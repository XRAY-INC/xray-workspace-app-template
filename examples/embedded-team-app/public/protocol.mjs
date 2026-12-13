/**
 * The embed handshake's message rules — ONE pure module, loaded unchanged by
 * both halves: the browser (`<script type="module">`, same origin) and the
 * node test suite. Sharing the file is the point: the rule the tests assert is
 * literally the rule the browser runs.
 *
 * Zero imports, zero DOM, zero node builtins. Do not add any.
 *
 * Mirrors the Workspace's embed protocol (checked against its real messages:
 * `contract.test.mjs`). The host is the Workspace's embed frame: it listens
 * for our `ready`, mints a short-lived identity token, and posts it back targeted at our origin.
 *
 * Two versions live here. v1 (the token, the theme, `navigate`) works with
 * every workspace. v2 (the bottom half of this file) is opt-in: declared in
 * the manifest, announced in `ready`, and used only for what the workspace's
 * `xray:embed:protocol` answer grants (docs/contract.md, "Embed protocol v2").
 */

export const EMBED_MESSAGE = Object.freeze({
  ready: "xray:embed:ready",
  token: "xray:embed:token",
  theme: "xray:embed:theme",
  navigate: "xray:embed:navigate",
});

/** A JWT bigger than this is not one of ours; refuse before touching it. */
export const MAX_TOKEN_LENGTH = 4096;

/** Three base64url segments. Cheap shape gate before the token leaves the page. */
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** The message we send UP to announce we are loaded and want a token. */
export function readyMessage() {
  return { type: EMBED_MESSAGE.ready };
}

/**
 * The message we send UP whenever we show a different page, so the
 * workspace's address bar follows us: it writes `path` into its own URL as
 * `/svc/<slug>?at=<path>` (a link that reopens this page, and one analytics
 * page view per page). Optional; without it the workspace URL stays
 * `/svc/<slug>`.
 *
 * `path` is our path and query only — never an origin, and never a
 * `#fragment`. Our own `theme` (the workspace set it on the frame URL) is
 * left out, so one page is one link. Never report a path that carries a
 * token or a sign-in code: the workspace drops credential-shaped parameters
 * too, but the rule is yours first.
 *
 * @param {string} pathname `location.pathname`
 * @param {string} [search] `location.search`
 */
export function navigateMessage(pathname, search = "") {
  const params = new URLSearchParams(search);
  params.delete("theme");
  const query = params.toString();
  return { type: EMBED_MESSAGE.navigate, path: `${pathname}${query ? `?${query}` : ""}` };
}

function deny(reason) {
  return { ok: false, reason };
}

/**
 * Decide whether an incoming `message` event carries a token we may use.
 *
 * Both halves of "who sent this" are checked, because either alone is
 * bypassable: `event.origin` alone would accept a message from ANY window at
 * the workspace origin (a popup, a sibling frame the host opened), and
 * `event.source === parent` alone would accept whatever origin happens to be
 * framing us. We require both, plus the shape.
 *
 * Unknown extra keys on the message are IGNORED rather than rejected, so the
 * host can add a field without breaking already-deployed services. The keys
 * we consume are validated strictly.
 *
 * @param {{origin: string, source: unknown, data: unknown}} event
 * @param {{expectedOrigin: string, parentWindow: unknown, selfWindow: unknown}} ctx
 * @returns {{ok: true, token: string} | {ok: false, reason: string}}
 */
export function acceptTokenMessage(event, ctx) {
  const { expectedOrigin, parentWindow, selfWindow } = ctx ?? {};
  if (typeof expectedOrigin !== "string" || expectedOrigin.length === 0) {
    return deny("no_expected_origin");
  }
  // Not framed (or framed by ourselves): there is no host to trust.
  if (!parentWindow || parentWindow === selfWindow) return deny("not_framed");
  if (!event || typeof event !== "object") return deny("shape");
  if (event.origin !== expectedOrigin) return deny("origin");
  if (event.source !== parentWindow) return deny("source");

  const data = event.data;
  if (typeof data !== "object" || data === null || Array.isArray(data)) return deny("shape");
  if (data.type !== EMBED_MESSAGE.token) return deny("type");

  const token = data.token;
  if (typeof token !== "string") return deny("shape");
  if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) return deny("length");
  if (!JWT_SHAPE.test(token)) return deny("shape");

  return { ok: true, token };
}

// ── theme handoff, protocol v1 ──────────────────────────────────────────────
//
// Inside a frame, `prefers-color-scheme` follows the OPERATING SYSTEM, not the
// workspace around you — which is how a light workspace ended up framing a
// dark app. So the host hands its theme over twice:
//
//   1. `?theme=light|dark` on your frame URL, for the first paint. Read it
//      before you paint (this example's server renders it into
//      `<html data-theme>`), so the page never flashes the wrong palette.
//   2. `{ type: "xray:embed:theme", version: 1, mode, tokens, radius, fonts }`,
//      posted after your `ready` and again on every theme change, targeted at
//      your origin. The workspace's own computed colours: apply them and you
//      are painted in the workspace's palette, not an approximation of it.
//
// Everything in that message ends up in CSS, so it is validated as strictly as
// the token: a value that fails its pattern could otherwise smuggle a
// `url(…)` or a `;` into a stylesheet.

/** Every colour the workspace sends. Nothing else is ever applied. */
export const THEME_COLOR_PATTERN = /^hsl\(\d{1,3}(\.\d+)? \d{1,3}(\.\d+)?% \d{1,3}(\.\d+)?%\)$/;

/** The corner radius the workspace sends. */
export const THEME_RADIUS_PATTERN = /^\d{1,3}(\.\d{1,3})?(rem|px)$/;

/** The token names of version 1 — a closed set; a new name comes with a new version. */
export const THEME_TOKEN_NAMES = Object.freeze([
  "background",
  "foreground",
  "card",
  "cardForeground",
  "popover",
  "popoverForeground",
  "primary",
  "primaryForeground",
  "secondary",
  "secondaryForeground",
  "muted",
  "mutedForeground",
  "accent",
  "accentForeground",
  "destructive",
  "destructiveForeground",
  "border",
  "input",
  "ring",
]);

/**
 * The typefaces this app knows how to render, by the names the workspace
 * sends. An app applies a family ONLY if it is on its own list — never a
 * string from a message straight into `font-family`. This example self-hosts
 * neither, so it accepts the names (a valid message) and keeps its own stack.
 */
export const THEME_FONT_ALLOWLIST = Object.freeze({
  body: Object.freeze(["Urbanist"]),
  heading: Object.freeze(["Figtree"]),
});

const THEME_KEYS = ["type", "version", "mode", "tokens", "radius", "fonts"];

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyKeys(value, allowed) {
  return Object.keys(value).every((key) => allowed.includes(key));
}

/**
 * The mode for the FIRST paint, from the frame URL's query — `"light"`,
 * `"dark"`, or null when the workspace did not say (then follow your own
 * default until the message arrives).
 *
 * @param {string} search `location.search`
 * @returns {"light" | "dark" | null}
 */
export function themeFromSearch(search) {
  let value = null;
  try {
    value = new URLSearchParams(search).get("theme");
  } catch {
    return null;
  }
  return value === "light" || value === "dark" ? value : null;
}

/**
 * Decide whether an incoming `message` event is a workspace theme we may apply.
 *
 * The same two sender checks as the token (exact origin AND the parent
 * window), then a STRICT schema: version 1 exactly, no unknown keys at any
 * level, `mode` light or dark, every token a known name whose value matches
 * the colour pattern, the radius its pattern, the fonts this app's allowlist.
 * Any failure refuses the whole message — keep the theme you have.
 *
 * Tokens may be MISSING: the host omits one it could not read rather than
 * sending it malformed. Fall back to your own value for that token.
 *
 * @param {{origin: string, source: unknown, data: unknown}} event
 * @param {{expectedOrigin: string, parentWindow: unknown, selfWindow: unknown}} ctx
 * @returns {{ok: true, theme: {mode: "light" | "dark", tokens: Record<string, string>, radius: string, fonts: {body: string, heading: string}}} | {ok: false, reason: string}}
 */
export function acceptThemeMessage(event, ctx) {
  const { expectedOrigin, parentWindow, selfWindow } = ctx ?? {};
  if (typeof expectedOrigin !== "string" || expectedOrigin.length === 0) {
    return deny("no_expected_origin");
  }
  if (!parentWindow || parentWindow === selfWindow) return deny("not_framed");
  if (!event || typeof event !== "object") return deny("shape");
  if (event.origin !== expectedOrigin) return deny("origin");
  if (event.source !== parentWindow) return deny("source");

  const data = event.data;
  if (!isPlainObject(data)) return deny("shape");
  if (data.type !== EMBED_MESSAGE.theme) return deny("type");
  // A version this code does not know is not an error to shout about — the
  // host may be newer. Ignore it and keep the current theme.
  if (data.version !== 1) return deny("version");
  if (!onlyKeys(data, THEME_KEYS)) return deny("shape");
  if (data.mode !== "light" && data.mode !== "dark") return deny("mode");

  if (!isPlainObject(data.tokens) || !onlyKeys(data.tokens, THEME_TOKEN_NAMES)) {
    return deny("tokens");
  }
  const tokens = {};
  for (const [name, value] of Object.entries(data.tokens)) {
    if (typeof value !== "string" || !THEME_COLOR_PATTERN.test(value)) return deny("color");
    tokens[name] = value;
  }

  if (typeof data.radius !== "string" || !THEME_RADIUS_PATTERN.test(data.radius)) {
    return deny("radius");
  }

  const fonts = data.fonts;
  if (!isPlainObject(fonts) || !onlyKeys(fonts, ["body", "heading"])) return deny("fonts");
  if (
    !THEME_FONT_ALLOWLIST.body.includes(fonts.body) ||
    !THEME_FONT_ALLOWLIST.heading.includes(fonts.heading)
  ) {
    return deny("fonts");
  }

  return {
    ok: true,
    theme: {
      mode: data.mode,
      tokens,
      radius: data.radius,
      fonts: { body: fonts.body, heading: fonts.heading },
    },
  };
}

// ── embed protocol v2 ───────────────────────────────────────────────────────
//
// v2 lets the app use the workspace's own chrome instead of drawing its own:
// one loader for the first paint and the cover between pages (`cover`), the
// member's reading settings (`appearance`), and the workspace's toasts
// (`toasts`). The workspace also serves `shortcut`, `scrim`, `back` and
// `actions`; this example does not use them, and the message names are here
// so the contract test can hold them to the workspace's.
//
// The order is fixed:
//   1. the manifest declares `capabilities.embed.protocol { version: 2, features }`
//      (a reviewed listing change);
//   2. our first `ready` announces `{ version: 2, features }`;
//   3. the workspace answers `xray:embed:protocol { version: 2, features }`
//      BEFORE its theme, then the v2 theme, `appearance` and the token. The
//      answer's `features` is what we may use; nothing else.
//   4. once our first screen is drawn we post `ready { version: 2, painted: true }`,
//      which lifts the workspace's loader.
// A v1 workspace sends its theme with `version: 1` and no `protocol` before
// it: keep your own chrome then. No timer is needed for that.

export const EMBED_PROTOCOL_VERSION = 2;

export const EMBED_V2_MESSAGE = Object.freeze({
  protocol: "xray:embed:protocol",
  leaving: "xray:embed:leaving",
  covered: "xray:embed:covered",
  loading: "xray:embed:loading",
  appearance: "xray:embed:appearance",
  shortcut: "xray:embed:shortcut",
  scrim: "xray:embed:scrim",
  scrimDismiss: "xray:embed:scrim-dismiss",
  bar: "xray:embed:bar",
  back: "xray:embed:back",
  actions: "xray:embed:actions",
  action: "xray:embed:action",
  toast: "xray:embed:toast",
  toastAction: "xray:embed:toast-action",
});

/**
 * What this example asks for. The same list is in its manifest
 * (`server.mjs`): the workspace grants only what the APPROVED manifest
 * declares, whatever a frame asks for.
 */
export const EMBED_V2_FEATURES_WANTED = Object.freeze(["cover", "appearance", "toasts"]);

/** The first `ready` of a v2 app: the announce. */
export function announceMessage(features = EMBED_V2_FEATURES_WANTED) {
  return { type: EMBED_MESSAGE.ready, version: EMBED_PROTOCOL_VERSION, features: [...features] };
}

/** Our screen is drawn: lift the workspace's loader (the first one, or a page change's cover). */
export function paintedMessage() {
  return { type: EMBED_MESSAGE.ready, version: EMBED_PROTOCOL_VERSION, painted: true };
}

/** `cover`: we are about to change page. Wait for `covered` (or 600 ms), then swap. */
export function leavingMessage() {
  return { type: EMBED_V2_MESSAGE.leaving };
}

/** `cover`: the new page is fetching; the workspace shows its loader until `painted`. */
export function loadingMessage() {
  return { type: EMBED_V2_MESSAGE.loading };
}

/** The same sender checks as the token, for every message the host sends. */
function fromHost(event, ctx) {
  const { expectedOrigin, parentWindow, selfWindow } = ctx ?? {};
  if (typeof expectedOrigin !== "string" || expectedOrigin.length === 0) {
    return "no_expected_origin";
  }
  if (!parentWindow || parentWindow === selfWindow) return "not_framed";
  if (!event || typeof event !== "object") return "shape";
  if (event.origin !== expectedOrigin) return "origin";
  if (event.source !== parentWindow) return "source";
  if (!isPlainObject(event.data)) return "shape";
  return null;
}

/**
 * `xray:embed:protocol`: what the workspace granted. Feature names we do not
 * know are dropped, not an error, so a newer workspace never breaks us.
 *
 * @returns {{ok: true, version: number, features: string[]} | {ok: false, reason: string}}
 */
export function acceptProtocolMessage(event, ctx) {
  const sender = fromHost(event, ctx);
  if (sender) return deny(sender);
  const data = event.data;
  if (data.type !== EMBED_V2_MESSAGE.protocol) return deny("type");
  if (data.version !== EMBED_PROTOCOL_VERSION) return deny("version");
  if (!Array.isArray(data.features)) return deny("shape");
  const known = new Set(EMBED_V2_FEATURES_WANTED);
  const features = data.features.filter((name) => typeof name === "string" && known.has(name));
  return { ok: true, version: data.version, features: [...new Set(features)] };
}

/** `xray:embed:covered`: the cover is down, swap the page now. */
export function acceptCoveredMessage(event, ctx) {
  const sender = fromHost(event, ctx);
  if (sender) return deny(sender);
  return event.data.type === EMBED_V2_MESSAGE.covered ? { ok: true } : deny("type");
}

/** The v2 theme's extra tokens: status colours for success and warning states. */
export const THEME_V2_EXTRA_TOKEN_NAMES = Object.freeze(["success", "warning"]);

/**
 * v2's font roles, corrected (v1 named them the wrong way round). Applied
 * only by name from this list, like v1's.
 */
export const THEME_V2_FONT_ALLOWLIST = Object.freeze({
  body: Object.freeze(["Figtree"]),
  heading: Object.freeze(["Urbanist"]),
});

/**
 * A v2 theme (`version: 2`): v1's rules, plus the extra tokens and the
 * corrected fonts. `acceptThemeMessage` above stays v1's, so a v1 app is
 * unchanged.
 */
export function acceptThemeMessageV2(event, ctx) {
  const sender = fromHost(event, ctx);
  if (sender) return deny(sender);
  const data = event.data;
  if (data.type !== EMBED_MESSAGE.theme) return deny("type");
  if (data.version !== EMBED_PROTOCOL_VERSION) return deny("version");
  if (!onlyKeys(data, THEME_KEYS)) return deny("shape");
  if (data.mode !== "light" && data.mode !== "dark") return deny("mode");
  const names = [...THEME_TOKEN_NAMES, ...THEME_V2_EXTRA_TOKEN_NAMES];
  if (!isPlainObject(data.tokens) || !onlyKeys(data.tokens, names)) return deny("tokens");
  const tokens = {};
  for (const [name, value] of Object.entries(data.tokens)) {
    if (typeof value !== "string" || !THEME_COLOR_PATTERN.test(value)) return deny("color");
    tokens[name] = value;
  }
  if (typeof data.radius !== "string" || !THEME_RADIUS_PATTERN.test(data.radius)) {
    return deny("radius");
  }
  const fonts = data.fonts;
  if (!isPlainObject(fonts) || !onlyKeys(fonts, ["body", "heading"])) return deny("fonts");
  if (
    !THEME_V2_FONT_ALLOWLIST.body.includes(fonts.body) ||
    !THEME_V2_FONT_ALLOWLIST.heading.includes(fonts.heading)
  ) {
    return deny("fonts");
  }
  return {
    ok: true,
    theme: { mode: data.mode, tokens, radius: data.radius, fonts: { ...fonts } },
  };
}

/** The member's reading settings: every value the workspace can send, default first. */
export const APPEARANCE_VALUES = Object.freeze({
  font: Object.freeze(["default", "opendyslexic", "atkinson"]),
  contrast: Object.freeze(["default", "high"]),
  tint: Object.freeze(["none", "warm", "cool"]),
  motion: Object.freeze(["system", "reduce"]),
});

function appearanceFrom(read) {
  const out = {};
  for (const [key, values] of Object.entries(APPEARANCE_VALUES)) {
    const value = read(key);
    out[key] = values.includes(value) ? value : values[0];
  }
  return out;
}

/**
 * `appearance` for the FIRST paint: the workspace puts the choices that are
 * not the default on the frame URL (`?font=atkinson&motion=reduce`), only for
 * an app whose approved manifest declares `appearance`. Anything unknown is
 * the default.
 */
export function appearanceFromSearch(search) {
  let params;
  try {
    params = new URLSearchParams(search);
  } catch {
    params = new URLSearchParams();
  }
  return appearanceFrom((key) => params.get(key));
}

/**
 * `xray:embed:appearance { appearance: { font, contrast, tint, motion } }`,
 * posted after the theme and again whenever the member changes a setting.
 * Strict: all four keys, known values only, nothing else.
 */
export function acceptAppearanceMessage(event, ctx) {
  const sender = fromHost(event, ctx);
  if (sender) return deny(sender);
  const data = event.data;
  if (data.type !== EMBED_V2_MESSAGE.appearance) return deny("type");
  if (!onlyKeys(data, ["type", "appearance"]) || !isPlainObject(data.appearance)) {
    return deny("shape");
  }
  const raw = data.appearance;
  const keys = Object.keys(APPEARANCE_VALUES);
  if (!onlyKeys(raw, keys) || keys.some((key) => !APPEARANCE_VALUES[key].includes(raw[key]))) {
    return deny("value");
  }
  return { ok: true, appearance: appearanceFrom((key) => raw[key]) };
}

// The limits the workspace enforces. A message that breaks one is ignored
// WHOLE (and counted against the app), so check before sending.

export const TOAST_KINDS = Object.freeze(["info", "success", "warning", "error"]);
export const TOAST_TEXT_MAX = 140;
export const LABEL_MAX = 24;
export const ACTION_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,39}$/;

function forbiddenUnit(code) {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x2028 ||
    code === 0x2029 ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069) ||
    (code >= 0x200b && code <= 0x200d) ||
    code === 0xfeff
  );
}

/**
 * The workspace's plain-text rule for every label and toast text: trimmed,
 * 1 to `max` characters, no control, line-break, bidi or zero-width
 * character, and no `://` (no URL can pass for workspace text).
 *
 * @returns {string | null} the trimmed text, or null when it would be refused
 */
export function plainText(raw, max) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > max) return null;
  const text = raw.trim();
  if (text.length === 0 || text.includes("://")) return null;
  for (let i = 0; i < text.length; i += 1) {
    if (forbiddenUnit(text.charCodeAt(i))) return null;
  }
  return text;
}

/**
 * `xray:embed:toast`: shown in the workspace's toaster under this app's
 * name, for the workspace's own lifetime (an app cannot set one). Posting the
 * same `id` again replaces it. At most 3 of ours on screen and 6 toast
 * messages per 30 s count; the rest are dropped.
 *
 * @param {{id: string, kind: string, text: string, action?: {label: string}}} toast
 * @returns {object | null} the message, or null when the workspace would refuse it
 */
export function toastMessage({ id, kind, text, action }) {
  if (typeof id !== "string" || !ACTION_ID_PATTERN.test(id)) return null;
  if (!TOAST_KINDS.includes(kind)) return null;
  const body = plainText(text, TOAST_TEXT_MAX);
  if (body === null) return null;
  const message = { type: EMBED_V2_MESSAGE.toast, id, kind, text: body };
  if (action !== undefined) {
    const label = plainText(action?.label, LABEL_MAX);
    if (label === null) return null;
    message.action = { label };
  }
  return message;
}

/** Close one of our toasts early. */
export function dismissToastMessage(id) {
  return ACTION_ID_PATTERN.test(id) ? { type: EMBED_V2_MESSAGE.toast, id, dismiss: true } : null;
}

/**
 * `xray:embed:toast-action { id }`: the member pressed a toast's action. The
 * workspace has already closed the toast; it does nothing else. An id we did
 * not send is ignored by the caller.
 */
export function acceptToastActionMessage(event, ctx) {
  const sender = fromHost(event, ctx);
  if (sender) return deny(sender);
  const data = event.data;
  if (data.type !== EMBED_V2_MESSAGE.toastAction) return deny("type");
  if (!onlyKeys(data, ["type", "id"]) || typeof data.id !== "string") return deny("shape");
  if (!ACTION_ID_PATTERN.test(data.id)) return deny("shape");
  return { ok: true, id: data.id };
}
