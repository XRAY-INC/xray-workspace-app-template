# Building an XRAY Workspace app with a coding agent

You are helping someone put an app inside [XRAY Workspace](https://workspace.xray.tech/developers).
This repository has four working examples and the contract they follow. Start
from an example, keep its tests, and replace the storage and the screens.

## Ask first

1. **What does the app do, and whose data does it hold?**
2. **Is there an app already?** If so, what is it built with, and where does its data live?
3. **Does it need its own page design?** If not, use server-driven UI.
4. **What is its slug?** It has to match the `service` name in the manifest and the
   slug used in the Developer Portal.

## Pick the example

| Situation                                             | Start from                                                                        | Run it                   |
| ----------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------ |
| A new app, or no strong view on design                | [`examples/sdui-todo`](./examples/sdui-todo) (the default)                        | `npm run start:sdui`     |
| It needs its own interface                            | [`examples/embedded-team-app`](./examples/embedded-team-app)                      | `npm run start:embedded` |
| The data lives in Airtable or Zapier Tables           | [`examples/records-front-end`](./examples/records-front-end)                      | `npm run start:records`  |
| Made in an AI builder that gives you the code         | [`DIRECT-PATH.md`](./examples/builder-adapter/DIRECT-PATH.md)                     |                          |
| Made in an AI builder that doesn't (Base44)           | [`examples/builder-adapter`](./examples/builder-adapter)                          | `npm run start:adapter`  |

Only `start:sdui` runs without settings. The others need an `.env` copied from
the `.env.example` beside them.

## Read before you write code

1. [`docs/contract.md`](./docs/contract.md): endpoints, manifest, identity, certification.
2. The README of the example you picked.
3. [`contract/manifest.schema.json`](./contract/manifest.schema.json), and for
   server-driven UI [`contract/page-document.schema.json`](./contract/page-document.schema.json).
   One wrong field refuses the whole page, so validate against the schema.

## Rules that keep people's data apart

Each one is held by a test here. Keep the test when you change the code.

- **Check two things on every private path.** `X-Workspace-Api-Key` shows the
  caller is the workspace. `X-Workspace-Token` shows who the request is for. One
  never stands in for the other.
- **Take the person from the verified token only.** Never from `?email=`, a
  request body, or a form field.
- **Copy the token check, don't rewrite it:**
  [`identity-token.mjs`](./examples/embedded-team-app/identity-token.mjs). Don't
  add clock grace.
- **Scope every read and write to that person or their organization.** Someone
  else's record is a 404, not a 403.
- **Ask the workspace what is true now** before a write, or before showing other
  people's rows: [`authorize.mjs`](./examples/embedded-team-app/authorize.mjs).
  Any error means no.
- **Never redirect** under `/api/v1/`. The workspace treats a 3xx as a failure.
- **Serve organization export and offboarding**, and really delete the data.
- **No special path for certification.** It has to see what members see.

## Secrets

Keys belong in the host's environment settings or a local `.env`, which git
ignores. Don't put one in code, a commit, a log, a test or a chat. Ask the
person to paste keys into `.env` themselves. Tests here make their own
throwaway keys.

## Check your work

```bash
npm install
npm test            # unit, security and contract tests; no network
npm run typecheck
npm run check       # everything, including browser tests (see CONTRIBUTING.md)
```

Before you say the app is ready:

- [ ] `npm test` passes, with the isolation and token tests still in place.
- [ ] `/api/v1/health`, `/ready`, `/version` and `/manifest` answer 200 with no redirect.
- [ ] The manifest passes its schema, and `service` is the app's slug.
- [ ] Two people in two organizations can't see each other's records.
- [ ] Search returns only the signed-in person's own results.
- [ ] Export returns one organization's data, and offboarding deletes it.

## Leave these to the person

Registering the app, creating its keys, running certification and submitting it
for review all happen in the Developer Portal (`/developer` in XRAY Workspace),
signed in as an organization admin. Tell the person when the app is ready for
each step. Certification needs the app deployed over HTTPS with at least one real
record for each test person, because an empty list can't prove isolation.

## Changing this repository itself

See [`CONTRIBUTING.md`](./CONTRIBUTING.md). Don't edit `contract/` by hand; it is
generated from XRAY Workspace.
