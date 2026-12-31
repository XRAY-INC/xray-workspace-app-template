# Connectors

Which way a builder app comes into XRAY Workspace is decided by the builder,
not by the client. Start with the table; this folder is only the first row.

## Which path, by builder

Facts are marked **[C]** confirmed in the builder's docs, **[S]** from a
credible secondary source, **[I]** inferred and untested.

| Builder | Path | Why |
| --- | --- | --- |
| **Base44** | **This adapter** (`base44.mjs`) | Hosted; documents a server side sign in link for apps framed on another site [C] |
| Lovable, Replit, Bolt, v0, FlutterFlow, WeWeb | **Direct path** ([`../DIRECT-PATH.md`](../DIRECT-PATH.md)) | The builder gives you the code, so the app speaks the handshake itself. Lovable and Replit [C]; the other four [I]. Do not use Replit Auth (or any builder's own sign in) inside Workspace |
| Google Apps Script | **Test first** | Direct path if a script page reaches the Workspace frame as `window.parent`; otherwise an adapter launch token. Never a Google sign in inside the frame (see below) |
| Airtable Interfaces, Zapier Interfaces, Notion | **Content only** | They cannot take a Workspace identity. Embed a page as content; for the same data with real identity, build a code front end like [`../../records-front-end`](../../records-front-end) |
| Softr, Zite | **SSO, Enterprise plan** | Not a link API: the builder would trust an identity provider (design note at the end). Softr's SSO has a reported Safari redirect problem in frames [S] |
| AppSheet, Power Apps | **Not feasible** | Sign in is the vendor's own identity provider, which cannot be framed and cannot be handed a Workspace identity [I] |
| Claude and ChatGPT artifacts | **Content only** | No server side identity at all |

## Two rules for every connector

**Sign in pages are never framed.** Google, Microsoft, Apple and GitHub sign
in pages refuse to be framed, and a frame that tries shows a blank box or,
worse, trains members to type passwords into something inside another site.
So a connector signs the member in **before** the frame loads (a server side
link, like Base44's), or in a **top level** window. The adapter refuses, at
start up, a builder origin that is an identity provider's
(`ADAPTER_BUILDER_APP_ORIGIN` on `accounts.google.com`,
`login.microsoftonline.com` and the rest of `IDENTITY_PROVIDER_HOSTS` in
[`connector.mjs`](./connector.mjs)), and `health-check.mjs` fails an app whose
signed out page redirects to one.

**The session never depends on an ordinary third party cookie.** Inside
Workspace the builder app is two frames deep, and its cookie is a third party
cookie that Safari, iPhone web views and Chrome with blocking all drop:

| Session kept in | Use it? |
| --- | --- |
| Memory, sent as a header (the direct path) | **Yes.** The only approach that works everywhere |
| A `Partitioned` cookie (CHIPS) | A bonus where the builder sets one. Survives blocking in current Chrome, Safari 26.2+ and Firefox 141+ [S] |
| An ordinary third party cookie | **Never relied on.** The adapter page offers **"Open in a new window"**: a fresh launch link in a top level window, where the builder's cookie is first party (`../browser.test.mjs` proves it with cookies blocked) |

The kit's README has the full table by browser
([`../direct-path-kit/README.md`](../direct-path-kit/README.md)), and
[`../DEVICE-TEST-PLAN.md`](../DEVICE-TEST-PLAN.md) the devices to test on.

## The connector contract

A connector turns one verified, currently authorized Workspace member into a
sign in to one builder app. The adapter does everything else: the handshake,
the token, the authorize callback, the records, the contract. One connector
per builder, reused for every client on that builder.

The contract lives in [`connector.mjs`](./connector.mjs) and is enforced
there, at startup and on every answer:

```text
{
  name:      "base44"                      lowercase, 2-32 letters or digits
  appOrigin: "https://app.example.com"     must equal ADAPTER_BUILDER_APP_ORIGIN
  launch(access) -> Promise<
      { ok: true,  launchUrl,              on appOrigin, single use, fresh per open
                   expiresInSeconds?,      as the builder answered it (1 to 600)
                   provision? }            { status, heldRole, wantedRole } for the ledger
    | { ok: false, reason, kind?,          every failure
                   provision? }
  >
  deprovision?(entry) -> Promise<{ ok }>   only if the builder has a removal API
}
```

`kind` tells the member what happened, and the adapter answers accordingly:

| kind | Answer | The page says |
| --- | --- | --- |
| `rate_limited` | `429 RATE_LIMITED`, `Retry-After` | try again in a minute |
| `pending_access` | `403 ACCESS_PENDING_IN_APP` | your access to the app is waiting for approval there |
| `role_change` | `409 ROLE_CHANGE_PENDING` | your role changed; an admin is updating the app |
| `operator` | `502 BUILDER_MISCONFIGURED` | the app is set up wrong; tell its admin |
| none | `502 BUILDER_UNAVAILABLE` | try again |

`access` is the reconciled Workspace authorization from
[`authorize.mjs`](../../embedded-team-app/authorize.mjs): `email`,
`companyId`, `orgRole`, `isAdmin` and when it ends. The adapter calls
`launch` only after the token verified and the workspace said, just now, that
this member may use the app.

## A connector must never

| Never | Why |
| --- | --- |
| Log, store or return the sign in link anywhere but `launchUrl` | It is a credential in a URL. Whoever has it is signed in as the member for its lifetime. |
| Take identity from the browser (an email, a role, an org in the request) | The page is the attacker's to edit. Identity comes from `access`, which came from the signed token and the workspace. |
| Follow, or hand back, a link on another origin | The adapter frames one origin. A link elsewhere is a phishing page with a member's session in front of it. The adapter rejects it too (`checkLaunchAnswer`), but the connector checks first. |
| Succeed on a failure | Timeouts, network errors, non-2xx, redirects and bodies of the wrong shape are all `{ ok: false }`. |
| Retry an operator error | `privileged_user`, a bad role, an undeployed app: retrying spends the rate limit and changes nothing. Return `kind: "operator"` once. |
| Put data in `reason` | `reason` goes to the audit log. A plain code (`provision_status_500`), never an email or a URL. The adapter replaces anything that is not a plain code. |
| Send the builder's API key anywhere but the builder's API | It lives in this process and nowhere else. |

## Adding a builder

1. Read the builder's docs for a **server side** way to sign someone in: a
   sign in link minted with an API key (Base44's `embed-url`), or a token
   exchange. If it only offers SSO (the builder redirects to an identity
   provider), see the Zite note below: that is a different shape.
2. Copy [`base44.mjs`](./base44.mjs). Keep its `post()` (timeout, no redirects,
   size cap, JSON or refuse) and its origin check; replace the two calls.
3. List every assumption you could not confirm at the top of the file, under
   "NOT YET CONFIRMED", the way `base44.mjs` does.
4. Add the builder to `SUPPORTED_BUILDERS` and its variables to
   [`../config.mjs`](../config.mjs) and [`../.env.example`](../.env.example)
   (validated, prefixed `ADAPTER_<BUILDER>_`, no default host).
5. Wire it in `connectorFromConfig`.
6. Write a stand-in next to [`../stand-ins/fake-base44.mjs`](../stand-ins/fake-base44.mjs)
   and give it the same failure tests as Base44 in
   [`../adapter.test.mjs`](../adapter.test.mjs): every failure is a 502, a
   foreign link is a 502, a 429 is a 429, the email sent is the verified one.
7. Run the browser test against the stand-in with its real cookie type, once
   you know it, and record the answer in the adapter README.

## Base44

[`base44.mjs`](./base44.mjs), from Base44's docs (read 2026-12-19). Two calls,
**provision before every mint**:

1. `POST /api/apps/{app_id}/users/provisions` `{ email, role }` answers
   `{ status: "created" | "exists", email, role }`. For someone who already
   exists, `role` is the role they **already had**: provisioning never changes
   a role [C].
2. `POST /api/apps/{app_id}/embed-url` `{ email, target: "live_site" }`
   answers `{ token, expires_in, embed_url }`, single use [C].

Both paths are pinned (`PATHS`) and a contract test fails if the old
`/embed-tokens` comes back anywhere in the code (the rename is from Base44's
changelog [S]).

- **Credentials.** `ADAPTER_BASE44_CREDENTIAL` picks one, and both send
  `X-Active-Workspace-Id` (`ADAPTER_BASE44_WORKSPACE_ID`) [C]:

  | Credential | Header | Plan |
  | --- | --- | --- |
  | `personal_access_token` | `Authorization: Bearer` | Builder and up [C]. Acts as the person who made it: use a dedicated account, not a staff member's |
  | `workspace_api_key` | `api_key` | Enterprise [C]. Not tied to a person; prefer it where the plan allows |

- **`expires_in`** is read from every answer and checked (1 to 600 seconds),
  never assumed to be 60.
- **Roles.** A Workspace owner or admin wants `ADAPTER_BASE44_ADMIN_ROLE`
  (default `admin`); everyone else `ADAPTER_BASE44_MEMBER_ROLE` (default
  `user`), decided from the authorize callback at **every** launch, never from
  the token's advisory `orole`. Because Base44 keeps an existing role:
  - same role held: sign in;
  - a **promotion** (member held, admin wanted): sign in with the **lower**
    role and flag the ledger (`role_change_pending`) for an operator;
  - a **demotion**, or a role the adapter does not know: refuse
    (`409 ROLE_CHANGE_PENDING`), no link minted, ledger flagged. Never sign
    anyone in with more than they have. The flag clears by itself at the
    next launch after the role is fixed in Base44.
- **`privileged_user`** (403 on mint): the email is the app's owner, an editor
  or a service account. An operator error, **never retried**: one mint, then
  `502 BUILDER_MISCONFIGURED`, and the ledger flags it.
- **`unknown_user`** (404 on mint): the member's access request is pending in
  the app. `403 ACCESS_PENDING_IN_APP`, and the page says so.
- **Rate limits.** The docs give 60 embedded sign ins a minute in the guide
  and 300 mints a minute in the API reference, and 120 provisions a minute
  shared with removal [C, inconsistent]. A `429` becomes `429 RATE_LIMITED`
  with `Retry-After: 60`.
- **Framing.** New Base44 apps refuse to be framed
  (`prevent_iframe_embedding` defaults to true) [C]. Set it false and allow
  both the Workspace and the adapter origins; `npm run adapter:health` checks
  it.
- **MFA.** An app that requires MFA cannot use embedded sign in [C]. It fails
  closed here. Turn MFA off for the app (the Workspace sign in is the front
  door), or use Base44's app SSO, which is the Zite shape below.
- **No removal.** No endpoint to remove an app user or change a role was
  found [C, absence]. The provisioning ledger (`../ledger.mjs`) records every
  provision, and reconciliation (`../reconcile.mjs`) lists who to remove or
  change by hand. If Base44 adds one, give the connector a `deprovision`.
- **Not confirmed live** (no Base44 account was used): the API host (no
  default on purpose), the role names in a given app, how a framed Base44
  session behaves with cookies blocked (its SDK keeps tokens in local
  storage), and how long a session lives once Workspace access ends. An open
  session is Base44's to end.

## Leaving: the provisioning ledger

Every builder account the adapter creates outlives the Workspace access that
created it, because builders keep their own users. So the adapter keeps a
ledger (`../ledger.mjs`): one entry per organization and email, with what was
provisioned and why it may need to go. Flags come from:

| Event | Flag |
| --- | --- |
| The authorize callback says no at a launch | `access_revoked` |
| A promotion or demotion the builder did not apply | `role_change_pending` |
| `org/offboard` for the organization | `org_offboarded`, every entry in it (the ack says how many) |
| A subject merge folds an email away | `merged_away` |
| An optional membership check says the person left | `not_a_member` |
| A mint refused as `privileged_user` | `privileged_user` |

Reconciliation runs every `ADAPTER_RECONCILE_MINUTES`. It calls
`deprovision` where the connector has one, and otherwise returns the list of
accounts to remove or change by hand. Its log events carry counts only; the
list (which names people) goes to whoever runs it. Workspace sends no event
when one member leaves an organization, only when the app is uninstalled, so
`access_revoked` is raised at that member's next launch attempt. See the ADR
for the platform proposals that would close this gap.

**The ledger is in memory in this example.** Persist it: an organization's
entries must outlive the organization's records, or nobody knows which
builder accounts to remove.

## One app per client

One builder app and one adapter deployment (registration, keys, ledger) per
client, keyed by the client's `companyId`, with two locks:

1. The registration lives in the **client's own** Workspace organization, so
   only that organization can install it.
2. `ADAPTER_COMPANY_ID` names that organization, and the adapter refuses a
   launch from any other one (`403 ORG_NOT_ALLOWED`) before the Workspace or
   the builder is asked.

Either lock alone keeps another organization's members out of the client's
builder app. The decision, and why one adapter does not serve many clients, is
in
[`../../../docs/decisions/0001-builder-adapter-deployment.md`](../../../docs/decisions/0001-builder-adapter-deployment.md).

## Zite: design note, no code

Zite has **no sign in link API**. What it offers is app SSO per app
(Settings, Login), on the **Enterprise** plan, with protocols and custom
providers **not documented**. So a Zite connector cannot be a `launch()` that
mints a link. It would have to be an **identity provider** that Zite trusts:

```text
Workspace frame ──token──▶ adapter /embed ──▶ nested frame: Zite app
                                                  │ not signed in: redirect to its SSO provider
                                                  ▼
                              adapter as identity provider (/adapter/idp/*)
                                  │ who is this? the member the adapter just verified
                                  ▼
                              assertion back to Zite ──▶ Zite session (its own cookie)
```

What that needs, all open:

| Question | Why it matters | Who answers |
| --- | --- | --- |
| Which protocols does Zite app SSO accept: OIDC, SAML, both? | Decides whether the adapter speaks OIDC (authorize, token, JWKS endpoints) or SAML (signed assertions). Either is real work and a new security surface. | Zite sales |
| Can it trust a **custom** provider, or only a list (Okta, Entra, Google)? | If only a list, the adapter cannot be the provider; XRAY would need an Okta or Entra tenant in front of Workspace, per client. | Zite sales |
| Does the SSO redirect work **inside a frame**? | Many providers refuse to be framed (`frame-ancestors 'none'`). The redirect would have to happen in a popup or a top level window, which breaks "it just opens in Workspace". | Live test |
| How does the provider know who the member is? | The adapter's provider endpoints are reached by the browser, not by the adapter's page. It would need a short lived, single use session between the verified launch and the SSO redirect (a cookie on the adapter's origin, which is itself a third party cookie inside Workspace, with the same blocking risk). | Design, then test in Safari |
| What are the terms for an agency hosting a client's app on its plan? | Enterprise per client app may price the pilot out. | Zite sales |
| Session cookie type? | Same risk as every hosted builder (adapter README, "What the tests found"). | Live test |

Until those are answered, the honest options for a Zite app are: open it in a
new tab from Workspace (no single sign in), or rebuild it on a code builder
and take the direct path ([`../DIRECT-PATH.md`](../DIRECT-PATH.md)).
