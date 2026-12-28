/**
 * The Order tracker's server for a Replit Node deployment: the frame headers,
 * the XRAY Workspace routes, and the page's static files.
 *
 * Three pieces, each with Express's `(req, res, next)` shape, so they drop
 * into an Express app unchanged (see README.md), and run here on plain
 * `node:http` with no framework at all:
 *
 *   frameHeaders(origin)   every response: CSP `frame-ancestors <Workspace>`,
 *                          and never `X-Frame-Options`
 *   workspaceRoutes(h)     /api/*: the web standard handler from
 *                          workspace-routes.mjs (the same file the Lovable
 *                          recipe runs on Deno), adapted to Node
 *   staticFiles(dir)       the page, `?theme=` rendered into the first paint
 *
 * `node:*` only, plus the recipe's own modules.
 */
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize, sep } from "node:path";

import { themeFromSearch } from "./public/workspace-kit/protocol.mjs";
import { createWorkspaceHandler } from "./workspace-routes.mjs";

/** Bigger than any request this app's page sends. */
const MAX_BODY_BYTES = 64 * 1024;

function exactHttpsOrigin(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value;
  } catch {
    return false;
  }
}

/** The request's path and query. Built from the text, so a path like `//` is a path and never a host. */
function requestUrl(req) {
  const target = req.originalUrl ?? req.url ?? "/";
  return target.startsWith("/") ? new URL(`http://app.invalid${target}`) : new URL(target, "http://app.invalid");
}

/** Pass a failure to `next`. Express 4 ignores a rejected promise, and Node then stops the server. */
const guarded = (step) => async (req, res, next) => {
  try {
    await step(req, res, next);
  } catch (error) {
    next(error);
  }
};

/**
 * Let the Workspace, and only the Workspace, frame every page. `X-Frame-Options`
 * would override `frame-ancestors` with DENY, so it is removed even if
 * something earlier set it (helmet's `frameguard` does, by default).
 */
export function frameHeaders(workspaceOrigin) {
  if (!exactHttpsOrigin(workspaceOrigin)) throw new Error("frameHeaders: the Workspace origin must be exactly an https origin");
  return function setFrameHeaders(req, res, next) {
    res.setHeader("Content-Security-Policy", `frame-ancestors ${workspaceOrigin}`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.removeHeader("X-Frame-Options");
    next();
  };
}

/**
 * Adapt the web standard handler to Node. Mount it BEFORE any body parser
 * (`express.json()`), because it reads the raw body itself. It never trusts
 * the Host header: the handler only reads the path and the query.
 */
export function workspaceRoutes(handler) {
  return guarded(async function handleWorkspace(req, res, next) {
    const url = requestUrl(req);
    if (!url.pathname.startsWith("/api/")) return next();
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        res.writeHead(413, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: { code: "PAYLOAD_TOO_LARGE", message: "That request is too large." } }));
        return;
      }
      chunks.push(chunk);
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (Array.isArray(value)) for (const item of value) headers.append(name, item);
      else if (typeof value === "string") headers.set(name, value);
    }
    const hasBody = req.method !== "GET" && req.method !== "HEAD" && chunks.length > 0;
    const request = new Request(`http://app.invalid${url.pathname}${url.search}`, {
      method: req.method,
      headers,
      ...(hasBody ? { body: Buffer.concat(chunks) } : {}),
    });
    const response = await handler(request);
    res.statusCode = response.status;
    response.headers.forEach((value, name) => res.setHeader(name, value));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
}

const TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
});

/**
 * Serve `publicDir`. `/` and any unknown path without an extension get
 * index.html (a single page app's routes, like `/orders/ord_…` from a search
 * result), with the Workspace's `?theme=` rendered in so the first paint
 * matches the Workspace.
 */
export function staticFiles(publicDir) {
  const root = normalize(publicDir) + sep;
  return guarded(async function serveStatic(req, res, next) {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    const url = requestUrl(req);
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return next();
    }
    const file = normalize(join(root, pathname));
    if (!file.startsWith(root)) return next();
    const info = await stat(file).catch(() => null);
    if (info?.isFile()) {
      res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" });
      if (req.method === "HEAD") return res.end();
      createReadStream(file).on("error", () => res.destroy()).pipe(res);
      return;
    }
    if (extname(pathname) !== "") return next();
    const theme = themeFromSearch(url.search);
    const html = (await readFile(join(root, "index.html"), "utf8")).replace("<html lang=\"en\">", theme ? `<html lang="en" data-theme="${theme}">` : "<html lang=\"en\">");
    res.writeHead(200, { "content-type": TYPES[".html"], "cache-control": "no-cache" });
    res.end(req.method === "HEAD" ? undefined : html);
  });
}

/** Run Express style middleware in order on plain node:http. */
function chain(...steps) {
  return (req, res) => {
    let index = 0;
    const next = (error) => {
      if (error) {
        if (res.headersSent) return res.destroy();
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ error: { code: "INTERNAL", message: "Something went wrong." } }));
      }
      const step = steps[index++];
      if (!step) {
        res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "Not found." } }));
      }
      step(req, res, next);
    };
    next();
  };
}

/**
 * The whole server, on node:http.
 *
 * @param {{config: object, store: object, publicDir: string, fetchImpl?: typeof fetch, onEvent?: Function, clock?: () => number}} options
 */
export function createOrderTrackerServer({ config, store, publicDir, fetchImpl, onEvent, clock }) {
  const handler = createWorkspaceHandler({ config, store, fetchImpl, onEvent, ...(clock ? { clock } : {}) });
  return createServer(chain(frameHeaders(config.workspaceOrigin), workspaceRoutes(handler), staticFiles(publicDir)));
}
