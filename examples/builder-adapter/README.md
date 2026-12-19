# builder-adapter

A reference for putting an app made in an AI builder (Lovable, Replit,
Base44, Zite) inside XRAY Workspace, behind the Workspace sign in, while the
client keeps editing it in the builder.

```bash
npm run test:adapter             # the adapter's rules (~0.3s)
npm run test:adapter:browser     # three real sites in full Chromium (~20s)
```

**Naming.** This middleware is the *Builder Adapter*. It is not Bridge, XRAY's task product.

**Status: proof of concept.** Everything here was tested against stand ins
(a fake Workspace and a fake Base44), not against the real services. What
that proves and what it does not is spelled out below.

---

## Two paths, decided by one question: does the builder give you code?

| Builder | Path | How the member gets signed in | Evidence so far |
| --- | --- | --- | --- |
| **Lovable** | Direct | The app itself speaks the Workspace embed handshake, exactly like [`embedded-team-app`](../embedded-team-app) | Docs read. Real test next (see checklist) |
| **Replit** | Direct | Same as Lovable | Docs read |
| **Base44** | Adapter | The adapter verifies the Workspace member, then asks Base44 for a one time sign in link | Proven against a stand in, below |
| **Zite** | Adapter, not built | Zite has no sign in link API. It needs Zite app SSO (Enterprise plan), with something acting as the identity provider | Not built. Open question |

**Direct path (code builders).** Ask the builder's AI to add three files from
`embedded-team-app` to the generated app: `public/protocol.mjs` in the
browser, `identity-token.mjs` and `authorize.mjs` on its server. The app then
registers in the Developer Portal like any other Workspace app. The client can
keep editing screens and logic in the builder; the three files are the part
they must not change.

**Adapter path (no-code builders).** The adapter is a small registered
Workspace app that sits between the Workspace and the builder's hosted app:

```text
Workspace frame ──token──▶ adapter /embed ──Bearer──▶ adapter backend
                                                        │ verify token, ask Workspace "still allowed?"
                                                        │ Base44: provision member, mint one time link
                                                        ▼
                           adapter /embed ◀──launch URL─┘
                                │
                                └─ nested frame ─▶ builder app (its own session from here on)
```

The builder app never sees a Workspace token, the browser never sees the
builder's API key, and the email sent to the builder comes from the verified
token, never from the page.

---

## What the tests found

The browser test runs three separate sites (`workspace.test`, `adapter.test`,
`builder.test`) over HTTPS in full Chromium, with third party cookies allowed
and then blocked.

| Scenario | Result |
| --- | --- |
| Cookies allowed, builder uses an ordinary session cookie | Signed in, and stays signed in on later requests |
| **Third party cookies blocked**, ordinary session cookie | **Signed out.** The builder never gets its session cookie back |
| Third party cookies blocked, builder uses a `Partitioned` cookie | Signed in, and stays signed in |
| Builder app allows only the adapter to frame it | **Blocked.** It must allow the Workspace origin too |
| A site other than the Workspace frames the adapter | Blocked. No sign in link is ever minted |

What this means for the strategy:

1. **Cookies are the real risk for hosted builder apps.** Safari blocks third
   party cookies by default and Chrome lets people do the same. A builder whose
   app keeps its session in an ordinary cookie will look signed out inside
   Workspace for those people. Whether Base44 and Zite use partitioned cookies
   is unknown until tested, **in Safari first**. Chromium was the only browser
   available here.
2. **The direct path does not have this problem.** A code builder app that
   follows `embedded-team-app` keeps its token in memory and sends it as a
   header. No cookie, nothing to block. Prefer the direct path whenever the
   builder gives you code.
3. **Frame permissions need both origins.** In Base44's embed settings ("Only
   these sites"), list the Workspace origin and the adapter origin.
4. **The one time sign in link is a credential in a URL.** Base44 designs it
   that way (60 seconds, single use). The adapter never logs it, sends no
   referrer, and asks for a new one on every open.

The unit tests (`adapter.test.mjs`) hold the rest: a tampered, expired, read
only or foreign token is refused before Base44 is called; a member the
Workspace no longer authorizes is refused; every Base44 failure, including a
link on a foreign origin, fails closed; a link works once; the adapter refuses
to start if its connector points at a different origin than it frames.

## Not proven yet

- **Real builders.** Base44's API host, role names and fields are taken from
  its docs (read 2026-12-19), not from a live call. See
  [`connectors/base44.mjs`](./connectors/base44.mjs).
- **Safari, and phones.** Only Chromium ran here.
- **Workspace certification.** The harness probes owner scoped resources,
  search and export. An adapter has no records of its own, so it declares none.
  Whether the harness accepts an embed only app needs an answer from the
  Workspace team.
- **Real identity.** New apps get a synthetic identity until they reach
  Partner trust, after review and a signed data agreement.
- **Zite.** Needs Zite to confirm which protocols its app SSO accepts.

## Next real test: Lovable (XRAY has an account)

1. In Lovable, build a one screen app with a list the member can add to.
2. Ask Lovable's AI to add the three handshake files and verify the token on
   every server call.
3. Register it in the Workspace Developer Portal (staging) and generate keys.
4. Open it from Workspace in Safari and Chrome, on desktop and phone.
5. Have someone non technical change a label in Lovable, republish, and
   confirm sign in still works.
6. Record the hours it took. That number prices the setup fee.

## Files

| File | What it is |
| --- | --- |
| [`adapter.mjs`](./adapter.mjs) | The adapter: manifest, `/embed` page and CSP, `/adapter/launch` |
| [`public/adapter-client.mjs`](./public/adapter-client.mjs) | The page: handshake, one launch, the nested frame |
| [`connectors/base44.mjs`](./connectors/base44.mjs) | Base44's documented embed sign in, failing closed |
| [`stand-ins/fake-base44.mjs`](./stand-ins/fake-base44.mjs) | Test only. A fake Base44 with switchable cookie and frame rules |
| [`adapter.test.mjs`](./adapter.test.mjs), [`browser.test.mjs`](./browser.test.mjs) | The tests above |

The handshake, token verifier and authorize callback are reused unchanged
from [`embedded-team-app`](../embedded-team-app). Read that README for why
each rule exists.
