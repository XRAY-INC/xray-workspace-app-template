# Browser matrix: `[app name]`

Run every row against a **staging** copy of the app, opened from a staging
XRAY Workspace, as a real test member. Record what you saw, the date and the
browser version. Do not fill a row from memory or from another app.

Nothing below has been run. Every row says so until someone runs it.

| | |
| --- | --- |
| App | `[app name]`, slug `[slug]`, `[https://staging app origin]` |
| Workspace | `[staging Workspace origin]` |
| Run by | `[owner]` |
| Date | `[date]` |

## What each row checks

1. **Frames.** The app renders inside the Workspace frame, with no blank
   frame and no "refused to connect".
2. **Signs in.** The app shows the member's own records with no login screen
   of its own.
3. **Renews.** Left open for 6 minutes (past the 300 second token), the app
   still works without a reload.
4. **Writes.** Creating a record works; with the member's role lowered in
   the Workspace, the next write is refused.
5. **No cookies.** The browser's storage panel shows no cookie set by the
   app's origin, and the token is in no URL and no storage.
6. **Theme.** The app follows the Workspace's light and dark mode on first
   paint.

## Results

| Browser | Version | 1 Frames | 2 Signs in | 3 Renews | 4 Writes | 5 No cookies | 6 Theme | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Chrome, desktop | `[version]` | not run: needs a staging app | not run: needs a staging app | not run: needs a staging app | not run: needs a staging app | not run: needs a staging app | not run: needs a staging app | |
| Safari 26.x, macOS | `[version]` | not run: needs a staging app | not run: needs a staging app | not run: needs a staging app | not run: needs a staging app | not run: needs a staging app | not run: needs a staging app | See the CHIPS note below. |
| Firefox, desktop | `[version]` | not run: needs a staging app | not run: needs a staging app | not run: needs a staging app | not run: needs a staging app | not run: needs a staging app | not run: needs a staging app | |
| iOS Safari | `[iOS version]` | not run: needs a staging app | not run: needs a staging app | not run: needs a staging app | not run: needs a staging app | not run: needs a staging app | not run: needs a staging app | |
| iOS in-app browser (WKWebView) | `[host app, iOS version]` | not run: needs a staging app | not run: needs a staging app | not run: needs a staging app | not run: needs a staging app | not run: needs a staging app | not run: needs a staging app | Blocks third party cookies; see below. |

## Why these browsers

- **Safari 26.x.** A known bug in this line drops partitioned (CHIPS)
  cookies across a redirect. An app that relies on a cookie inside the frame
  can lose its session after any redirect. The direct path uses no cookie,
  so this row should pass; it is here to prove that, not to assume it.
- **iOS in-app browser (WKWebView).** Links opened inside other apps (mail,
  chat) use WKWebView, which blocks third party cookies outright. Again, the
  direct path should not care; record what happens.
- **Firefox.** Total Cookie Protection partitions storage per top level
  site. Same reasoning.
- **Chrome.** The baseline.

A row that fails is a finding, not a footnote: fix it or write down why the
app is not offered in that browser, before the app reaches members.
