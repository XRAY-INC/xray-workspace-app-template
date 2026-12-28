# Lovable, direct path

A Lovable app inside XRAY Workspace, signing members in with the Workspace's
own identity token. The page gets the token from the frame and keeps it in
memory. A Supabase edge function verifies it on every call. Nothing sits in
between, and no cookie is involved.

This folder is a complete, tested example, an **Order tracker**: copy it,
then replace the orders with your app's own records. Read
[`../../builder-adapter/DIRECT-PATH.md`](../../builder-adapter/DIRECT-PATH.md)
first if you want the reasons behind each rule; this guide is the Lovable
specific version of it.

```text
Workspace frame ──postMessage: token──▶ the page (memory only)
                                           │ Authorization: Bearer <token>
                                           ▼
                     the page's own origin, /api/*  (a rewrite on your host)
                                           │
                                           ▼
                     Supabase edge function "workspace": verify, scope, authorize
                                           │
                                           ▼
                     Postgres table workspace_orders (row level security on, no policies)
```

> **Unverified: Lovable's own hosting.** Lovable does not document whether a
> published app can set response headers, nor whether it sends
> `X-Frame-Options`. This guide does **not** claim Lovable hosting works.
> Host the built app on Netlify, Vercel or Cloudflare Pages with the files
> in [`hosting/`](./hosting), or test Lovable hosting on a staging app first
> and record the result in your browser matrix.

---

## 1. What goes where

| File in this folder | Goes in the Lovable project | Edit it? |
| --- | --- | --- |
| `supabase/functions/_shared/workspace-kit/identity-token.mjs`, `authorize.mjs`, `workspace-gate.mjs` | `supabase/functions/_shared/workspace-kit/` | **Never.** Byte for byte copies of the kit. |
| `src/workspace-kit/protocol.mjs` | `src/workspace-kit/` | **Never.** |
| `supabase/functions/_shared/node-globals.mjs` | `supabase/functions/_shared/` | No |
| `supabase/functions/_shared/workspace-routes.mjs` | `supabase/functions/_shared/` | Only the starter record title and the record shape |
| `supabase/functions/_shared/order-store.mjs` | `supabase/functions/_shared/` | Yes: your tables. Keep both owner filters on every query. |
| `supabase/functions/workspace/index.ts`, `deno.json` | `supabase/functions/workspace/` | The listing text only |
| `supabase/config.toml` | merge the `[functions.workspace]` block into yours | No |
| `supabase/migrations/20261220000000_workspace_orders.sql` | `supabase/migrations/` | Yes: your tables |
| `src/workspace-session.mjs`, `workspace-session.d.mts` | `src/` | No |
| `scripts/check-client-bundle.mjs` | `scripts/` | No |
| `hosting/<your host>/*` | see section 5 | Your project ref, once |

## 2. The edge function

One Supabase edge function named `workspace` serves both doors:

| Door | Who calls it | Credentials | Routes |
| --- | --- | --- | --- |
| The Workspace | Workspace search, the record view, certification | `X-Workspace-Api-Key` + `X-Workspace-Token` | `/api/v1/health`, `ready`, `version`, `manifest` (public), `/api/v1/resources`, `/api/v1/resources/{id}`, `/api/v1/search`, `/api/v1/search/items/{id}` |
| The page | your page, in the Workspace frame | `Authorization: Bearer <token>` | `/api/app/me`, `GET /api/app/orders`, `POST /api/app/orders` |

`supabase/functions/workspace/index.ts`, complete:

```ts
import "../_shared/node-globals.mjs";

import { createPostgrestOrderStore } from "../_shared/order-store.mjs";
import { createWorkspaceHandler, readWorkspaceConfig } from "../_shared/workspace-routes.mjs";

const env = (name: string): string | undefined => Deno.env.get(name);

const config = readWorkspaceConfig(env, {
  displayName: "Order tracker",
  tagline: "Orders, status and delivery dates",
  description: "Tracks each member's orders inside XRAY Workspace.",
  embedPath: "/",
});

const supabaseUrl = env("SUPABASE_URL");
const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY");
if (!supabaseUrl || !serviceKey) {
  throw new Error("Order tracker: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");
}

const handler = createWorkspaceHandler({
  config,
  store: createPostgrestOrderStore({ supabaseUrl, serviceKey }),
  onEvent: (event: { type: string; reason?: string }) => console.log(JSON.stringify({ app: "order-tracker", ...event })),
});

Deno.serve(handler);
```

What the handler does, so you know what not to undo:

- **Verifies on the server.** HS256 needs the shared embed key, so the token
  can only be checked where the key is: here. The page never verifies it.
- **Every query is scoped by both `companyId` and `email`** from the verified
  token. A person can belong to several organizations; an email alone is not
  a tenant. Another member's record answers **404**, never 403.
- **Writes ask the Workspace first.** `POST /api/app/orders` calls
  `POST {workspaceOrigin}/api/v1/registry/{slug}/authorize` with the API key,
  server side, before writing. A refusal, a timeout, a redirect or any odd
  answer refuses the write (403 or 503). An allow is never cached: the next
  write asks again.
- **The body is checked before the Workspace is asked**: JSON only, 8 KB at
  most, a title of 1 to 120 characters and a known status.
- **No redirects** under `/api/*`, and every answer is the contract envelope.
- **A starter record.** The first time a member opens the app, they get one
  record ("Sample order: welcome to Order tracker"). Certification's
  `resource_list` check **fails on an empty list**, so the app needs at least
  one record for the test member. Keep a starter record, or seed one.
  Archive it rather than delete it, or it comes back.

### Secrets

In Supabase: Edge Functions, Secrets. Never in the page, never in `.env`
files that the build reads with a `VITE_` prefix.

| Name | Value |
| --- | --- |
| `WORKSPACE_SLUG` | your registered app id |
| `WORKSPACE_ORIGIN` | exactly `https://workspace.xray.tech` |
| `WORKSPACE_API_KEY` | `xrk_...` from the Developer Portal |
| `WORKSPACE_EMBED_KEY` | `xre_...` from the Developer Portal |
| `WORKSPACE_EMBED_KEY_NEXT` | only while the embed key rotates (see section 7) |
| `APP_VERSION` | optional, served at `/api/v1/version` |

Supabase gives every edge function `SUPABASE_URL` and
`SUPABASE_SERVICE_ROLE_KEY` (unverified on a live project; the function
refuses to start without them). The service key bypasses row level security,
so it stays in the function. The migration turns row level security on and
adds **no** policy: the browser's public key cannot read the table at all.

### `verify_jwt = false`

Supabase checks its own JWT on every function call by default. The Workspace
does not send one: it sends its own credentials, and the function checks
those itself. `supabase/config.toml` turns Supabase's check off for this one
function:

```toml
[functions.workspace]
verify_jwt = false
```

Whether a call with `verify_jwt = false` still needs Supabase's `apikey`
header is unverified; test it on a staging project.

## 3. The page

`src/workspace-session.mjs` does the whole handshake, so your components
never touch the token:

1. Announces `xray:embed:ready` to `window.parent`, targeted at the exact
   Workspace origin, never `"*"`.
2. Accepts `xray:embed:token` **only** when `event.origin` is exactly the
   Workspace origin **and** `event.source === window.parent`. Either check
   alone can be bypassed; the tests fail if either is removed.
3. Keeps the token in one variable in memory. Never the URL,
   `localStorage`, `sessionStorage`, a cookie or a log.
4. Sends it to this app's own origin only, as `Authorization: Bearer`.
   `session.api()` refuses an absolute URL.
5. Renews by announcing `ready` again about 20 seconds before the token
   expires (tokens last at most 300 seconds, and there is no refresh
   endpoint), and once after a 401 `TOKEN_EXPIRED`. After three
   announcements without a token, it stops and reports `ended`.

A React hook around it (`src/hooks/useWorkspaceSession.ts`):

```ts
import { useEffect, useMemo, useState } from "react";
import { createWorkspaceSession, type WorkspaceSessionState } from "../workspace-session.mjs";

const WORKSPACE_ORIGIN = "https://workspace.xray.tech";

export function useWorkspaceSession() {
  const [state, setState] = useState<WorkspaceSessionState>("starting");
  const session = useMemo(
    () => createWorkspaceSession({ workspaceOrigin: WORKSPACE_ORIGIN, onChange: setState }),
    [],
  );
  useEffect(() => {
    session.start();
    return () => session.stop();
  }, [session]);
  return { state, api: session.api };
}
```

And a component that uses it:

```tsx
export function Orders() {
  const { state, api } = useWorkspaceSession();
  const [orders, setOrders] = useState<{ id: string; title: string; status: string }[]>([]);

  useEffect(() => {
    if (state !== "signed_in") return;
    api("/api/app/orders")
      .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
      .then((body) => setOrders(body.data.items))
      .catch(() => setOrders([]));
  }, [state, api]);

  if (state === "not_framed") return <p>Open the Order tracker from XRAY Workspace: it signs you in.</p>;
  if (state === "ended") return <p>Your workspace session has ended. Re-open this app from the workspace.</p>;
  return (
    <ul>
      {orders.map((o) => (
        <li key={o.id}>{o.title} · {o.status}</li>
      ))}
    </ul>
  );
}
```

### No cookies, no Supabase Auth, no login pages in the frame

- **The Workspace token is the identity.** Do not use Supabase Auth (Lovable's
  default sign in) to keep a member signed in inside the frame. Its session
  lives in storage or a cookie that a browser treats as third party inside a
  frame. Safari blocks it, the iOS in-app browser blocks it, and the member
  sees a sign in screen that cannot work. Remove the app's own login screen
  for people who arrive from the Workspace.
- **Never frame a Google or Microsoft login page.** Both refuse to be framed,
  and a login form inside someone else's frame is how phishing looks. If the
  app needs a third party connection, open it in a new window, outside the
  frame.
- **No cookies at all inside the frame.** `session.api()` sends
  `credentials: "omit"`. Nothing in this recipe sets one.

### Keep secrets out of the browser bundle

Vite inlines every `import.meta.env.VITE_*` value into the built JavaScript.
`scripts/check-client-bundle.mjs` fails the build when the built folder
contains the name of a server secret (`WORKSPACE_EMBED_KEY`,
`WORKSPACE_EMBED_KEY_NEXT`, `WORKSPACE_API_KEY`,
`SUPABASE_SERVICE_ROLE_KEY`) or any value shaped like a Workspace key
(`xrs_`, `xrk_`, `xre_`). It prints the file and line, never the value. Wire
it into the build in `package.json`:

```json
"build": "vite build && node scripts/check-client-bundle.mjs dist"
```

Exit codes: `0` clean, `1` a leak (the build fails), `2` nothing was checked
(a missing or empty folder is not a pass). Add your own secret names with
`--name PAYMENTS_SECRET`.

## 4. A prompt for Lovable's AI

Upload the files from section 1 first, then paste this into Lovable's chat.
Replace the bracketed values.

```text
I am adding sign in through XRAY Workspace to this app. The app will open
inside a Workspace frame and get the signed in member from it. Make ONLY the
changes below. Do not change screens, styles or other logic.

1. Keep these uploaded files exactly as uploaded, byte for byte. Never edit,
   reformat, rename, "improve" or regenerate them, now or in any later change:
   - src/workspace-kit/protocol.mjs
   - src/workspace-session.mjs and src/workspace-session.d.mts
   - supabase/functions/_shared/workspace-kit/identity-token.mjs
   - supabase/functions/_shared/workspace-kit/authorize.mjs
   - supabase/functions/_shared/workspace-kit/workspace-gate.mjs
   - supabase/functions/_shared/node-globals.mjs
   - supabase/functions/_shared/workspace-routes.mjs
   - scripts/check-client-bundle.mjs

2. Create the Supabase edge function "workspace" from the uploaded
   supabase/functions/workspace/index.ts and deno.json, unchanged. Add
   [functions.workspace] verify_jwt = false to supabase/config.toml. Apply
   the uploaded migration. Do not add any row level security policy to the
   workspace_orders table.

3. Add these edge function secrets (I will paste the values myself):
   WORKSPACE_SLUG, WORKSPACE_ORIGIN, WORKSPACE_API_KEY, WORKSPACE_EMBED_KEY.
   Never read them in the browser, never give them a VITE_ prefix, never
   put them in a .env file the browser build reads.

4. In the browser, add the hook src/hooks/useWorkspaceSession.ts that calls
   createWorkspaceSession from src/workspace-session.mjs with
   workspaceOrigin "[https://workspace.xray.tech]". Every call to this app's
   data goes through the hook's api() function with a path that starts with
   /api/app/. Never call fetch with the token yourself, never read the token,
   never store it.

5. Do NOT use Supabase Auth for people who arrive from the workspace. Remove
   any login or sign up screen in front of the app's pages. Do not add
   "Sign in with Google" or any other login page. Do not set cookies.

6. When the session state is "not_framed", show: "Open this app from XRAY
   Workspace: it signs you in." When it is "ended", show: "Your workspace
   session has ended. Re-open this app from the workspace."

7. Change the "build" script in package.json to:
   vite build && node scripts/check-client-bundle.mjs dist

When you are done, list every file you changed, and confirm that every file
in step 1 is unchanged.
```

Whether Lovable's AI keeps the uploaded files byte for byte across later
edits is **unverified**. After every change in Lovable, diff the files in
step 1 against this folder. `recipes-kit.test.mjs` in this repository shows
how: it compares every copy to its source.

## 5. One origin: host the page and rewrite `/api/*` to the function

The Workspace finds every contract path on **the same origin as the
registered base URL**, and the embed page must be on that origin too.
`https://<ref>.supabase.co/functions/v1/workspace` cannot be registered
directly. So the static host serves the page and **rewrites** (never
redirects) `/api/*` to the edge function. Register the host's origin as the
app's base URL.

Each host's files set the one header the frame needs and leave out the one
that breaks it:

```http
Content-Security-Policy: frame-ancestors https://workspace.xray.tech
```

and **no** `X-Frame-Options` (it overrides `frame-ancestors` with `DENY`).

| Host | Files | Put them |
| --- | --- | --- |
| Netlify | [`hosting/netlify/_headers`](./hosting/netlify/_headers), [`_redirects`](./hosting/netlify/_redirects) | in `public/`, so Vite copies them into `dist/` |
| Vercel | [`hosting/vercel/vercel.json`](./hosting/vercel/vercel.json) | the project root |
| Cloudflare Pages | [`hosting/cloudflare-pages/_headers`](./hosting/cloudflare-pages/_headers) in `public/`; [`functions/api/[[path]].js`](./hosting/cloudflare-pages/functions/api/[[path]].js) in the project root; the environment variable `SUPABASE_FUNCTIONS_ORIGIN=https://<ref>.supabase.co` | as listed |
| Lovable hosting | **Unverified.** Unknown whether it can set headers or rewrites. | test on staging first |

Replace `YOUR-PROJECT-REF` with your Supabase project ref.

On Cloudflare Pages, add no `_redirects` file and no top level `404.html`.
Pages already serves `index.html` for the app's own routes, and it follows a
redirect rule even when a file matches, so a `/*` rule would answer the page's
scripts with HTML.

Unverified, and worth checking on the first staging app: that each host's
rewrite forwards `Authorization`, `X-Workspace-Api-Key` and
`X-Workspace-Token` unchanged, and that none adds `X-Frame-Options` of its
own. The certification run checks both.

## 6. Certification

Certification calls the routes in section 2 with two real members in two
organizations, and checks:

| Check | What makes it pass here |
| --- | --- |
| `health` | `/api/v1/health` is public and answers `{"data":{"status":"ok"}}` |
| `resource_list` | the starter record: **an empty list fails** |
| `peer_resource_list` | the second member gets their own starter record |
| `cross_tenant_record`, `cross_tenant_list` | every query filters by both owner fields; another member's id is a 404 |
| `unauthenticated_denied`, `tampered_token_denied` | the API key and a valid token are both required |
| `hint_not_authoritative` | an `?email=` or `?companyId=` that disagrees with the token is a 403 |
| `embed_frame_ancestors` | the host's `_headers` or `vercel.json` |
| search shape, refusal and isolation | `/api/v1/search` scoped like the list, `q` of 2 to 200 characters |

`lovable-routes.test.mjs` in this repository mirrors each check against the
handler, the way
[`certification.test.mjs`](../../builder-adapter/certification.test.mjs)
does for the adapter.

## 7. Key rotation

The function accepts the current embed key and, while a rotation is under
way, `WORKSPACE_EMBED_KEY_NEXT` as well. To rotate: put the new key in
`WORKSPACE_EMBED_KEY_NEXT`, promote it in the Developer Portal, wait for
tokens signed with the old key to expire (300 seconds at most), move the new
key into `WORKSPACE_EMBED_KEY` and remove `WORKSPACE_EMBED_KEY_NEXT`.

**Unverified:** whether the Workspace stages a new embed key before
promoting it (so both are valid for a while) or cuts over at once. If it
cuts over at once, set `WORKSPACE_EMBED_KEY_NEXT` just before you promote.

## 8. Before you list it

This recipe signs people in, keeps tenants apart, and passes the
certification checks above. Before the app is listed for real members:

- **Privacy routes.** It declares `merge`, `orgExport` and `orgOffboard` as
  not served. Add them from
  [`privacy.mjs`](../../embedded-team-app/privacy.mjs) if the app keeps data
  about members that an organization would export or delete.
- **Your browser matrix**, from
  [`../BROWSER-MATRIX-TEMPLATE.md`](../BROWSER-MATRIX-TEMPLATE.md), filled in
  from a staging app.
- **Your runbook**, from [`../RUNBOOK-TEMPLATE.md`](../RUNBOOK-TEMPLATE.md).
- New apps start `EXPERIMENTAL`, with a synthetic identity. Real identity
  needs review; see
  [`../PARTNER-CERTIFICATION-CHECKLIST.md`](../PARTNER-CERTIFICATION-CHECKLIST.md)
  for what a review covers.

## What is tested, and what is not

| Tested in this repository | Not tested (needs a live project) |
| --- | --- |
| The verifier against every contract vector, in Node and under Deno | Supabase's edge runtime itself (Deno is not the same runtime) |
| `deno check` of `index.ts`; the handler served by `Deno.serve` on a loopback socket | A deployed Supabase function, its URL prefix, `verify_jwt = false` |
| Every certification check, against the handler | A real certification run |
| The page's handshake, in Node with a fake window, including the origin pin and the source check by mutation | A real browser in a real Workspace frame |
| The bundle check against clean and leaking fixtures | Lovable's own build |
| The hosting files' headers and rewrites, as text; the Cloudflare forwarder in Node | Netlify, Vercel or Cloudflare actually serving them |
| The store's queries against a fake PostgREST | Real PostgREST, including the duplicate ignoring insert |
