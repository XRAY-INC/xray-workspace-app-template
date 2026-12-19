# Connectors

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
      { ok: true,  launchUrl }             on appOrigin, single use, fresh per open
    | { ok: false, reason, kind? }         every failure; kind "rate_limited" for a 429
  >
}
```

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

[`base44.mjs`](./base44.mjs). Two documented calls: provision the member
(idempotent), then mint a one time `embed_url` (60 seconds, single use).

- **Roles.** A Workspace owner or admin gets `ADAPTER_BASE44_ADMIN_ROLE`
  (default `admin`); everyone else gets `ADAPTER_BASE44_MEMBER_ROLE` (default
  `user`). The role comes from the authorize callback, never from the token's
  advisory `orole` claim. Confirm the role names in the client's Base44 app.
- **Demotion.** Provisioning is documented as idempotent, not as updating an
  existing user's role. If the provision answer names a role other than the
  one sent, the launch is refused (`provision_role_not_applied`), so a demoted
  admin is never signed in as an admin on the adapter's word. If the answer
  names no role, the adapter cannot tell. A session already open in the app
  is Base44's to end; losing Workspace access does not sign anyone out of it.
- **Rate limit.** Base44 documents 60 embedded sign ins per minute per app. A
  `429` becomes a `429 RATE_LIMITED` with `Retry-After: 60`, and the page says
  "Too many sign ins to this app just now. Try again in a minute."
- **MFA.** Base44's docs say an app that requires MFA cannot use embedded sign
  in. Such an app fails closed here. Turn MFA off for the app (the Workspace
  sign in is the front door), or use Base44's app SSO, which is the Zite shape
  below.
- **Not confirmed live.** The API host, role names, any field beyond `email`,
  `role`, `target` and `embed_url`, how the limit is answered, the plan the
  API keys need, whether the session cookie is `Partitioned`, whether
  provisioning updates an existing user's role, and how long a session lives.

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
