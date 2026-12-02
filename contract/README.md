# Contract vectors

These files are the XRAY Workspace side of the app contract, written down as
data so the apps in this repository can be tested against it without the
workspace's source.

| File                   | What it holds                                                                                                                                  |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspace-v1.json`    | Identity tokens minted by the workspace's real minter, with the verdict each should get; the embed message names; the theme vocabulary, patterns and real theme messages for both modes; the workspace's verdicts on deep links and markdown; the page-block tokens and limits, and the workspace's verdict (with its reason) on whole page documents |
| `manifest.schema.json` | The schema the workspace validates `GET /api/v1/manifest` against at registration, as JSON Schema (draft 2020-12)                             |
| `page-document.schema.json` | The page document the workspace accepts from `GET /api/v1/pages/{id}`, with the action result (`$defs.actionResult`), as JSON Schema (draft 2020-12). Rules JSON Schema cannot express are listed in its `$comment`; `workspace-v1.json` `sdui.blocks.pages` shows them applied |

**Do not edit them by hand.** They are generated from the workspace's code by
its `scripts/export-app-template-contract.ts`, and regenerated when that code
changes. A change here is a contract change: the tests in `examples/` say
whether the apps still agree with it.

The token key in `workspace-v1.json` (`identityToken.vectorKey`) is a fixed,
test-only value. It signs these vectors and nothing else.

## Using the manifest schema

Any JSON Schema 2020-12 validator works. With [Ajv](https://ajv.js.org/):

```js
import Ajv2020 from "ajv/dist/2020.js";
import schema from "./contract/manifest.schema.json" with { type: "json" };

const validate = new Ajv2020({ strict: false }).compile(schema);
if (!validate(myManifest)) console.error(validate.errors);
```

Two rules are enforced at registration that JSON Schema cannot express:
`service` must equal the slug you register, and
`certification.recordPathTemplate`, when present, must contain `{id}`.

## Checking a page document

The same, with `page-document.schema.json`. A page that passes the schema can
still be refused for a rule JSON Schema cannot express (its `$comment` lists
them: no markup in plain-text fields, safe markdown and deep links, no form
field asking for a credential, media only from your origin). For those, run
your pages through `examples/sdui-todo/blocks.ts`, which `npm run test:sdui`
holds to the workspace's verdicts.
