# Device and web view test plan

The automated browser tests (`npm run test:adapter:browser`, and
`test:adapter:browser:webkit` on a Mac) run desktop Chromium and WebKit
against stand ins. They prove the rules; they do not prove a real builder app
on a real phone. This page is the manual run that does. Nothing on it has
been run yet.

Run it once per builder app before a client goes live, and again after a
builder or OS release that touches cookies or frames.

## What to set up

- A registered app (promoted past `EXPERIMENTAL`, or the authorize callback
  refuses every launch) and a deployed adapter or direct path app.
- Two test members in one organization: one admin, one member. Neither may
  be the builder app's owner or an editor (Base44 answers `privileged_user`).
- The builder app's frame header allowing both the Workspace and the adapter:
  `npm run adapter:health` passes.
- A note of the builder's session cookie: name, `SameSite`, `Partitioned` or
  not (browser dev tools, Application, Cookies, on the builder origin).

## The surfaces

| # | Surface | Third party cookies | Expected for an ordinary cookie session | Expected for a token in memory (direct path) |
| --- | --- | --- | --- | --- |
| 1 | Chrome, desktop, default settings | allowed today | works | works |
| 2 | Chrome, desktop, "Block third party cookies" on | blocked | frame signed out; **"Open in a new window" works** | works |
| 3 | Safari 26.2 or later, Mac | blocked | frame signed out; new window works | works |
| 4 | Safari, iPhone (iOS 26) | blocked | frame signed out; new window works | works |
| 5 | Firefox, desktop, default (Total Cookie Protection) | partitioned per site | first launch may work; check the 10 minute reload | works |
| 6 | XRAY iPhone app (Expo, WKWebView) | blocked by default | frame signed out; check the new window opens at all | works |
| 7 | XRAY Android app (Expo, Android WebView) | blocked unless the app allows them | frame signed out unless allowed | works |
| 8 | XRAY desktop app (Electron) | depends on the session's settings | test it | works |

Rows 6 to 8 are the ones nobody has tried. In a web view, `window.open` may do
nothing, open the system browser (where the member is not signed in to
Workspace), or open an in-app window; each app decides. Record which.

## The scenarios, on every surface

| # | Scenario | Steps | Pass |
| --- | --- | --- | --- |
| A | Sign in | Open the app from Workspace as the member | The builder app shows the member's own data, signed in, with no sign in screen of its own |
| B | In app navigation | Click through three pages of the builder app, and save one change | Still signed in; the change saved as the member, not as anyone else |
| C | Reload after 10 minutes | Leave the app open 10 minutes (longer than the 300 second Workspace token and the builder's link), then reload the Workspace page | Signed in again without a prompt. The adapter mints a fresh link; the direct path re-announces `ready` |
| D | Frame destroyed and recreated | Switch to another Workspace app and back (the frame is removed and rebuilt) | Signed in again; no stale page, no error |
| E | Popup fallback | Where A showed the builder signed out, click "Open in a new window" | A top level window opens signed in as the same member. If blocked, the page says to allow pop ups |
| F | Admin role | Repeat A as the admin | The builder app shows admin features. Then demote the admin in Workspace and repeat: refused with "your role changed" until an operator fixes the role in the builder (Base44 keeps roles) |
| G | Revocation | Remove the member's access in Workspace, then try to open the app | Refused. Note whether an already open builder session in another tab keeps working (it is the builder's to end) |

## Record

One row per surface and scenario: pass, fail, or not applicable, with the
OS and browser version, the builder, and a screenshot of any failure. A
failure on rows 1 to 5 blocks the client going live. A failure on rows 6 to 8
goes to the app team with the record, and the member is told to use a
browser until it is fixed.

## Open questions this run answers

- Does the builder's session survive scenario C in Safari and on iPhone, or
  does every reload need "Open in a new window"?
- Do the Expo and Electron apps allow `window.open` from a sandboxed frame,
  and where does the window go?
- Does a `Partitioned` cookie (if the builder sets one) behave as Chrome
  does on iPhone (reported redirect bug in Safari 26.2)?
