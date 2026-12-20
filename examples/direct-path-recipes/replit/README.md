# Replit, direct path

A Replit Node app inside XRAY Workspace, signing members in with the
Workspace's own identity token. The page gets the token from the frame and
keeps it in memory; the app's own Node server verifies it on every call and
sets the frame headers itself. One origin serves both, so nothing needs a
rewrite.

This folder is a complete, tested example, the same **Order tracker** as the
[Lovable recipe](../lovable/README.md), on Replit: copy it, then replace the
orders with your app's own records. The reasons behind each rule are in
[`../../builder-adapter/DIRECT-PATH.md`](../../builder-adapter/DIRECT-PATH.md).

```text
Workspace frame ──postMessage: token──▶ public/ page (memory only)
                                           │ Authorization: Bearer <token>
                                           ▼
                     server.mjs on the same origin: frame headers, /api/*, static files
                                           │
                                           ▼
                     Replit PostgreSQL: workspace_orders
```

## 1. What goes where

| File | Does | Edit it? |
| --- | --- | --- |
| `workspace-kit/identity-token.mjs`, `authorize.mjs`, `workspace-gate.mjs` | verify the token, ask the Workspace before writes | **Never.** Byte for byte copies of the kit. |
| `public/workspace-kit/protocol.mjs` | the handshake messages, in the browser | **Never.** |
| `workspace-routes.mjs` | every route, both doors (the same file as the Lovable recipe) | Only the starter record title and the record shape |
| `public/workspace-session.mjs` | the page's handshake client | No |
| `server.mjs` | frame headers, the Node adapter, static files | No |
| `pg-store.mjs`, `schema.sql` | the records | Yes: your tables. Keep both owner filters on every query. |
| `main.mjs` | reads Secrets, starts the server | The listing text |
| `public/index.html`, `public/app.mjs` | the page | Yes |
| `scripts/check-client-bundle.mjs` | fails a build that leaks a secret into `public/` | No |
| `package.json`, `.replit` | dependencies (`pg`, `zod`) and run settings | As needed |

## 2. Replit Secrets

Tools, Secrets. They reach the server as `process.env`, never the page.

| Name | Value |
| --- | --- |
| `WORKSPACE_SLUG` | your registered app id |
| `WORKSPACE_ORIGIN` | exactly `https://workspace.xray.tech` |
| `WORKSPACE_API_KEY` | `xrk_...` from the Developer Portal |
| `WORKSPACE_EMBED_KEY` | `xre_...` from the Developer Portal |
| `WORKSPACE_EMBED_KEY_NEXT` | only while the embed key rotates |
| `APP_VERSION` | optional, served at `/api/v1/version` |
| `DATABASE_URL` | set by Replit when you add a PostgreSQL database |

`main.mjs` refuses to start when one is missing or wrong, and names it
without printing its value.

## 3. The server

`server.mjs` is three pieces with Express's `(req, res, next)` shape. They run
on plain `node:http` as shipped, and drop into an Express app unchanged:

```js
import express from "express";
import { frameHeaders, workspaceRoutes, staticFiles } from "./server.mjs";
import { createWorkspaceHandler } from "./workspace-routes.mjs";

const app = express();
app.use(frameHeaders(config.workspaceOrigin)); // first: every response
app.use(workspaceRoutes(createWorkspaceHandler({ config, store }))); // before express.json()
app.use(staticFiles(new URL("./public", import.meta.url).pathname));
// Your own routes go after these, behind the same gate (see workspace-routes.mjs).
app.listen(Number(process.env.PORT ?? 3000), "0.0.0.0");
```

- **`frameHeaders`** sets `Content-Security-Policy: frame-ancestors
  <Workspace origin>` on every response and **removes** `X-Frame-Options`,
  even one set earlier (helmet's `frameguard` sets it by default; it would
  override `frame-ancestors` with `DENY`). Use an Autoscale or Reserved VM
  deployment: a Static deployment cannot run the server.
- **`workspaceRoutes`** adapts Node's request to the web standard handler in
  `workspace-routes.mjs`. Mount it before any body parser: it reads the raw
  body itself, 64 KB at most.
- **`staticFiles`** serves `public/`, with the Workspace's `?theme=` in the
  first paint, and refuses any path outside the folder.

The routes are the same as the Lovable recipe's (its
[section 2](../lovable/README.md#2-the-edge-function)): verification on the
server, every query scoped by both `companyId` and `email`, another member's
record a 404, writes that ask the Workspace first and fail closed, never a
cached allow, and a starter record so certification's `resource_list` check
is never empty.

## 4. The page

`public/app.mjs` uses `public/workspace-session.mjs`, which announces
`xray:embed:ready` to the exact Workspace origin, accepts a token only when
`event.origin` is the Workspace origin **and** `event.source` is
`window.parent`, keeps it in memory, sends it as `Authorization: Bearer` to
same origin paths only, and renews before it expires (at most 300 seconds,
no refresh endpoint) with a bounded retry. Details in the
[Lovable guide, section 3](../lovable/README.md#3-the-page).

### Do not use Replit Auth inside the frame

The Workspace token is the identity. **Do not use Replit Auth**, or any
login of your own, to keep a member signed in inside the Workspace frame:
its session cookie is third party in a frame, and Safari and the iOS in-app
browser block it. **Never frame a Google or Microsoft login page**: both
refuse to be framed. Open any third party connection in a new window.

### Keep secrets out of `public/`

Everything in `public/` is sent to browsers. Run the bundle check before
every deploy:

```sh
npm run check:bundle
```

It fails on a server secret's name or any `xrs_`, `xrk_` or `xre_` value in
`public/`, printing the file and line but never the value.

## 5. A prompt for Replit's AI

Upload the files from section 1, then paste this into Replit's Agent.
Replace the bracketed values.

```text
I am adding sign in through XRAY Workspace to this app. Make ONLY the
changes below. Do not change screens, styles or other logic.

1. Keep these uploaded files exactly as uploaded, byte for byte. Never edit,
   reformat, rename, "improve" or regenerate them, now or in any later change:
   workspace-kit/identity-token.mjs, workspace-kit/authorize.mjs,
   workspace-kit/workspace-gate.mjs, public/workspace-kit/protocol.mjs,
   public/workspace-session.mjs, workspace-routes.mjs, server.mjs,
   scripts/check-client-bundle.mjs.

2. The server starts from main.mjs. Mount frameHeaders first,
   workspaceRoutes before any body parser, then the static files. Do not add
   helmet's frameguard or any X-Frame-Options header.

3. Read WORKSPACE_SLUG, WORKSPACE_ORIGIN, WORKSPACE_API_KEY and
   WORKSPACE_EMBED_KEY from Replit Secrets on the server only. Never put
   them in public/ or send them to the browser.

4. Every new API route goes through workspace-routes.mjs, which verifies
   the member's token. Take the member's email and organization ONLY from
   the verified token, never from the request. Scope every query by both.

5. Do NOT add Replit Auth or any login screen for people who arrive from the
   workspace. Do not set cookies.

6. Deploy as Autoscale (not Static).

When you are done, list every file you changed, and confirm the files in
step 1 are unchanged.
```

## 6. Before you list it

The same as the [Lovable guide, section 8](../lovable/README.md#8-before-you-list-it):
privacy routes if the app keeps member data, a browser matrix from a staging
app, a runbook, and for a partner's app, the
[partner certification checklist](../PARTNER-CERTIFICATION-CHECKLIST.md).

## What is tested, and what is not

| Tested in this repository | Not tested (needs a live Repl) |
| --- | --- |
| `server.mjs` on a real loopback socket: frame headers on every response, no `X-Frame-Options`, path traversal refused, the Node adapter carrying bodies | A Replit deployment, its proxy, and whether it adds headers of its own |
| The routes (the same file as the Lovable recipe's, held byte for byte) | A real certification run |
| `pg-store.mjs` against a fake pool: every query parameterized and filtered by both owner fields | Replit's PostgreSQL itself |
| The bundle check | Replit's AI keeping the files byte for byte |
