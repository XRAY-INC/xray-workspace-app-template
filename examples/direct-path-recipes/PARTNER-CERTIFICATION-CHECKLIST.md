# Partner certification checklist

For an app that a **partner** builds, hosts and maintains, to reach real
members of XRAY Workspace at the `PARTNER` trust tier. The partner owns the
app, its hosting, its data and its fixes. XRAY reviews it before it reaches
anyone, and again whenever what it can reach changes.

Copy this file into the partner's own repository, fill it in, and send it
with the review request. Leave nothing blank: write "not applicable" and why.

## How the trust tiers differ

| | `EXPERIMENTAL` (every new app) | `PARTNER` |
| --- | --- | --- |
| Identity in the token | a synthetic member; no real organization | the real member and organization, narrowed to the grants the organization approved |
| Who can open it | the developer's own organization | organizations it is assigned to, after each organization's admin installs it |
| The authorize callback | refuses every request (403) | answers for the real member, from the Workspace's current roles |
| Frame sandbox | the base sandbox | the base sandbox: scripts, forms, same origin and popups, but a popup does **not** escape the sandbox, so a payment or OAuth window opened from the frame stays sandboxed |
| Needs | a registration and a passing certification | everything below |

There is no way to revoke a token already issued. A token lasts at most 300
seconds, so a removed member or a narrowed grant takes effect within five
minutes at the latest, and at once on the next authorize call.

## 1. What XRAY reviews

The partner fills in the evidence column. XRAY's reviewer checks each line
and may re-run any of it.

### The app

| Check | Evidence |
| --- | --- |
| The manifest is valid against the contract's schema, `service` equals the slug, and `requestedGrants` asks for no more than the app uses | |
| A passing certification run, less than 7 days old, with a non empty `resource_list` | |
| The identity token is verified on the server, with the kit's verifier unchanged; no secret is in the client bundle (a bundle check in the build) | |
| The page accepts a token only when `event.origin` is the Workspace origin **and** `event.source` is the parent window, with tests that fail when either check is removed | |
| The token is kept in memory only: never a URL, storage, a cookie or a log | |
| Every query is scoped by both organization and member; another tenant's record is a 404 | |
| Writes, another member's records and role reports call the authorize callback first, fail closed, and never cache an allow | |
| CSP `frame-ancestors` names the Workspace origin; no `X-Frame-Options`; no `unsafe-inline` scripts | |
| No login of the app's own (and no framed Google or Microsoft login) for members arriving from the Workspace | |
| A browser matrix from a staging app (see [`BROWSER-MATRIX-TEMPLATE.md`](./BROWSER-MATRIX-TEMPLATE.md)) | |
| A runbook with a health check wired to alerting and a named on call (see [`RUNBOOK-TEMPLATE.md`](./RUNBOOK-TEMPLATE.md)) | |
| Backups, and a restore that was actually tested, with its date | |

### By hand, as the reviewer

Certification runs automatically; these are re-run by a person against the
partner's staging app.

- [ ] **Two real organizations.** Two members, one in each, each sees only
      their own records, in the list, by id and in search. Repeat with the
      same email in both organizations.
- [ ] **A token with `alg: none`** is refused.
- [ ] **A token for another app** (wrong `aud`) is refused.
- [ ] **The expiry boundary.** A token one second past `exp` is refused,
      with no grace.
- [ ] **A tampered signature** is refused.
- [ ] **Uninstall.** After the organization's admin uninstalls the app, its
      members' next calls are refused.
- [ ] **A narrowed grant.** When the organization approves fewer grants, the
      app degrades (hides what it can no longer reach) rather than failing.
- [ ] **A long session.** Leave the app open past the token's lifetime: it
      renews through the frame, and no session of the app's own outlives the
      token.

### Re-review

A change to any of these sends the app back to review before it reaches
members again:

- the base URL (the app's origin);
- the requested grants;
- the embed path, or the switch from server driven UI to an embed;
- a new sub-processor that receives member data;
- the partner itself (a sale, a merger, a new legal entity).

## 2. What the data processing agreement needs

At the `PARTNER` tier the app receives real members' personal data from the
organizations that install it. The partner is a processor for those
organizations, and a signed data processing agreement (DPA) is a condition of
promotion. Use the partner's own DPA or XRAY's; either way, it must cover
each item below. Bracketed values are for the parties to agree.

| Item | The DPA says | Where in the partner's DPA |
| --- | --- | --- |
| Subject matter, duration, nature and purpose | what the app does with member data, for how long, and only to provide the app | |
| Categories of data and of people | e.g. names, work emails, organization ids, the app's own records; members of installing organizations | |
| Documented instructions | the partner processes member data only on the installing organization's instructions, including through the app's normal use | |
| Confidentiality | everyone at the partner with access is bound to confidentiality | |
| Security measures | the measures in section 1, plus encryption in transit and at rest, access control, and logging, described concretely | |
| Sub-processors | a list of them (hosting, database, email, error tracking), [notice period] before adding one, and the right to object | |
| Help with data subjects' rights | the partner helps answer access, correction and deletion requests within [days] | |
| Breach notification | the partner tells XRAY and the affected organizations without undue delay, within [hours] of becoming aware | |
| Deletion or return at the end | after an organization uninstalls the app, its data is returned or deleted within 30 days, and the partner confirms in writing | |
| Audits | the partner makes available what is needed to show compliance, and allows reviews on [notice] | |
| International transfers | where data leaves its region, the safeguard used (for example standard contractual clauses) | |
| Prohibited data | the app does not ask for or store special category data (health, biometric, and the like) unless the agreement says otherwise | |

Data that is regulated in its own right (health records, payment card data,
education records) needs more than this list. Say so in the review request.

## 3. What the partner maintains

The partner maintains its own app. In particular:

- **The kit stays unchanged.** When the template publishes a new kit, the
  partner updates the copies byte for byte and re-runs certification.
- **Certification stays fresh.** A run is valid for 7 days; schedule it.
- **The embed key rotates** without downtime: the server accepts the current
  key and the next one while a rotation is under way. (Whether the Workspace
  stages a new key before promoting it, or cuts over at once, is not
  confirmed: test it on staging before the first rotation.)
- **Incidents are the partner's to handle**, under its runbook. A breach
  follows the DPA's notification terms.
- **On uninstall**, the partner deletes or returns that organization's data
  within 30 days.

## 4. Submit

- [ ] Section 1 filled in, with evidence for every line
- [ ] A staging app XRAY can open, and two test organizations' worth of
      records
- [ ] The DPA, signed, or the partner's own DPA marked up against section 2
- [ ] A contact for the review: `[owner]`
- [ ] A contact for incidents: `[owner]`
