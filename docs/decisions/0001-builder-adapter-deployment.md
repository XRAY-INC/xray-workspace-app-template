# 0001. Where the Builder Adapter runs

**Status: accepted, option C** (2026-12-19). Its four follow ups are decided
and done (Decision). No client deployment or registration exists yet.

**Date:** 2026-12-19

## Context

The Builder Adapter ([`examples/builder-adapter`](../../examples/builder-adapter))
signs a Workspace member into a hosted builder app (Base44 first) and frames
it. It is reference code in this public template today. Someone has to run it
for each client app that takes the adapter path, and that is the decision.

What the platform already fixes, read from the Workspace registry code (marked
**[R]**; a human should confirm each before relying on it):

| Fact | Consequence |
| --- | --- |
| A registration is keyed by a unique slug, and the identity token's audience is exactly that slug [R] | One deployment verifies tokens for the slugs it holds keys for. Serving many registrations from one process means one key set per slug |
| The manifest at a registration's base URL must name that slug [R] | One base URL per registration. A shared service needs a host or path per client app |
| An organization may hold 5 registrations; a developer organization 3 [R] | Registering every client app under XRAY's own organization stops at 5. Registering under each client's organization does not |
| Certification runs per registration, nightly, with synthetic identities; a cross tenant failure suspends the app automatically [R] | Every deployment is certified on its own and can be suspended on its own |
| `PARTNER` trust needs a signed data agreement, per registration [R] | Each client app is its own review and its own agreement |
| The authorize callback refuses `EXPERIMENTAL` apps [R] | No member can sign in through any adapter until its registration is promoted |
| Workspace sends an `app.uninstalled` offboard per organization, and nothing when one member leaves [R] | The adapter learns a member left only at their next launch (`access_revoked`) |
| The Workspace frame sandbox for non first party apps allows pop ups but not escaping the sandbox, and no top navigation [R] | "Open in a new window" works (tested), but the window inherits the sandbox. A first party app gets `allow-popups-to-escape-sandbox` |
| Services deploy on Railway, keys are `xrk_`, `xre_`, `xrs_` and rotate through a `_NEXT` variable [R] | Each deployment carries three Workspace keys plus the builder credential |

## Options

**A. Template only.** The template stays the reference. Each client app is a
copy of `examples/builder-adapter`, deployed by whoever builds that client's
app (XRAY or the client).

**B. Standalone XRAY service only.** XRAY runs one adapter service that holds
every client app's registration, keys and builder credentials. The template
drops the example or points at the service.

**C. Both (recommended).** The template keeps the reference and its tests
(public, the contract's teaching copy). XRAY runs a private service repository
built from it, deployed **once per client app** (clone per tenant, keyed by the
client's `companyId`), with the parts XRAY needs and the public template does
not: a database for the ledger and records, alerting, and a runbook.

**D. Inside Workspace, first party.** The platform team builds the launch into
Workspace itself. Considered because it removes the registration cap, the per
app review and the sandbox limit (first party frames may escape the sandbox).
Not recommended now: it puts builder specific code and builder credentials
into the core product, and changes there are the platform team's to make.

### Challenging C

- **Two copies drift.** The service can fall behind the template's security
  fixes. Answer: the service consumes the template's modules unchanged and a
  test fails when they differ (the same byte for byte check the direct path
  kit uses), so drift is a failing build, not a silent gap.
- **A deployment per client is N things to run.** Twenty clients is twenty
  services to upgrade, certify and watch. Answer: they are one image with
  different variables; an upgrade is one release rolled out N times. If N
  grows past what that handles, revisit B, which the registration model makes
  possible (a host per slug) but not simple.
- **Is the public copy worth keeping?** If no one outside XRAY ever runs it,
  A's audience is empty. Answer: the template is also how partners learn the
  contract, and the adapter is the reference for "an app you do not host".
  Keeping it costs the tests already written.

## The six questions

| Question | A. Template only | B. One XRAY service | C. Both (recommended) |
| --- | --- | --- | --- |
| **Registration model** | One per client app, by whoever deploys | One per client app, all under XRAY: hits the cap of 5, so under each client's organization, which needs each client's admin to register | One per client app, registered in the **client's** organization (no cap problem; the client owns the install) |
| **Code sharing** | Copy and paste; no upgrades | One codebase | Private repo consumes the template's modules unchanged: vendored with a byte for byte test first; a pinned git dependency on a template tag later |
| **Secrets** | Wherever the deployer keeps them | Every client's Workspace keys and builder credential in one place: one breach is every client | Per deployment, in that service's Railway variables. A builder personal access token acts as a person: use a dedicated account per client, or a workspace API key where the plan allows |
| **Data** | In memory unless the deployer adds a store | One database, every client's member emails in it | One small database per deployment: access records and the ledger. The ledger outlives an offboarded organization's records by design (it lists accounts still to remove) |
| **Operations** | None by XRAY | One service: certification, health checks, reconciliation, on call | Per deployment: nightly certification (auto suspend), `adapter:health` after every builder republish and on a schedule, reconciliation every hour, an alert on any `BUILDER_MISCONFIGURED` or `role_change_pending` |
| **Cost and ownership** | The deployer's | XRAY's, shared | XRAY runs and supports it, billed per client app. The client owns the builder app and its plan (Base44 Builder plan for a token, Enterprise for a workspace key) |

## Tenancy

Clone per tenant: one builder app, one adapter deployment, one registration,
per client, keyed by `companyId`, behind two locks (decided 2026-12-19):

1. **The registration lives in the client's own organization.** Only that
   organization can install it, it counts against the client's own limit of
   5, and the client owns the install. XRAY's organization registers none.
2. **`ADAPTER_COMPANY_ID`.** A deployment refuses a launch from any other
   organization (`403 ORG_NOT_ALLOWED`) before the Workspace or the builder
   is asked. It does not apply to the records routes, which certification
   reads with synthetic organizations; those never reach the builder.

Either lock alone keeps another organization out of the client's builder
app. The adapter also exports and restores its whole state
(`handler.exportState()`, `initialState`), refusing state saved by another
app, so a deployment can keep it in a database.

## Proposals for the platform team (write up only)

None of these is needed to ship C. Each closes a gap the adapter works around.

1. **Asymmetric identity tokens.** Sign with RS256 or EdDSA and publish a
   JWKS. Today the embed key is shared (HS256): anything that can verify a
   token for a slug can also mint one. With a public key, a leaked adapter
   cannot forge members.
2. **A member deprovision event.** A signed notice when one member leaves an
   organization or loses the app, like `app.uninstalled` but per member. The
   adapter would flag and remove builder accounts at once instead of at the
   next launch attempt.
3. **A fresh token per request.** Let the page ask the Workspace frame for a
   token per API call (or hand one with every navigation), instead of a 300
   second token renewed on a timer. Fewer renewal bugs in builder made code,
   and a revoked member stops at the next call.

## Decision

**C. Both.** This repository keeps the public reference and its tests. XRAY
runs a private copy built from it, deployed once per client app, with its own
small database for the access records and the ledger. The private copy
consumes the reference's modules unchanged, and a test fails when they differ.

The follow ups, all approved 2026-12-19:

1. Each client app is registered in the client's organization (Tenancy).
2. `ADAPTER_COMPANY_ID` is in the adapter, with tests (Tenancy).
3. The three proposals above went to the platform team as write ups.
4. XRAY's private copy exists. It takes this repository's files byte for
   byte, pinned to a commit, and its CI fails on any difference; it adds
   Postgres for the state, one writer per app, and an operator runbook.

The first deployment for a client waits for its own go ahead.
