# sdui-todo: a server-driven UI reference

A tiny, runnable demonstration of the workspace's **server-driven UI (SDUI)**
model: your service ships **no frontend**, and the workspace renders its UI
from structured block JSON.

The product here is a to-do list. It uses the workspace's block types
(headings, paragraphs, stats, a card, a table, an add-task form, lists whose
rows link to a page per task, and buttons), so you can see what the contract
expresses without your service owning any React, CSS or HTML. Everything it
emits is accepted by XRAY Workspace as it runs today, and a test holds it there.

```bash
npm run start:sdui            # http://localhost:4801
```

The sibling app, [`embedded-team-app`](../embedded-team-app), is the other
shape: the workspace frames a page you serve yourself. Read that one for
identity across a frame boundary. Read this one for server-driven UI.

## The mental model

```
        SERVICE (headless, ships no UI)                 WORKSPACE (owns rendering)
   ┌───────────────────────────────────┐          ┌──────────────────────────────┐
   │ todo-service.ts                    │          │ the workspace's renderer     │
   │  listPages()   → PageRef[]         │  JSON    │  one view per block          │
   │  getPage(id)   → PageDocument ─────┼─────────►│  drawn with shell tokens     │
   │  runAction(id) → ActionResult      │◄─────────┼─ button click → POST action  │
   └───────────────────────────────────┘  action  └──────────────────────────────┘
             │ data from
             ▼
   your own API, or the seed fallback
```

The service returns **UI as data**. The renderer is the only thing that knows
what a to-do _looks_ like, and it lives in the workspace. Point the renderer at
a different service and it draws that product instead. That is the whole idea.

## Files

| File                         | Role                                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------------ |
| `server.mjs`                 | The runnable service: every required endpoint, pages, one form action, search, subject merge, org export and offboarding, tenant isolation |
| `privacy.mjs`                | Org export and the signed offboarding queue. A byte-identical copy of the embedded app's; a test fails if they drift |
| `blocks.ts`                  | The block vocabulary as a Zod schema + TS types: validate your own output against it             |
| `types.ts`                   | The service's private domain model (`Todo`)                                                      |
| `todo-repository.ts`         | Data layer: an upstream-API adapter **and** a seed fallback behind one interface                 |
| `todo-service.ts`            | The headless service: produces `PageDocument`s and handles actions                               |
| `todo-contract.test.ts`      | Holds the tenancy rule and parity with the workspace mechanically                                |
| `renderer/BlockRenderer.tsx` | A self-contained renderer (React, lucide) that draws documents the way the shell does            |
| `SduiTodoApp.tsx`            | A demo harness standing in for the shell (sub-nav, fetch, action round trip)                     |

`server.mjs` has zero dependencies and is what you register. The `.ts` files
are the same service written as typed modules, for reading and copying.

## Block vocabulary

The workspace accepts nine block types and nothing else. It validates every
page on the way through and refuses the **whole page** if one field is off, so
`blocks.ts` allows exactly what it does:

| Block     | Fields                                                                                 |
| --------- | -------------------------------------------------------------------------------------- |
| `heading` | `text`, `level` (2 or 3)                                                               |
| `text`    | `md` (bold, italic and links; no raw HTML)                                             |
| `stat`    | `label`, `value`, optional `trend` (`up` `down` `flat`) and `emphasis`                 |
| `table`   | `columns` (`key`, `label`), `rows`, optional `rowActions`                              |
| `list`    | `items`: `title`, optional `body`, `deepLink`, `actions`. An empty list is fine.       |
| `card`    | `title`, optional `body`, `icon`, `accent`, `actions`                                  |
| `media`   | `url` (https, on your registered origin), `alt`                                        |
| `form`    | `fields` (`name`, `label`, `type`, optional `required`, `options`), `submit`           |
| `actions` | `buttons`, at least one                                                                |

The rules partners have tripped on:

- **Buttons** (`actions`, `submit`, `rowActions`, `buttons`) need a `style`:
  `primary`, `secondary` or `danger`. An action `id` may contain only letters,
  digits, `-` and `_`, because it becomes part of a URL path. Join a verb and a
  target as `complete--t3`, not `complete:t3`.
- **Card `accent`** is one of `neutral` `brand` `success` `warning` `danger`
  `info`. **`icon`** is one of the 22 names in `blocks.ts`.
- **A list row's `deepLink`** makes its text a link. To open another of your
  pages use `/svc/<your slug>/<page id>`. The page id does not need to be in
  your page list, so a detail page per record works (this sample's
  `todo-<id>`).
- **Every text field except `md` is plain text**: anything that opens a tag
  refuses the page.

Styling is **tokens only**: a block picks a semantic `accent` / `icon` /
`emphasis` from a fixed allowlist, and the shell owns every real style rule.
So dark mode, accessibility and re-brands apply automatically, and no
third-party CSS ever enters the workspace origin.

When the workspace refuses a page, your organization (and XRAY's platform
admins) see why in place of it, down to the field:
`The service returned an invalid page (schema: blocks.2.accent: …)`. Other
organizations see only that the page was invalid.

A page document's `title` is the page's name, and the workspace shows it in its
top bar. `subtitle` is one plain line on what the page is for, shown right
under the bar.

## The tenancy rule

Every repository method takes `email` **first**, because it is the tenant key,
not a label. The workspace has already proved that identity: it arrives in the
verified identity token (`server.mjs` `resolveIdentity`), never from a
`?email=` hint, which is refused outright when it contradicts the token.

Reads scope by construction: `fetchTasks({ email })` can only return the
caller's rows. **Writes cannot.** `updateTask(id, …)` is addressed by id, so
the id has to be proved to belong to the caller _before_ the write: read the
record, check ownership, write, and answer **404** on a miss, never 403. A 403
would confirm the id exists to whoever guessed it.

`todo-contract.test.ts` holds that line, including the case that matters most:
when the ownership check fails, no write is attempted at all.

## Privacy: on by default

The manifest declares `orgExport` and `orgOffboard`, and asks for the
`companyId` grant they need: lists here are keyed per **person**, so the app
records which organizations each person used it from, and that is how it
finds an organization's data.

- `POST /api/v1/org/export` (token of scope `org-export`, `companyId` = the
  organization) returns every member's to-dos.
- `POST /api/v1/org/offboard` is believed only with a valid `X-XR-Signature`.
  Set `SIGNING_KEY` (and `WORKSPACE_ORIGIN` for the ack); without the key the
  route answers `503`, which the workspace retries, never an unsigned `200`.
  After the grace period (`OFFBOARD_GRACE_HOURS`, default 168) the lists of
  people who used the app only from that organization are deleted; a person
  who also uses it from another organization keeps theirs, and the ack's note
  says how many. If your rows carry the organization, as the embedded app's
  do, you delete by organization and need none of this.

See [`docs/contract.md`](../../docs/contract.md#privacy-export-and-offboarding-on-by-default).

## Parity with the workspace

A sample that is more permissive than the workspace teaches you to emit
documents the workspace will refuse. So `todo-contract.test.ts` checks
`blocks.ts` against the workspace's real verdicts, recorded in
[`contract/workspace-v1.json`](../../contract/workspace-v1.json):

- **Deep links.** `DeepLink` accepts and refuses exactly what the workspace's
  `deepLinkSchema` does: workspace-relative paths yes; protocol-relative,
  backslash, control-character and scheme tricks no.
- **Whole pages.** For every page document in `sdui.blocks.pages` (the cases
  above, among others), `PageDocument` gives the workspace's verdict. The one
  exception is a `media` URL on the wrong origin: `blocks.ts` cannot know your
  registered origin, so check that yourself.
- **Tokens.** The accent, icon and field-type lists equal the workspace's.
- **This sample's own pages.** Every page `todo-service.ts` serves, including
  the per-task page its list rows link to, parses, and every action id fits
  the workspace's pattern.
- **Markdown.** `SafeMarkdown` refuses raw HTML and caps length at the
  workspace's ceiling. It deliberately does **not** reproduce the workspace's
  link scanner (see the note in `blocks.ts`), and a test pins that gap so it
  stays a decision rather than a surprise: an unsafe link passes here and is
  still refused by the workspace.

Run it with `npm run test:sdui`.

## Data source

`resolveRepository()` tries an upstream client and falls back to seed data,
reporting which one served (`RepositoryResult.source`), so the demo shows
sample data with an honest notice instead of failing. Pass your own API client
(anything shaped like `TasksClientLike`) to serve real rows.

## How it becomes real

1. Your service serves `GET /api/v1/pages`, `GET /api/v1/pages/{id}` and
   `POST /api/v1/actions/{id}` returning this exact JSON (`server.mjs` does).
2. You declare `"capabilities": { "pages": true }` in your manifest.
3. The workspace renders your pages with its own renderer, including the
   loading, empty, error, accessibility and theming states, so your service
   never has to.
