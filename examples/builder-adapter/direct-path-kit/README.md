# Direct path kit

Copy this whole folder into a code builder app (as `workspace-kit/`, say) to
put it inside XRAY Workspace. The steps are in
[`../DIRECT-PATH.md`](../DIRECT-PATH.md); this page is what is in the folder
and what each builder needs.

| File | Runs | Edit it? |
| --- | --- | --- |
| `protocol.mjs` | the browser: announces `ready`, takes the token only from the Workspace origin **and** the parent window | **Never.** Byte for byte `embedded-team-app/public/protocol.mjs` |
| `identity-token.mjs` | the server: verifies the token (HS256, issuer `workspace.xray.tech`, audience = your app id, at most 300 seconds, no clock grace) | **Never.** Byte for byte `embedded-team-app/identity-token.mjs` |
| `authorize.mjs` | the server: asks the Workspace what is true now; fails closed | **Never.** Byte for byte `embedded-team-app/authorize.mjs` |
| `workspace-gate.mjs` | the server: the one function every API route calls | No: pass your settings in |

A test in this repository (`direct-path.test.mjs`) fails if the three copies
drift from the reference, and runs the gate against every case in the table
at the top of `workspace-gate.mjs`. Dependencies: `node:crypto` and `zod`,
nothing else.

## The session rule, for every builder

The Workspace token lives in the page's memory and goes to the app's own
server as an `Authorization` header. Never in a URL, storage or a cookie.
That is the one approach that works everywhere the Workspace runs:

| Approach | Chrome | Chrome, cookies blocked | Safari 26.2+, iPhone | Firefox | iPhone app web view | Android web view |
| --- | --- | --- | --- | --- | --- | --- |
| Ordinary third party cookie | works | fails | fails | isolated per site | fails by default | only with a setting |
| Partitioned (CHIPS) cookie | works | works | works since 26.2 [S; a redirect bug is reported] | works since 141 [S] | untested | untested |
| **Token in memory, sent as a header** | **works** | **works** | **works** | **works** | **works** | **works** |

So: **do not use the builder's own sign in inside Workspace.** A builder's
auth keeps its session in a cookie, which is a third party cookie inside the
Workspace frame, and often redirects to a sign in page that cannot be framed.
The Workspace already signed the member in; the kit tells the app who they are.

## Per builder

Facts are marked **[C]** confirmed in the builder's docs, **[S]** from a
credible secondary source, **[I]** inferred and untested. Test [S] and [I]
before relying on them.

| Builder | Where the gate goes | The frame header (`frame-ancestors https://workspace.xray.tech`) | Its own auth |
| --- | --- | --- | --- |
| **Lovable** | Its backend functions (Supabase edge functions, Deno) [C]. Whether `node:crypto` and `zod` import there is **untested** [I] | **Unknown.** Whether a published Lovable app can set response headers is an open question | Do not use Supabase Auth inside Workspace |
| **Replit** | Its server (Node) [C] | Static deployments: `[[deployment.responseHeaders]]` in `.replit` [C]; autoscale and VM deployments: set it in the server [I] | **Do not use Replit Auth** inside Workspace: Replit accounts and a Replit branded login [C] |
| **Bolt, v0, FlutterFlow, WeWeb** | Wherever the exported code runs a server [I] | Wherever that host sets headers [I] | Do not use the builder's own auth |

Two traps:

- **A builder's "embed" feature is not this.** Lovable's and v0's embeds frame
  a build preview, not the published app [S]. The Workspace frames the
  published app.
- **Two way sync.** Lovable and Replit sync with GitHub both ways [C]. An AI
  edit in the builder can rewrite these files; the client checklist in
  `DIRECT-PATH.md` (section 6) catches it.

**Google Apps Script** is a candidate for this path too, if a script's page
can reach the Workspace frame as `window.parent` (untested; HtmlService wraps
user code in its own frames). It also needs
`XFrameOptionsMode.ALLOWALL` [C], which turns off Google's clickjacking
protection, so the script must check the Workspace token on every action.
Never a Google sign in inside the frame: Google's sign in page refuses to be
framed [S].
