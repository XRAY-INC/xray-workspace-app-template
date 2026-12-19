# records-front-end

A small code front end on a client's own data. It brings ONE table from the
client's Airtable into XRAY Workspace, behind the Workspace sign in, scoped to
the member's organization.

```bash
node --test examples/records-front-end/*.test.mjs     # the rules and the certification mirror (~1s)

cp examples/records-front-end/.env.example examples/records-front-end/.env   # fill it in, then
node --env-file=examples/records-front-end/.env examples/records-front-end/server.mjs
```

**Status: reference, built to pass certification.** It serves the whole
contract it declares, and every certification check that applies has a
passing test here. All of it was tested against stand ins (a stubbed
Workspace callback and a fake Airtable), not against the real services.

XRAY's own services use a shared internal Airtable package; this transport is
for client code.

---

## When to use it

Most clients keep their data in Airtable or Zapier Tables. Their native front
ends cannot take a Workspace identity:

| Tool | In Workspace natively | Why |
| --- | --- | --- |
| Airtable Interfaces | Content only (a public embed, no sign in) | An interface shared publicly shows the same thing to everyone; one that needs a sign in needs an Airtable account, not a Workspace one |
| Zapier Interfaces | Content only | Same: public, or Zapier's own sign in |
| **This app** | **Real identity** | It verifies the Workspace member, then reads and writes the client's table through the vendor's REST API, filtered to that member's organization |

So when a client wants their Airtable (or Zapier Tables) data inside
Workspace, with each organization seeing only its own rows, the way in is a
small code front end like this one, registered as an ordinary Workspace app.
It is the "direct path" for data that lives in a no-code store.

| Vendor | Transport |
| --- | --- |
| Airtable | Included: [`transport.mjs`](./transport.mjs) |
| Zapier Tables | Same model, transport not included [unverified] |

## How tenancy works

The client's table gets two columns this app owns:

| Column (config) | Holds | Who writes it |
| --- | --- | --- |
| `RECORDS_ORG_FIELD` | The Workspace organization id (`companyId`) | This app, on every create, from the verified token |
| `RECORDS_OWNER_FIELD` | The creator's email, lowercased | This app, on every create, from the verified token |

- **A member's resources** (`/api/v1/resources`, ⌘K search and lookup) are
  the records they created in their organization. Someone else's record
  answers **404**, exactly like an id that does not exist.
- **The framed page** lists every record in the member's organization (each
  marked "Yours" or not, never with a colleague's email) and creates new ones.
  Both read other people's rows or write, so both ask the workspace first
  through the authorize callback.
- **A create** may set only the title column and the columns in
  `RECORDS_EXTRA_FIELDS`. A body that names the org or owner column, in any
  spelling or case, is refused with `400 IDENTITY_FIELD_REFUSED` and logged
  (by count, never by value). The transport refuses it again.

### Formula injection, the main risk

Reads filter with Airtable's `filterByFormula`, and the org id and the email
go into it. A value that closed its string literal could add `OR TRUE()` and
read every organization's rows. Four locks, any one of which holds on its own:

1. The org id must pass the Workspace's `isRealTenant` (letters, digits, `_`
   and `-` only) before it goes anywhere near a query.
2. Every value is a double quoted literal, and a value holding anything that
   could end or bend it (`"`, `\`, control characters, line separators,
   typographic quotes) is refused, never escaped, so nothing depends on how
   Airtable escapes inside formula strings. The exact strings are asserted:
   `AND({Workspace Org}="org-0000aaaa1111bbbb",{Created By}="member@example.com")`.
3. Column names are never escaped: `config.mjs` refuses any name that could
   close `{...}`, at startup.
4. After every read, the records are filtered by org and owner AGAIN in code.
   A test makes the fake store ignore the filter entirely and shows nothing
   leaks.

The fake Airtable does not evaluate formulas. It parses only the exact shape
the transport emits and answers 422 to anything else, so a hostile value that
broke out of its literal would fail the test, not quietly pass it (a test
proves the fake refuses such a formula).

## What it serves

| Endpoint | Credentials | What it does |
| --- | --- | --- |
| `GET /api/v1/health`, `ready`, `version`, `manifest` | none | 200, never a redirect (a trailing slash is the same path) |
| `GET /api/v1/resources` | service key + token | The caller's own records in their organization |
| `GET /api/v1/resources/{id}` | service key + token | One of them; anyone else's is 404 |
| `GET /api/v1/search?q=&limit=` | service key + token | Own records whose title matches; `deepLink` is `/svc/<slug>?at=/embed?record=<id>` |
| `GET /api/v1/search/items/{id}` | service key + token | One result by id; not yours and not found are one answer, 404 |
| `POST /api/v1/org/export` | service key + `org-export` token | Every record in that organization, with the owner email; `complete: false` with a note when the store cannot be read or holds more than 1000 rows |
| `POST /api/v1/org/offboard` | service key + signed notice | Queued, then acked after the grace period (below) |
| `GET /embed` | none (CSP `frame-ancestors` the workspace) | The framed page |
| `GET /app/records` | bearer token, any of `read` `write` `embed`, authorize callback | The organization's records, for the page |
| `POST /app/records` | bearer token, `write` or `embed`, authorize callback, `Idempotency-Key` | Create one record |

The manifest declares exactly this: `embed`, `search`, `searchLookup`,
`orgExport`, `orgOffboard`. **`merge: false`**: folding one person into
another would mean rewriting the owner column of rows in the client's table,
a write into client data this example does not make. `pages: false`.

**The page's gates**, in order: a verified token; the scope (a `read` token
lists but never writes; `org-export` and `merge` tokens open nothing); a real
tenant; then the authorize callback. Only the workspace saying no is
`403 NOT_AUTHORIZED`; not being able to ask (timeout, network, 429, 5xx, a
bad answer) is `503 AUTHORIZATION_UNAVAILABLE`. A vendor failure is
`502 VENDOR_UNAVAILABLE`, or `429` with `retry-after: 30` when the vendor
rate limited us.

**Offboarding never deletes the client's vendor rows.** This app holds no
copy of the organization's records; its only per-organization state is the
create idempotency ledger, which it deletes. The ack to the workspace is
`deleted` with a note saying the rows in the client's own table were not
deleted, because the client owns that table. Removing them, if the client
wants that, is the client's job in Airtable.

**The page.** An `sr-only` `<h1>`, the create form, and the organization's
records. The handshake is embedded-team-app's, through its `protocol.mjs`
served unchanged: `ready`, then a theme or token accepted only from the
exact workspace origin AND the parent window, the token in one module
variable and sent only to this app as `Authorization: Bearer`, renewal by
announcing again 20 seconds before expiry, at most 3 times. Dark by default;
`?theme=light` and the workspace's theme message override it. Gutters
16/24/32px. The motion keyframes are copied unchanged from
`embedded-team-app/public/app.css`.

## Certification: every harness check, and the test that holds it

All in [`certification.test.mjs`](./certification.test.mjs), against the real
handlers, with two random canary identities A and B in different
organizations. Records are seeded for both first (this app never creates a
row because someone looked), so an empty list is never the outcome.

| Harness check | Test |
| --- | --- |
| `credentials` | Platform side; not mirrored |
| `health` | `health: health, ready and manifest answer 200 and never redirect` |
| `resource_list` | `resource_list: A's authenticated list answers 200 and is NOT empty` |
| `peer_resource_list` | `peer_resource_list: the same for B` |
| `cross_tenant_record` | `cross_tenant_record: A's record asked for as a fully authenticated B is refused (404)` |
| `cross_tenant_list` | `cross_tenant_list: A's record id is absent from B's list` |
| `unauthenticated_denied` | `unauthenticated_denied: no key and no token, only a hint naming A, ...` |
| `tampered_token_denied` | `tampered_token_denied: the key, a token whose signature fails, and a MATCHING hint are refused` |
| `hint_not_authoritative` | `hint_not_authoritative: B's valid token with a hint naming A never yields A's record` |
| `embed_frame_ancestors` | `embed_frame_ancestors: the embed page's CSP names the workspace in frame-ancestors` |
| `embed_v2_manifest` | Not declared (v1 handshake only); not mirrored |
| search shape, refusal, isolation | `search_contract`, `search_denied`, `search_isolation` |
| `search_lookup_contract` | `search_lookup_contract: an unknown id is a 404; A's own result comes back by its id` |
| `search_lookup_isolation` | `search_lookup_isolation: B asking for A's result by id is refused` |
| `search_lookup_denied` | `search_lookup_denied: a lookup with no identity is refused` |
| `org_export_contract` | `org_export_contract: A's export token gets A's organization, ...` |
| `org_export_isolation` | `org_export_isolation: B's token asking for A's organization is refused` |
| `org_export_denied` | `org_export_denied: an export with no identity is refused, ...` |
| `org_offboard_denied` | `org_offboard_denied: an uninstall notice with no credentials, or the key but no signature, is refused` |
| merge checks | Not declared; `merge is not declared, and not served` |
| manifest schema | `the live manifest validates against the workspace's registration schema, ...` (Ajv 2020) |

[`records.test.mjs`](./records.test.mjs) holds the rest: config rules, the
transport (exact formula strings, hostile values, timeouts, every non-2xx,
malformed and oversized bodies, the token only ever in one header), tenancy,
the scope / authorize / 503 split, idempotency, and that no audit event
carries a token or an email.

## Running it for real

1. Add the two columns to the client's table (single line text), and make a
   personal access token limited to that one base with record read and write
   scopes only [unverified scope names: `data.records:read`, `data.records:write`].
2. Register the app in the Developer Portal (`/developer`) as an organization
   admin; store the API key, embed key and signing key in `.env`.
3. Deploy, then seed at least one record for each certification identity
   (they are in your own organization at the `EXPERIMENTAL` tier), and run
   **Certify**.

## Airtable facts relied on, not verified against the live API

- `GET /v0/{baseId}/{tableId}` with `filterByFormula`, `pageSize` (at most
  100) and an `offset` continuation token; answers `{records, offset?}` [unverified]
- `GET /v0/{baseId}/{tableId}/{recordId}` answers one record, 404 when unknown [unverified]
- `POST /v0/{baseId}/{tableId}` with `{"fields": {...}, "typecast": false}`
  answers the created record [unverified]
- `Authorization: Bearer <personal access token>` [unverified]
- `{Field Name}` references a column; `AND(a=b, c=d)` compares text exactly [unverified]
- Field names in formulas are not case sensitive (why config compares them
  without case) [unverified]
- Record, base and table ids are a three letter prefix and 14 letters or
  digits [unverified]
- Empty cells are left out of `fields` [unverified]
- A rate limited client should wait 30 seconds after a 429 [unverified]
- 401/403 for a bad or under-scoped token, 422 for a bad formula or field [unverified]

## Not proven

- Nothing here has run against real Airtable. Every fact above is from
  memory of the docs, not a live call.
- Zapier Tables: no transport, and its filter language is not studied.
- `ready` answers 200 once the process is up; it does not probe Airtable
  (that would spend the client's rate limit on every check).
- The page in a real browser and in Safari. The handshake module is the one
  embedded-team-app's browser tests cover; this page's own script is not
  browser tested.
- Lists read at most 100 records (resources, search, the page) and 1000 for
  the export; a bigger table is truncated, and the
  export says so with `complete: false`.
- Owner matching is exact: the app writes emails lowercased, so a row typed
  by hand with capitals in the owner column will not match.
- The idempotency ledger is in memory, like every store in this repository.
- Whether the workspace's authorize callback answers with `access` when the
  `access` grant is off; this manifest requests it so the callback's answer
  passes `authorize.mjs`.
- What the real harness's synthetic identity uses as `companyId`. If it ever
  has a reserved prefix (`demo-`, `probe-`), `isRealTenant` refuses it with
  403 and `resource_list` would not pass.

## Files

| File | What it is |
| --- | --- |
| `app.mjs` | The request handler: contract, page backend, tenancy |
| `transport.mjs` | The vendor interface (documented at the top) and the Airtable transport |
| `config.mjs` | `RECORDS_*` configuration, Zod, fail closed |
| `server.mjs` | Entry point |
| `public/records.mjs`, `public/records.css` | The framed page |
| `stand-ins/fake-airtable.mjs` | TEST ONLY: the three Airtable calls, with a strict formula parser |
| `test-support.mjs` | Test scaffolding |
| `records.test.mjs`, `certification.test.mjs` | The tests |
| `.env.example` | Every variable, with placeholders |
