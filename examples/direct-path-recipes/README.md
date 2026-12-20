# Direct path recipes

Complete, tested examples of an app made in an AI builder that signs members
in with the XRAY Workspace identity token **on its own server**. No adapter
sits in between. Both build the same generic **Order tracker**.

| Recipe | Server | Page | Guide |
| --- | --- | --- | --- |
| Lovable | a Supabase edge function (Deno) | Vite and React, on a static host that rewrites `/api/*` to the function | [`lovable/README.md`](./lovable/README.md) |
| Replit | a Node server on Replit (plain `node:http`; Express compatible) | static files from the same server | [`replit/README.md`](./replit/README.md) |

Both use the kit from
[`../builder-adapter/direct-path-kit/`](../builder-adapter/direct-path-kit)
**unchanged**, and share one routes file, so the two recipes answer the
contract identically. The rules behind every choice are in
[`../builder-adapter/DIRECT-PATH.md`](../builder-adapter/DIRECT-PATH.md).

## Templates

| File | For |
| --- | --- |
| [`RUNBOOK-TEMPLATE.md`](./RUNBOOK-TEMPLATE.md) | health URLs, alerts, rollback, keys, who gets paged |
| [`BROWSER-MATRIX-TEMPLATE.md`](./BROWSER-MATRIX-TEMPLATE.md) | Chrome, Safari 26.x, Firefox, iOS Safari and the iOS in-app browser, run against a staging app |
| [`PARTNER-CERTIFICATION-CHECKLIST.md`](./PARTNER-CERTIFICATION-CHECKLIST.md) | an app a partner builds and maintains, at the `PARTNER` trust tier: what XRAY reviews and what the data agreement needs |

## Tests

```sh
npm run test:recipes   # Node: routes, handshake, bundle check, hosting, Replit server, copies
npm run test:deno      # Deno: the edge function's code, under the runtime it ships on
```

| File | Proves |
| --- | --- |
| `lovable-routes.test.mjs` | every certification check against the routes; the page API; writes ask the Workspace first and fail closed; key rotation |
| `workspace-session.test.mjs` | the page's handshake in Node with a fake window, real `MessageEvent`s and `MessagePort`s; fails if the origin pin or the source check is removed |
| `bundle-check.test.mjs` | the bundle check passes clean fixtures and fails leaking ones |
| `lovable-hosting.test.mjs` | the Supabase store's queries, each host's headers and rewrites, the Cloudflare forwarder, the Supabase settings |
| `replit.test.mjs` | the Replit server on a real socket: frame headers on every response, the Node adapter, static files, the Postgres store |
| `recipes-kit.test.mjs` | every copy is byte for byte its source; the recipes import only `zod`, `node:*` and their own files |
| `deno/edge-function.test.mjs` | under Deno: the contract's token vectors, the `Buffer` shim, the handler on `Deno.serve`, settings from `Deno.env` |
