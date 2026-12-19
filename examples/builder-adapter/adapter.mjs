/**
 * builder-adapter: puts an app made in a no-code AI builder (Base44 here)
 * inside XRAY Workspace, behind the Workspace sign in.
 *
 *   Workspace frame  ->  this adapter (/embed)  ->  the builder's app (nested frame)
 *
 * The adapter is an ordinary registered Workspace app. It does the embed
 * handshake exactly as embedded-team-app does (and reuses its modules), then
 * swaps the verified Workspace identity for a one time sign in to the
 * builder's app through a connector. The builder's app never sees a
 * Workspace token, and the Workspace never sees a builder credential.
 *
 * Builders that produce code (Lovable, Replit) do not need this: the app
 * itself can speak the handshake. See README.md.
 *
 * Exports a request handler, so a test can mount it on http or https.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { authorizeRequest } from "../embedded-team-app/authorize.mjs";
import { verifyIdentityToken } from "../embedded-team-app/identity-token.mjs";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));

const STATIC = new Map([
  ["/embed/protocol.mjs", [here("../embedded-team-app/public/protocol.mjs"), "text/javascript; charset=utf-8"]],
  ["/embed/adapter-client.mjs", [here("./public/adapter-client.mjs"), "text/javascript; charset=utf-8"]],
  ["/embed/adapter.css", [here("./public/adapter.css"), "text/css; charset=utf-8"]],
]);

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

export function buildManifest(config) {
  return {
    service: config.slug,
    displayName: config.displayName ?? "Builder Adapter",
    contractVersion: "v1",
    tagline: "An AI builder app, inside Workspace",
    description:
      "Reference adapter that signs a Workspace member into an app made in a no-code AI builder and frames it inside the workspace.",
    requiredTier: "free",
    capabilities: {
      pages: false,
      events: false,
      embed: { path: "/embed" },
    },
    requestedGrants: {
      identity: { companyId: true, tier: false, tools: false, access: true },
      facts: [],
      events: [],
      embed: true,
      byokRelayPaths: [],
    },
  };
}

function escapeAttr(value) {
  return String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function embedHtml(config) {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="xray-workspace-origin" content="${escapeAttr(config.workspaceOrigin)}" />
    <title>${escapeAttr(config.displayName ?? "Builder Adapter")}</title>
    <link rel="stylesheet" href="/embed/adapter.css" />
    <script type="module" src="/embed/adapter-client.mjs"></script>
  </head>
  <body>
    <main>
      <h1 class="sr-only">${escapeAttr(config.displayName ?? "Builder Adapter")}</h1>
      <p id="status" role="status">Signing you in…</p>
      <iframe id="app" title="${escapeAttr(config.displayName ?? "App")}" hidden
              sandbox="allow-scripts allow-forms allow-same-origin allow-popups allow-downloads"
              referrerpolicy="no-referrer"></iframe>
    </main>
  </body>
</html>`;
}

function send(res, status, body, headers = {}) {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, {
    "content-type": typeof body === "string" ? "text/html; charset=utf-8" : "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    ...headers,
  });
  res.end(payload);
}

function error(res, status, code) {
  send(res, status, { error: { code } });
}

/**
 * @param {{
 *   config: {slug: string, embedKeys: string[], workspaceOrigin: string,
 *            workspaceApiKey: string, authorizeTimeoutMs: number,
 *            builderOrigin: string, displayName?: string},
 *   connector: {name: string, appOrigin: string, launch: Function},
 *   authorize?: Function,   // defaults to the real callback; tests stub it
 *   fetchImpl?: typeof fetch,
 *   clock?: () => number,   // milliseconds
 *   onEvent?: (event: object) => void,  // audit hook; never receives a token
 * }} options
 */
export function createAdapterHandler(options) {
  const { config, connector, fetchImpl, onEvent = () => {} } = options;
  const clock = options.clock ?? Date.now;
  const authorize = options.authorize ?? authorizeRequest;
  if (new URL(connector.appOrigin).origin !== new URL(config.builderOrigin).origin) {
    throw new Error("adapter: the connector's app origin must be the configured builder origin");
  }

  async function launch(req, res) {
    const header = req.headers.authorization ?? "";
    const match = /^Bearer ([A-Za-z0-9_.-]{10,4096})$/.exec(header);
    if (!match) return error(res, 401, "UNAUTHORIZED");
    const token = match[1];

    const verified = verifyIdentityToken(token, {
      secrets: config.embedKeys,
      audience: config.slug,
      now: Math.floor(clock() / 1000),
      requireScope: "embed",
    });
    if (!verified.ok) {
      onEvent({ type: "launch_refused", stage: "token", reason: verified.reason });
      return error(res, 401, "UNAUTHORIZED");
    }

    // Ask the Workspace what is true NOW. A revoked or demoted member stops here.
    const current = await authorize({ token, identity: verified.identity, config, fetchImpl, clock });
    if (!current.ok) {
      onEvent({ type: "launch_refused", stage: "authorize", reason: current.reason });
      return error(res, 403, "FORBIDDEN");
    }

    const launched = await connector.launch(current.access);
    // Re-check at the last moment: the connector's round trips took time.
    if (clock() >= current.access.expiresAtMs) return error(res, 401, "TOKEN_EXPIRED");
    if (!launched.ok) {
      onEvent({ type: "launch_refused", stage: "connector", reason: launched.reason });
      return error(res, 502, "BUILDER_UNAVAILABLE");
    }
    if (new URL(launched.launchUrl).origin !== new URL(config.builderOrigin).origin) {
      return error(res, 502, "BUILDER_UNAVAILABLE");
    }
    onEvent({ type: "launched", builder: connector.name, companyId: current.access.companyId });
    return send(res, 200, { launchUrl: launched.launchUrl });
  }

  return async function handle(req, res) {
    try {
      const url = new URL(req.url, "http://adapter.invalid");
      const route = `${req.method} ${url.pathname}`;
      if (route === "GET /api/v1/health" || route === "GET /api/v1/ready") return send(res, 200, { ok: true });
      if (route === "GET /api/v1/manifest") return send(res, 200, buildManifest(config));
      if (route === "GET /embed") {
        return send(res, 200, embedHtml(config), { "content-security-policy": embedCsp(config) });
      }
      if (req.method === "GET" && STATIC.has(url.pathname)) {
        const [file, type] = STATIC.get(url.pathname);
        const body = await readFile(file);
        res.writeHead(200, { "content-type": type, "cache-control": "no-cache", "x-content-type-options": "nosniff" });
        return res.end(body);
      }
      if (route === "POST /adapter/launch") return await launch(req, res);
      return error(res, 404, "NOT_FOUND");
    } catch {
      return error(res, 500, "INTERNAL");
    }
  };
}
