# ATL-125b: Microsoft Graph as a directory source

Status: built and locally verified against a fake Graph and a fake token endpoint. Never run against a real tenant (no network,
no credentials in this build). Provider verification and admin consent are open.

## What it is

For estates without the DNA push (`DIRECTORY_PUSH_SECRET`), `DIRECTORY_SOURCE=graph` makes ATLAS read the signed-in person's
profile basics and manager from Microsoft Graph and store them as the same people-directory rows DNA fills (table `directory`,
`source = 'graph'`, `batch = 'pull'`, keyed by the sign-in address, scoped by tenant). Every existing consumer (profile prefill,
people lookup, the N+1 for the claim confirmer) reads them unchanged. Unset, or any other value, leaves DNA exactly as it was.

Graph data is directory data. It prefills forms and names an N+1. It is never evidence, never a customer claim and never model
input (the profile module's existing rule, section 5.9 of WOW_ZERO_CONFIG).

## Settings

| Setting | Kind | Meaning |
| --- | --- | --- |
| `DIRECTORY_SOURCE` | var | `graph` selects this source. Anything else, or unset, is the DNA path. |
| `GRAPH_TENANT` | var | The Entra tenant GUID the app registration lives in. Must also be in `ENTRA_TENANTS`. Only people signed in from this tenant are looked up. |
| `GRAPH_CLIENT_ID` | var | Application (client) id of the app registration. |
| `GRAPH_CLIENT_SECRET` | secret | `wrangler secret put GRAPH_CLIENT_SECRET`. Never in a URL, a log line or a response. |
| `GRAPH_REFRESH_HOURS` | var, optional | Refresh window, 1 to 720, default 24. |

Status is `{status, needs}` with setting NAMES only: `off` (not selected), `BLOCKED_EXTERNAL` (names the missing or unaccepted
settings) or `on`. It appears as the `graph` row of `GET /api/admin/integrations`. Real data is only read when `DATA_MODE=production`
(the same gate as the DNA connector); a test deployment never calls Graph for a directory fill.

## Permission and admin consent

- Application permission (not delegated), Microsoft Graph: **`User.Read.All`**. This is the least-privilege application permission
  documented for reading another user's profile and manager. UNVERIFIED: whether `User.ReadBasic.All` is enough for
  `/users/{id}/manager`. Check on the real tenant before choosing the narrower one; if it works, prefer it.
- Admin consent steps (all UNVERIFIED, written from the documented flow and not tried in a tenant): create an app registration in
  the Entra admin centre; add a client secret (record its expiry; there is no rotation automation); under API permissions add
  Microsoft Graph, Application permissions, `User.Read.All`; a Global or Privileged Role administrator grants admin consent; confirm
  the permission shows "Granted for <tenant>". No certificate or federated credential is used in this build (UNVERIFIED which the
  customer's security team will insist on; a client secret is the simplest and the weakest).
- Scope of the grant: treat `User.Read.All` as tenant-wide. UNVERIFIED whether the customer can narrow it to a subset of users
  (for example with an administrative-unit or app-access restriction); nothing here depends on that.
- The permission name and least-privilege claim come from the ATL-125 note and were not re-checked against the current Graph
  permissions reference (no network in this build). Re-check before the consent request goes to a customer.

## The two calls

Only these, each for one `oid` that must be a GUID (anything else is `not_found` with no call), `redirect: manual`, bounded timeout:

```
POST https://login.microsoftonline.com/{GRAPH_TENANT}/oauth2/v2.0/token   scope https://graph.microsoft.com/.default
GET  https://graph.microsoft.com/v1.0/users/{oid}?$select=id,displayName,givenName,jobTitle,mail,userPrincipalName
GET  https://graph.microsoft.com/v1.0/users/{oid}/manager?$select=displayName,mail,userPrincipalName
```

The host rule (`checkUrl`) admits only `graph.microsoft.com` and `login.microsoftonline.com`. The token is cached per tenant until
60 s before expiry, shared between concurrent callers, dropped on a 401, never logged. A 429 or 503 waits the `Retry-After`
(capped at 10 s) and tries once more, then gives up. A manager 404 means "no manager" and is not an error.

Errors are codes only: `auth` (401, 403, a rejected credential, a missing token), `not_found`, `rate_limited`, `upstream`
(everything else: timeout, 5xx, a redirect, a body that is not the expected JSON). No body, URL, query or token is carried.

## Data minimisation

- Fixed `$select`. Phone numbers, department, groups, photos and every other property are never requested and never stored.
- Stored per person: display name, given name, job title, manager display name, manager address, and the Entra object id the row was
  fetched for (`entra_oid`, an additive column, copied by the tenant migration). Nothing else; the key is the sign-in address.
- Rows are tenant-scoped, covered by the existing subject erasure (the directory rows are removed by key) and removed by the daily
  housekeeping when not refreshed for 30 days (`graphCachePurged` in the daily counts).
- Review fix (2026-12-10): the lookup is by the verified oid, but the row key is the sign-in email claim, which is not verified for a B2B guest. A row is
  written only when Graph's own `mail` or `userPrincipalName` for that oid (trimmed, case-insensitive) equals the key. Otherwise nothing is written, the
  attempt counts for the window, and the `graph_lookup` metric carries `reason: GRAPH:IDENTITY_MISMATCH` (no address, no name).
- Review fix (2026-12-10, directory reads): the person's own profile reads directory rows by the sign-in address too. A row that carries an
  `entra_oid` is served to a reader with a verified oid (Entra `tid:oid`) only when the two match; another oid is absent for that reader (the next
  source wins, or nothing) and `directory_read` logs `reason: DIRECTORY:OID_MISMATCH` (no address, no name). Residual: DNA push, CSV export and a
  DNA pull by `{email}` store no oid, so those rows keep the address match; the `{oid}` pull is keyed by the oid. People lookup and the N+1 for
  confirmations look up other people and are not bound (in Entra modes the N+1 key is the owner `tid:oid`, which is not an address).
- A person who is not found is a miss for the window (in memory) and nothing is stored: a not-found answer cannot confirm the key, and an empty row
  could blank the owner of that address. After an object restart such a person may be looked up once more.

## Refresh

- Trigger: the person's own profile read. The read only looks at the stored row. If it is missing or older than
  `GRAPH_REFRESH_HOURS`, one lookup is scheduled through `waitUntil`, after the response (never on the request path).
- Bound: one lookup per subject per refresh window, whether it succeeded, found nothing or failed. A failure is not retried inside the
  window and stores nothing (the profile source reads `error`). The per-subject guard is in memory in the library object; after an
  object restart a failed lookup may be tried once more.
- Precedence per field: you > dna > dna_export > graph > sign-in > guess. Graph fills what DNA leaves empty; it never overrides a push.
- Under `DIRECTORY_SOURCE=graph` the DNA pull is not called even if its variables are set. DNA push and CSV export rows still work.
- **No batch refresh.** The DNA pull has no cron or batch mechanism (it is on demand at profile read), so none was added. A Graph
  batch refresh of known subjects would need a new scheduled job; it was left out on purpose (do not invent a scheduler).

## Admin "Test connection"

`POST /api/admin/integrations/graph/test`: admin only, same-origin and CSRF checked, 10 per hour per admin (`RL_GRAPH_TEST_HOUR`),
verified tenant under enforcement. One token fetch (the cache is bypassed, so the credential itself is exercised) plus one read of
the admin's own `/users/{oid}` from `tid:oid`. The admin must belong to `GRAPH_TENANT`. Answer: `{ok: true, ms}` or `{ok: false, code}`.
It does not read `/manager`, so a missing manager permission shows only at the first real lookup (the profile source reads `error`).

## Not done

- Production gate: nothing here ran against a real tenant. Consent, the real permission needed for `/manager`, throttling
  behaviour and the real shape of `mail` versus `userPrincipalName` for guests and shared mailboxes are all UNVERIFIED.
- Guest and B2B users: their `oid` is in the home tenant of the invitation; the tenant check keeps them out unless the tenant matches.
- Directory change feed (delta queries, webhooks), group data and people outside the signed-in set are out of scope.
