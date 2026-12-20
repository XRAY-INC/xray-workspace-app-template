# The direct path: a code builder app inside Workspace

For apps made in builders that give you the code (Lovable, Replit). The app
speaks the Workspace embed handshake itself, exactly like
[`embedded-team-app`](../embedded-team-app). Nothing sits in between, so there
is no adapter to run and no third party cookie to lose: the Workspace token
lives in the page's memory and travels to the app's server as a header.

Prefer this path whenever the builder gives you code. The adapter
([`README.md`](./README.md)) is for builders that do not.

```text
Workspace frame ──postMessage: identity token──▶ the app's page (keeps it in memory)
                                                    │ Authorization: Bearer <token>
                                                    ▼
                                                 the app's server: verify it, ask Workspace "still allowed?"
```

This page is everything you need. You do not have to read anything else to
finish, though the links explain why each rule exists.

**Complete, tested recipes** for two builders live in
[`../direct-path-recipes/`](../direct-path-recipes): a
[Lovable app with a Supabase edge function](../direct-path-recipes/lovable/README.md)
and a [Replit Node app](../direct-path-recipes/replit/README.md), with a
runbook template, a browser matrix template and a partner certification
checklist.

---

## 1. Copy the kit, and never edit it

Copy the folder [`direct-path-kit/`](./direct-path-kit) into the app as
`workspace-kit/`, unchanged:

| File | Goes | Does |
| --- | --- | --- |
| `protocol.mjs` | the browser (served as a static file) | announces `ready`, accepts the token only from the Workspace origin **and** the parent window |
| `identity-token.mjs` | the server | verifies the token: HS256 only, constant time, issuer, audience, at most 300 seconds, no grace |
| `authorize.mjs` | the server | asks the Workspace what is true **now**, and fails closed on everything |
| `workspace-gate.mjs` | the server | the one function every API route calls (section 3) |

The first three are byte for byte the reference's
([`embedded-team-app`](../embedded-team-app)); a test in this repository fails
if they ever differ. The kit needs `node:crypto` and `zod`, nothing else.
[`direct-path-kit/README.md`](./direct-path-kit/README.md) has the notes for
each builder (where the server code runs, how to set the frame header, which
built in sign in to leave off).

**The kit is the part the client must not change.** Put a comment at the
top of each file, and tell the builder's AI the same (the prompt in section 5
does). If a later edit in the builder rewrites them, sign in breaks or, worse,
stops checking. The checklist in section 6 catches it.

## 2. The page: hand the token to your own server only

```js
import { acceptTokenMessage, readyMessage } from "./workspace-kit/protocol.mjs";

const WORKSPACE = "https://workspace.xray.tech"; // exactly the origin, from config
let token = null; // memory only: never the URL, storage, cookies or a log

window.addEventListener("message", (event) => {
  const accepted = acceptTokenMessage(event, { expectedOrigin: WORKSPACE, parentWindow: window.parent, selfWindow: window });
  if (accepted.ok) token = accepted.token;
});
window.parent.postMessage(readyMessage(), WORKSPACE);

export const api = (path, init = {}) =>
  fetch(path, { ...init, credentials: "omit", headers: { ...init.headers, authorization: `Bearer ${token}` } });
```

The token lasts at most 300 seconds and there is no refresh endpoint:
**announcing `ready` again is the renewal.** Re-announce about 20 seconds
before it expires, and on a `401 TOKEN_EXPIRED`; stop after three attempts
and tell the member to re-open the app from the workspace.
[`embedded-team-app/public/app.mjs`](../embedded-team-app/public/app.mjs)
does exactly this; copy its `reHandshake` and the renewal timer in `bootstrap` if the
builder's AI asks how.

## 3. The server: verify on every call, authorize before writes

Every API route the page calls goes through the kit's gate. Build it once, at
start up, from the app's own settings (it throws at start up if a setting is
missing or wrong, rather than letting requests through unchecked):

```js
import { createWorkspaceGate } from "./workspace-kit/workspace-gate.mjs";

const gate = createWorkspaceGate({
  slug: process.env.WORKSPACE_SLUG,                 // your registered app id
  embedKeys: [process.env.WORKSPACE_EMBED_KEY],     // verification only
  workspaceOrigin: "https://workspace.xray.tech",
  workspaceApiKey: process.env.WORKSPACE_API_KEY,   // server only, never in the page
});

// In every route. `write`: anything that changes data, or reads someone else's.
const checked = await gate(req, { write: true });
if (checked.status) return res.status(checked.status).json({ error: { code: checked.code, message: "Not allowed." } });
const { email, companyId, isAdmin } = checked.access; // the ONLY identity you use
```

The rules this keeps, and the reference that answers each the same way
([`embedded-team-app/server.mjs`](../embedded-team-app/server.mjs)):

| Situation | Answer |
| --- | --- |
| No token, a bad signature, wrong audience, expired | `401` (`TOKEN_EXPIRED` only for a genuinely expired one, so the page knows to re-announce) |
| An `org-export` token used anywhere but the export | `403 SCOPE_INSUFFICIENT` |
| A demo or placeholder organization | `403 TENANT_NOT_ELIGIBLE` |
| A read only token trying to write | `403 SCOPE_INSUFFICIENT` |
| The workspace says the member is no longer allowed | `403 NOT_AUTHORIZED` |
| The workspace cannot be reached, times out, or answers oddly | `503`, never an allow |
| Someone else's record by id | `404`, the same as an id that never existed |
| An email in the body or the query that disagrees with the token | refused, never resolved |

Scope every query by **both** `companyId` and `email` from the token. A person
can belong to several organizations, and an email alone is not a tenant.
Never cache an allow from `authorizeRequest`.

## 4. Let the workspace frame it

The page must answer with a CSP whose `frame-ancestors` names the workspace
origin, and **no** `X-Frame-Options` header (it would override the CSP with
`DENY`). Certification checks this header.

```http
Content-Security-Policy: frame-ancestors https://workspace.xray.tech
```

| Builder | How | Status |
| --- | --- | --- |
| **Replit**, static deployment | In `.replit`, add a response header (republish to apply). Replit reserves some headers; `Content-Security-Policy` is not one of them. | Documented |
| **Replit**, autoscale or reserved VM | The app's own server sets the header on the page's response, like `embedded-team-app/server.mjs` does on `/embed`. | Standard |
| **Lovable** | **Unknown. Open question.** Lovable does not document how a published app sets response headers, nor whether it sends `X-Frame-Options` by default. Test it on the first pilot before promising anything. | Not documented |
| **Lovable**, built app on another host | Netlify `_headers`, `vercel.json` or Cloudflare Pages `_headers`, with a rewrite of `/api/*` to the edge function: [`../direct-path-recipes/lovable/hosting/`](../direct-path-recipes/lovable/hosting). | Copyable files, not run live |

```toml
# .replit, static deployments
[[deployment.responseHeaders]]
path = "/*"
name = "Content-Security-Policy"
value = "frame-ancestors https://workspace.xray.tech"
```

## 5. A prompt for the builder's AI

Paste this into Lovable's or Replit's chat, after uploading the kit's four files.
Replace the two bracketed values.

```text
I am adding sign in through XRAY Workspace to this app. The app will open
inside a Workspace frame and get the signed in person from it. Make ONLY the
changes below and do not change anything else in the app: no screens, no
styles, no data model, no other logic.

1. Add these four files exactly as uploaded, byte for byte, in one folder
   named workspace-kit. Never edit, reformat, rename, "improve" or regenerate
   them, now or in any later change:
   - workspace-kit/protocol.mjs        (served to the browser as a static file)
   - workspace-kit/identity-token.mjs  (server only)
   - workspace-kit/authorize.mjs       (server only)
   - workspace-kit/workspace-gate.mjs  (server only)
   Put this comment at the top of each: "Workspace sign in. Do not edit."

2. In the browser, on start up: import readyMessage and acceptTokenMessage
   from protocol.mjs. Listen for "message" events and accept a token only
   through acceptTokenMessage, with expectedOrigin set to
   [https://workspace.xray.tech], parentWindow window.parent, selfWindow
   window. Keep the token in a variable in memory only. Never put it in the
   URL, localStorage, sessionStorage, a cookie, or a console log. Then post
   readyMessage() to window.parent with that same origin as the target.
   Send the token to this app's own server, and nowhere else, as the header
   "Authorization: Bearer <token>" on every API call.

3. Renewal: the token lasts at most 300 seconds. About 20 seconds before it
   expires, and whenever the server answers 401 with code TOKEN_EXPIRED,
   post readyMessage() again and use the new token. After three attempts
   without success, stop and show: "Your workspace session has ended.
   Re-open this app from the workspace."

4. On the server, at start up, build one gate with createWorkspaceGate from
   workspace-gate.mjs (slug: [your-slug], embedKeys: [WORKSPACE_EMBED_KEY],
   workspaceOrigin: [https://workspace.xray.tech], workspaceApiKey:
   WORKSPACE_API_KEY). EVERY API route calls await gate(req, {write}) first,
   with write true for anything that changes data or reads another person's.
   If the answer has a status, answer with that status and its code and stop.
   Otherwise the signed in person is answer.access.email and
   answer.access.companyId and nothing else: never take an email, a user id,
   an organization or a role from the request body, the query or a header.
   Never cache the gate's answer.

5. Scope every database query by BOTH companyId and email from the token.
   A record that belongs to someone else answers 404, the same as one that
   does not exist.

6. Read WORKSPACE_EMBED_KEY and WORKSPACE_API_KEY from server side secrets.
   They must never reach the browser. Remove any other sign in screen that
   the app shows to people who arrive from the workspace.

7. Make the page's responses carry the header
   Content-Security-Policy: frame-ancestors [https://workspace.xray.tech]
   and make sure no X-Frame-Options header is sent.

When you are done, list every file you changed and confirm the four
Workspace files are unchanged.
```

## 6. What the client may edit, and what breaks sign in

Give this to the client.

| Safe to change in the builder, any time | Breaks sign in, or quietly stops checking it |
| --- | --- |
| Screens, layout, colours, text and labels | Editing, regenerating or deleting any file in `workspace-kit/` |
| New pages, fields, tables and workflows | Adding a login screen, or "Sign in with Google" in front of the app |
| Business logic inside a route, after `gate` | Removing `gate` from a route, or adding a route without it |
| Adding integrations (email, payments) server side | Reading the user from the request instead of the token |
| | Storing the token anywhere but memory |
| | Changing the CSP header, or adding `X-Frame-Options` |
| | Renaming or moving the app to a new domain (the registration and the CSP name the old one) |

**After every republish,** open the app from Workspace once. If it shows a
sign in screen of its own, or a blank frame, one of the right hand column
happened. Ask XRAY before the next edit.

## 7. Register it, and certify it

The kit signs people in. To be **listed** in Workspace, the app also
serves the contract every app serves (the reference serves all of it):
`/api/v1/health`, `ready`, `manifest`, owner scoped `/api/v1/resources`,
`/api/v1/search` and `/api/v1/search/items/{id}`, `/api/v1/subject/merge`,
and the two privacy routes from
[`privacy.mjs`](../embedded-team-app/privacy.mjs) (one more file, also not to
edit). See [`docs/contract.md`](../../docs/contract.md). Then:

1. Register the slug in the Developer Portal (`/developer`) as an
   organization admin. Store the API key, embed key and signing key in the
   app's server side secrets.
2. Publish, then run **Certify**. An empty resource list fails it, so the app
   needs at least one record per member (a starter record on first use, as
   the reference does).
3. Submit for review. New apps start `EXPERIMENTAL`, with a synthetic
   identity; real identity needs `PARTNER` trust after review and a signed
   data agreement.

## Open questions for this path

| Question | Answered by |
| --- | --- |
| Can a published Lovable app set `frame-ancestors`, and does it send `X-Frame-Options` by default? | Live test (XRAY has a Lovable account) |
| Does Lovable keep the kit byte for byte across later AI edits? | Live test: republish after an unrelated change and diff them |
| Lovable's backend runs on Supabase edge functions (Deno). Do `node:crypto` and `zod` import cleanly there? | Under the Deno CLI, yes: [`direct-path-recipes/deno/`](../direct-path-recipes/deno/edge-function.test.mjs) runs the unchanged kit against the contract vectors. Supabase's own edge runtime: live test |
| What do Replit autoscale deployments frame by default? | Live test |
| Bolt, v0, FlutterFlow and WeWeb: where does exported server code run, and can it set `frame-ancestors`? | Live test per builder (see the kit's README) |
| Google Apps Script: does a script page reach the Workspace frame as `window.parent` through HtmlService's own frames? | Live test. If yes, this path; if not, an adapter launch token |
