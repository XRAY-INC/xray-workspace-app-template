# Runbook: `[app name]` (direct path)

For a tenant app inside XRAY Workspace that verifies the Workspace token on
its own server (the [Lovable](./lovable/README.md) or
[Replit](./replit/README.md) recipe). Copy it into the app's repository and
replace every bracketed value. Keep it next to the code.

| | |
| --- | --- |
| App | `[app name]`, slug `[slug]` |
| Owner | `[owner]` |
| On call | `[owner]` |
| Escalation | `[owner]` |
| Last reviewed | `[date]` |

## Where it runs

| Piece | Where | Who can change it |
| --- | --- | --- |
| Page | `[host]`, origin `[https://app origin]` | `[owner]` |
| Server | `[Supabase edge function "workspace" in project ref]` or `[Replit deployment]` | `[owner]` |
| Database | `[Supabase Postgres]` or `[Replit PostgreSQL]` | `[owner]` |
| Secrets | `[Supabase Edge Function secrets]` or `[Replit Secrets]` | `[owner]` |
| Registration | XRAY Workspace Developer Portal, slug `[slug]` | `[owner]` |

## Health

| Check | URL | Healthy |
| --- | --- | --- |
| Liveness | `[https://app origin]/api/v1/health` | 200, `{"data":{"status":"ok"}}` |
| Readiness | `[https://app origin]/api/v1/ready` | 200; 503 `NOT_READY` means the database is unreachable |
| Version | `[https://app origin]/api/v1/version` | the version you deployed |
| Frame header | `curl -sI [https://app origin]/` | `content-security-policy: frame-ancestors https://workspace.xray.tech`, and no `x-frame-options` |

Alerting:

| Alert | Fires when | Goes to |
| --- | --- | --- |
| Down | `/api/v1/ready` is not 200 for `[N]` minutes | `[alert destination]` |
| Errors | 5xx above `[rate]` for `[N]` minutes | `[alert destination]` |
| Authorize unavailable | the app logs `AUTHORIZATION_UNAVAILABLE` above `[rate]` (writes are failing closed) | `[alert destination]` |
| Certification stale | the last passing certification is older than 6 days | `[alert destination]` |

Who gets paged: `[owner]`, then `[owner]` after `[N]` minutes.

## Common failures

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Blank frame in the Workspace | `X-Frame-Options` came back, or the CSP lost `frame-ancestors` | Check the frame header above. Restore the host's `_headers` / `vercel.json` / `frameHeaders` middleware. |
| Members see "Your workspace session has ended" | the embed key does not match, or the clock is off | Compare `WORKSPACE_EMBED_KEY` with the Developer Portal. During a rotation, set `WORKSPACE_EMBED_KEY_NEXT`. |
| Every write answers 503 | the Workspace's authorize endpoint is unreachable or `WORKSPACE_API_KEY` is wrong | Check the API key. The app is failing closed, as designed: never add a fallback that allows. |
| Every write answers 403 | the member's role no longer allows it, or the app is still `EXPERIMENTAL` | Expected. Check the member's role in the Workspace. |
| Certification fails `resource_list` | the test member has no records | Restore the starter record, or seed one. |
| A member sees another member's record | a query lost one of its two owner filters | **Incident.** Roll back at once, then follow the incident steps. |
| The build fails at the bundle check | a server secret or key reached the browser code | Remove it from the page. Never bypass the check. If a real key shipped, rotate it. |

## Rollback

1. `[host]`: redeploy the previous build (`[how: the host's deploy history, or the git tag]`).
2. Server: redeploy the previous function or deployment (`[how]`).
3. Database: migrations are forward only. If a migration broke something,
   apply a new migration that fixes it. Restore from backup only for data
   loss (see below).
4. Confirm: the health table above, then open the app from the Workspace as a
   test member.
5. Write down what happened and when in `[where incidents are logged]`.

## Keys

| Key | Where | Rotate |
| --- | --- | --- |
| `WORKSPACE_API_KEY` (`xrk_`) | server secrets | Developer Portal, then update the secret, then redeploy |
| `WORKSPACE_EMBED_KEY` (`xre_`) | server secrets | put the new key in `WORKSPACE_EMBED_KEY_NEXT`, promote it in the Developer Portal, wait 5 minutes, move it into `WORKSPACE_EMBED_KEY`, remove `_NEXT` |
| Database service key | server secrets only | the database provider's console, then update the secret |

A key that reached a browser, a log or a repository is rotated at once, and
the exposure is an incident.

## Backups and restore

| | |
| --- | --- |
| Backups | `[provider, frequency, retention]` |
| Last tested restore | `[date]`, by `[owner]`, into `[where]` |
| Restore steps | `[steps]` |

## Incidents

1. Stop the harm: roll back, or take the app out of the Workspace in the
   Developer Portal.
2. Page `[owner]`.
3. If member data reached the wrong person, or a key leaked, tell
   `[owner]` within `[hours]`, and follow the data agreement's breach terms.
4. Keep a timeline in `[where]`.
5. After: a short write-up, and a test that would have caught it.
