# builder-adapter

A reference for putting an app made in an AI builder (Lovable, Replit,
Base44, Zite) inside XRAY Workspace, behind the Workspace sign in, while the
client keeps editing it in the builder.

```bash
npm run test:adapter                  # the adapter's rules, the certification mirror, config (~1s)
npm run test:adapter:browser          # three real sites in full Chromium (~20s)
npm run test:adapter:browser:webkit   # the same in Playwright WebKit, which is NOT Safari (~15s)

cp examples/builder-adapter/.env.example examples/builder-adapter/.env   # fill it in, then
npm run start:adapter
```

**Naming.** This middleware is the *Builder Adapter*. It is not Bridge, XRAY's task product.

**Status: proof of concept, built to pass certification.** It serves the
whole contract and every certification check has a passing test here. All of
it was tested against stand ins (a fake Workspace and a fake Base44), not
against the real services. What that proves and what it does not is below.

---

## Two paths, decided by one question: does the builder give you code?

| Builder | Path | How the member gets signed in | Evidence so far |
| --- | --- | --- | --- |
| **Lovable** | Direct | The app itself speaks the Workspace embed handshake, exactly like [`embedded-team-app`](../embedded-team-app) | Docs read. Real test next (see checklist) |
| **Replit** | Direct | Same as Lovable | Docs read |
| **Base44** | Adapter | The adapter verifies the Workspace member, then asks Base44 for a one time sign in link | Proven against a stand in, below |
| **Zite** | Adapter, not built | Zite has no sign in link API. It needs Zite app SSO (Enterprise plan), with the adapter acting as an identity provider | Design note only: [`connectors/README.md`](./connectors/README.md#zite-design-note-no-code) |

**Direct path (code builders).** One page, start to finish:
[`DIRECT-PATH.md`](./DIRECT-PATH.md). Three files from `embedded-team-app`
added unchanged, a server gate, the frame header, a prompt to paste into the
builder's AI, and a checklist for the client.

**Adapter path (no-code builders).** The adapter is a small registered
Workspace app, built once per builder and registered once per client app.
It sits between the Workspace and the builder's hosted app:

```text
Workspace frame ──token──▶ adapter /embed ──Bearer──▶ adapter /adapter/launch
                                                        │ verify token (embed scope), real tenant only
                                                        │ ask Workspace "still allowed?" (current role)
                                                        │ connector: provision member, mint one time link
                                                        │ record the launch (the access record)
                                                        ▼
                           adapter /embed ◀──launch URL─┘
                                │
                                └─ nested frame ─▶ builder app (its own session from here on)
```

The builder app never sees a Workspace token, the browser never sees the
builder's API key, and the email sent to the builder comes from the verified
token, never from the page. The role comes from the authorize callback: a
Workspace owner or admin gets the builder's admin role, everyone else the
member role (both configurable).

---

## Records: the app access record

Certification's `resource_list` fails on an empty list ("insufficient
evidence"), and the harness never creates data for you. The proof of concept
had no records at all, so it could never be certified.

The adapter's honest record is an **app access record**: one per member per
organization, for the one builder app this adapter fronts.

| Field | Meaning |
| --- | --- |
| `id` | the record's id (a UUID) |
| `title` | the app's display name (`ADAPTER_DISPLAY_NAME`), what search finds |
| `builder` | `base44` |
| `member` | the member's email, from the verified token |
| `createdAt` | when the adapter first verified this member |
| `firstLaunchedAt`, `lastLaunchedAt`, `launches` | sign ins to the builder app; `null` and `0` until the first one |

It is created the first time a member is verified: on their first launch, or
on their first authenticated resource read, whichever comes first. That second
trigger mirrors `embedded-team-app`'s starter note, with the same caveat:
**any** verified subject takes this path and gets this row, so a certification
identity is indistinguishable from a member, and there is no probe-only code.
Creating a row on a read is a convenience of an in-memory example; a real
adapter keeps the rows in a database ([`store.mjs`](./store.mjs) says
"persist this") and would normally create them at install or first sign in.

What the records are for, beyond certification: who in the client's
organization has been signed into the builder app, and when. That is what an
organization export returns and what offboarding deletes.

## What it serves

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| `GET` | `/api/v1/health`, `ready`, `version`, `manifest` | public | enveloped, never redirected (a trailing slash is the same path) |
| `GET` | `/api/v1/resources`, `/{id}` | service key **and** signed token | owner scoped access records; someone else's id is `404` |
| `GET` | `/api/v1/search?q=&limit=` | service key **and** signed token | your own record, linking to `/svc/<slug>` |
| `GET` | `/api/v1/search/items/{id}` | service key **and** signed token | one result by id; not yours is `404` |
| `POST` | `/api/v1/subject/merge` | service key **and** a `merge` token | folds access records inside the token's organization; the survivor keeps one record with both histories |
| `POST` | `/api/v1/org/export` | service key **and** an `org-export` token | every access record of the token's organization, and no other |
| `POST` | `/api/v1/org/offboard` | service key **and** `X-XR-Signature` | queued, deleted after the grace period, then acked |
| `GET` | `/embed`, `/embed/*` | public | the framed page: CSP `frame-ancestors` the workspace, `frame-src` the builder, no `X-Frame-Options` |
| `POST` | `/adapter/launch` | bearer token of scope `embed` + **callback** | the sign in; never for a demo or synthetic organization |

The manifest declares exactly these (`search`, `searchLookup`, `merge`,
`orgExport`, `orgOffboard`, `embed.path`; `pages: false`) and validates
against [`contract/manifest.schema.json`](../../contract/manifest.schema.json).

Two things an adapter cannot do, said out loud where they apply:

- **Merge** folds the adapter's records only. The builder app still has an
  account for the absorbed email; whoever owns the builder app merges or
  removes it there.
- **Offboarding** deletes the adapter's records. It cannot delete the
  builder app's accounts or data, and the ack it sends the workspace says so
  in its `note`. The export is `complete: true` for what the adapter holds;
  the builder app's own records are exported from the builder.

## Certification: every harness check, and the test that holds it

[`certification.test.mjs`](./certification.test.mjs) builds its probes the
way the workspace's harness does (service key, a fresh `read` token for a
random canary identity in its own organization, an `?email=&companyId=`
hint, and the same rule: 401, 403 and 404 refuse, 2xx serves, anything else
fails). Each check below is one test of that name.

| Harness check | Covered by |
| --- | --- |
| `credentials` | platform side only; `config.test.mjs` proves the adapter refuses to boot without its keys, which is a precondition, not the check |
| `health` | `health: health, ready and manifest answer 200 and never redirect` |
| `resource_list` | `resource_list: A's authenticated list answers 200 and is NOT empty` |
| `peer_resource_list` | `peer_resource_list: the same for B` |
| `cross_tenant_record` | `cross_tenant_record: A's record asked for as a fully authenticated B is refused (404)` |
| `cross_tenant_list` | `cross_tenant_list: A's record id is absent from B's list` |
| `unauthenticated_denied` | `unauthenticated_denied: no key and no token, only a hint naming A, …` |
| `tampered_token_denied` | `tampered_token_denied: the key, a token whose signature fails, and a MATCHING hint …` |
| `hint_not_authoritative` | `hint_not_authoritative: B's valid token with a hint naming A never yields A's record` |
| `embed_frame_ancestors` | `embed_frame_ancestors: the embed page's CSP names the workspace in frame-ancestors` |
| `search_contract` | `search_contract: a one character query is a 400, and A's own search answers rows …` |
| `search_isolation` | `search_isolation: B searching A's word with a hint naming A never finds A's record` |
| `search_denied` | `search_denied: a search with no identity is refused` |
| `search_lookup_contract` | `search_lookup_contract: an unknown id is a 404; A's own result comes back by its id` |
| `search_lookup_isolation` | `search_lookup_isolation: B asking for A's result by id is refused` |
| `search_lookup_denied` | `search_lookup_denied: a lookup with no identity is refused` |
| `merge_contract` | `merge_contract: folding a fresh address into A answers the shape, and a replay …` |
| `merge_isolation` | `merge_isolation: B's token may never fold anyone into A` |
| `merge_denied` | `merge_denied: a merge with no identity is refused` |
| `org_export_contract` | `org_export_contract: A's export token gets A's organization, in the export shape, …` |
| `org_export_isolation` | `org_export_isolation: B's token asking for A's organization is refused` |
| `org_export_denied` | `org_export_denied: an export with no identity is refused, …` |
| `org_offboard_denied` | `org_offboard_denied: an uninstall notice with no credentials, or the key but no signature, …` |
| `embed_v2_manifest` | not run: the adapter declares no embed protocol v2 |

The table was checked against the harness in `THE-WORKSPACE-PRODUCT`
(`src/lib/platform/certification.ts` at `5e40bcd`). Removing the first-read
provisioning makes `resource_list` and seven other tests fail; removing the
hint check makes `hint_not_authoritative` fail.

---

## What the tests found

The browser test runs three separate sites (`workspace.test`, `adapter.test`,
`builder.test`) over HTTPS. Before every scenario, a **cookie probe** in the
same browser context checks whether an ordinary third party cookie really
comes back; a scenario that needs cookies blocked fails loudly if the probe
says they were kept, so no result can come from blocking that silently did not
take effect.

**Full Chromium**, with third party cookies allowed and then blocked through
the browser's own setting:

| Scenario | Result |
| --- | --- |
| Cookies allowed, builder uses an ordinary session cookie | Signed in, and stays signed in on later requests |
| **Third party cookies blocked**, ordinary session cookie | **Signed out.** The builder never gets its session cookie back |
| Third party cookies blocked, builder uses a `Partitioned` cookie | Signed in, and stays signed in |
| Builder app allows only the adapter to frame it | **Blocked.** It must allow the Workspace origin too |
| A site other than the Workspace frames the adapter | Blocked. No sign in link is ever minted |

**Playwright WebKit** (out of the box, no setting changed):

| Scenario | Result |
| --- | --- |
| Cookie probe | Third party cookies **dropped** by default |
| Ordinary session cookie | **Signed out**, as in blocked Chromium |
| `Partitioned` session cookie | Signed in, and stays signed in |
| Framing rules (both origins needed; a foreign site gets nothing) | Same as Chromium |

**Playwright WebKit is not Safari.** It is the WebKit engine as Playwright
builds it, without Safari's Intelligent Tracking Prevention and without
Safari's own cookie policy. A pass here is a second engine agreeing on the
framing rules and a hint about cookies; it does not replace opening the app
from Workspace in real Safari on a Mac and on an iPhone.

What this means for the strategy:

1. **Cookies are the real risk for hosted builder apps.** Safari blocks third
   party cookies by default and Chrome lets people do the same; WebKit's
   default here agreed. A builder whose app keeps its session in an ordinary
   cookie will look signed out inside Workspace for those people. Whether
   Base44 and Zite use partitioned cookies is unknown until tested, **in real
   Safari first**.
2. **The direct path does not have this problem.** A code builder app that
   follows [`DIRECT-PATH.md`](./DIRECT-PATH.md) keeps its token in memory and
   sends it as a header. No cookie, nothing to block. Prefer the direct path
   whenever the builder gives you code.
3. **Frame permissions need both origins.** In Base44's embed settings ("Only
   these sites"), list the Workspace origin and the adapter origin.
4. **The one time sign in link is a credential in a URL.** Base44 designs it
   that way (60 seconds, single use). The adapter never logs it, sends no
   referrer, and asks for a new one on every open.

The unit tests ([`adapter.test.mjs`](./adapter.test.mjs)) hold the rest: a
tampered, expired, foreign or non `embed` token is refused before Base44 is
called; a demo organization never gets a builder account; a member the
Workspace no longer authorizes is refused with a 403, and a Workspace that
cannot be asked (timeout, network, 429, 5xx, an answer it cannot trust) is a
503 the page explains as "try again", never "you have no access"; the builder
role follows the callback, not the token's claim, and a demoted admin whose
old role the builder kept is refused, not signed in; every Base44 failure, including a link on a
foreign origin or a redirect, fails closed; a Base44 `429` becomes a `429`
the page explains; a link works once; audit events carry no token, link, key
or email; the adapter refuses to start with a connector for another origin.
[`config.test.mjs`](./config.test.mjs) holds the startup rules: every key
required, no key reused, https origins only, and `.env.example` listing every
variable with placeholders.

## Not proven yet

- **Real builders.** Base44's API host, role names and fields are taken from
  its docs (read 2026-12-19), not from a live call. Every assumption is listed
  at the top of [`connectors/base44.mjs`](./connectors/base44.mjs).
- **Demotion and removal inside the builder.** The adapter decides at every
  launch. Whether Base44's provisioning changes an existing user's role is
  not documented: if its answer names the role held and that is not the role
  sent, the launch is refused; if it names none, a demoted admin may still be
  an admin inside the app. And a session already open in the builder app is
  the builder's to end: losing Workspace access does not sign anyone out of
  it. Until a live test settles both, remove or demote people in the builder
  app as well when their Workspace access changes.
- **Real Safari, and phones.** Only Chromium and Playwright WebKit ran here.
- **Real certification.** The mirror follows the harness's code; the real
  harness has not run against a deployed adapter.
- **Real identity.** New apps get a synthetic identity until they reach
  Partner trust, after review and a signed data agreement.
- **Zite.** Needs Zite to confirm which protocols its app SSO accepts.

## Open questions

Record answers here as they arrive.

| Question | Who answers | Answer |
| --- | --- | --- |
| Can an app reach Partner trust quickly enough for a pilot? | Workspace team | |
| Is the access record the right answer for certifying an adapter, or should the platform certify an embed only app without records? | Workspace team | |
| Should an adapter's export say `complete: false` because the builder app's own records live elsewhere? | Workspace team | |
| Base44: live API host, role names, plan for workspace API keys, how the rate limit is answered, cookie type | Live test with an XRAY Base44 account | |
| Base44: does provisioning an existing user change their role, does its answer name the role held, and how long does an app session live? | Live test with an XRAY Base44 account | |
| Zite: app SSO protocols, custom provider support, terms for agency hosting | Zite sales | |
| Lovable: can a published app set `frame-ancestors`, and does it keep the handshake files intact on edits? | Live test (XRAY has a Lovable account) | |
| Replit: default framing behaviour of deployments | Live test | |

## Next real test: Lovable (XRAY has an account)

1. In Lovable, build a one screen app with a list the member can add to.
2. Paste the prompt from [`DIRECT-PATH.md`](./DIRECT-PATH.md#5-a-prompt-for-the-builders-ai)
   and upload the three files.
3. Register it in the Workspace Developer Portal (staging) and generate keys.
4. Open it from Workspace in Safari and Chrome, on desktop and phone.
5. Have someone non technical change a label in Lovable, republish, and
   confirm sign in still works and the three files are unchanged.
6. Record the hours it took. That number prices the setup fee.

## Files

| File | What it is |
| --- | --- |
| [`adapter.mjs`](./adapter.mjs) | The adapter: the whole contract, `/embed` and its CSP, `/adapter/launch` |
| [`store.mjs`](./store.mjs) | App access records, owner scoped. Persist this in a real deployment |
| [`config.mjs`](./config.mjs), [`.env.example`](./.env.example) | `ADAPTER_*` settings, validated with Zod, fail closed |
| [`server.mjs`](./server.mjs) | The entry point (`npm run start:adapter`) |
| [`public/adapter-client.mjs`](./public/adapter-client.mjs) | The page: handshake, one launch, the nested frame |
| [`connectors/connector.mjs`](./connectors/connector.mjs), [`connectors/README.md`](./connectors/README.md) | The connector contract, how to add a builder, the Zite design note |
| [`connectors/base44.mjs`](./connectors/base44.mjs) | Base44's documented embed sign in, failing closed |
| [`stand-ins/fake-base44.mjs`](./stand-ins/fake-base44.mjs) | Test only. A fake Base44 with switchable cookie and frame rules, and the cookie probe |
| [`DIRECT-PATH.md`](./DIRECT-PATH.md) | The direct path for Lovable and Replit |
| [`adapter.test.mjs`](./adapter.test.mjs), [`certification.test.mjs`](./certification.test.mjs), [`config.test.mjs`](./config.test.mjs) | Unit, certification mirror, config |
| [`browser.test.mjs`](./browser.test.mjs), [`browser.webkit.test.mjs`](./browser.webkit.test.mjs) | Three real sites in Chromium, and in Playwright WebKit |

The handshake, token verifier, authorize callback and privacy helpers are
reused unchanged from [`embedded-team-app`](../embedded-team-app). Read that
README for why each rule exists.
