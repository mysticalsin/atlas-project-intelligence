# ATL-125b part 1: SCIM 2.0 provisioning (leaver lockout)

Status: built and locally verified (`deploy/cloudflare-edge/test/scim.test.js`, 42 tests). Provider verified: NO. Nothing here has run against a real Entra tenant.
Code: `deploy/cloudflare-edge/src/scim.js` (endpoint, lockout check, tenant store), wired in `app.js` (two delimited blocks), `api-wiring.js`,
`library-routes.js`, `library.js` (table and index names) and `connectors/routes.js` (the `provisioning` row).

## What it does

Microsoft Entra provisioning calls `https://<ORIGIN>/scim/v2/`. When IT removes a person from the ATLAS app (or disables or deletes the account),
Entra sends `PATCH active=false` or `DELETE`. ATLAS then (1) refuses that person's `tid:oid` on every authenticated path with the existing
`BLOCKED` 403, and (2) closes their open invitations and dismisses their pending outreach. `active=true` restores access (invitations stay closed).

## Settings

| Name | Meaning |
|---|---|
| `SCIM_ENABLED` | `1` turns it on. Needs `IDENTITY_SOURCE` = `entra` or `entra-direct`, else the endpoint is a 404. |
| `SCIM_TOKEN` (secret) | Bearer secret, at least 32 characters; shorter or missing is a 503. One per deployment. |
| `SCIM_TENANT` | The tenant GUID SCIM provisions; must be in `ENTRA_TENANTS`. SCIM writes only this tenant. |

The admin Integrations report gets one row, `provisioning: { status: on | off | BLOCKED_EXTERNAL, needs }`.

Review fix (2026-12-10): the 503 for an incomplete configuration is answered before the bearer check, so it names no setting ("SCIM is not configured."). The missing names are in the security log, one `internal_error` line each with reason `CONFIG:SCIM:<NAME>` (never a value), and in the admin report's `needs`.

Authentication note: Entra's provisioning "secret token" for a non-gallery app is a static bearer. UNVERIFIED: Entra also documents an OAuth
client-credentials option for SCIM provisioning; if IT prefers it, it could replace the static token later (the endpoint would verify an Entra app-only
token the way `src/api-caller.js` does). Not built.

## Setup for IT (all UNVERIFIED against the live Entra portal; check each against Microsoft Learn before use)

1. Entra admin centre, Enterprise applications, New application, "Create your own application", non-gallery. (UNVERIFIED: menu names.)
2. Assign the people or groups who may use ATLAS to that application. A person who leaves the assignment, or is disabled or deleted in Entra, is the leaver.
3. Provisioning, mode Automatic. Tenant URL `https://<ORIGIN>/scim/v2`; Secret token = the value of `SCIM_TOKEN`. "Test connection" calls
   `GET /scim/v2/Users?filter=...` and `GET /scim/v2/ServiceProviderConfig` (UNVERIFIED which probe it makes; both are implemented).
4. Attribute mappings (Users): keep only these, delete the rest (ATLAS ignores anything else and stores none of it):

   | Entra attribute | SCIM attribute | Notes |
   |---|---|---|
   | `userPrincipalName` | `userName` | Matching attribute 2 (unique). |
   | `objectId` | `externalId` | **Required**, must be the objectId, not `mailNickname` (the default mapping uses `mailNickname`; change it). Matching attribute 1. |
   | `displayName` | `displayName` | Optional. |
   | `Switch([IsSoftDeleted], , "False", "True", "True", "False")` | `active` | The standard expression: soft-deleted becomes `active=false`. |

5. Entra may send `active` as the strings `"True"` / `"False"` in PATCH (a known quirk of non-gallery apps unless a tenant flag is appended); ATLAS accepts both.
6. Cloudflare Access: add a bypass policy for exactly `/scim/v2/*`.
7. Set `SCIM_ENABLED=1`, `SCIM_TOKEN`, `SCIM_TENANT`, deploy. Provisioning cycles run about every 40 minutes in Entra (UNVERIFIED); "Provision on demand" can push one person at once.

## Behaviour that matters

- **Lockout fail mode (decision to review).** A person is refused only when the tenant store SAYS deprovisioned. If the check cannot run (store error, bad
  answer) nobody is blocked on that account and an `internal_error` line with reason `SCIM:CHECK_UNAVAILABLE` is logged (no subject in it). A person last
  known to be deprovisioned on that isolate stays blocked through an outage (the last verdict is reused, even when stale). So an outage never blocks the
  workforce and never un-blocks a known leaver on a warm isolate; a cold isolate that cannot reach the store lets a leaver in until it can. The library
  store is on every other request path too, so a store outage is already a degraded service. To fail closed instead, the one change is the `return` in the
  `catch` of `subjectDeprovisioned` (`src/scim.js`).
- **Freshness.** Verdicts are cached 60 s per isolate (`LOCKOUT_TTL_MS`). A SCIM write refreshes the cache of the isolate that took it at once; others catch
  up within 60 s. Worst case after IT deactivates: Entra's provisioning delay plus 60 s.
- **DELETE is a soft delete.** A hard delete would forget the leaver and un-block them. The record keeps the objectId and `deleted=1, active=0`; the userName
  and displayName are erased (GET answers 404, the userName is free again). A later `POST` with the same objectId revives the same record.
- **The objectId never moves.** A PUT or PATCH naming a different `externalId` is 400 `mutability`.
- **PUT without `active` does not change `active`** (so a stray PUT cannot reactivate a leaver).
- **Invitations.** Closed by matching the person's userName and the sign-in address of their profile row, within the tenant. An invitation addressed to a
  third address (a mailbox that is neither the UPN nor the address they signed in with) is not found; the person is locked out regardless.
- **Read-only switch.** `ATLAS_READ_ONLY=1` refuses SCIM writes with 503 like every mutation; Entra retries. `ATLAS_INBOUND_OFF=1` answers 503 before the token is checked.
- **Data minimisation.** `scim_users` holds: ATLAS id, tenant, objectId, userName, displayName, active, deleted, created and updated time. No email list, name parts,
  phone, manager or group. The audit chain gets one line per change: operation, ATLAS id, the subject pseudonym (same as the security log's `subj`), and a
  closed-invitation count; never a name or address. The tombstone (objectId and flags) is kept after DELETE because the lockout needs it; it is not yet part of
  the subject-rights export or erasure (open item).

## Not covered (open)

- An interview WebSocket already connected keeps running until it ends (at most the session limit); only new connections are refused.
- Teams tab: a static launcher with no data; it opens the signed-in page, which is checked. The Teams bot is checked since the 2026-12-10 review fix: an event
  whose actor (directory tenant : aadObjectId) is deprovisioned gets the same 403 `BLOCKED` answer, is not forwarded to `teams-event`, and is logged as
  `subject_blocked` / `SCIM_DEPROVISIONED` with no subject. Same fail mode as the page (`SCIM:CHECK_UNAVAILABLE`, nobody blocked).
- Invitations created later for a leaver (the daily scan from staffing rows) are not suppressed; a reviewer approves every send, and the person cannot sign in.
- Groups are not provisioned (`GET /Groups` is an empty list). Roles still come from app roles in the token.
- No rate limit on failed SCIM authentication (a 32+ character secret compared by digest); put a Cloudflare rate-limiting rule on `/scim/v2/*` if wanted.
- No live Entra test. `LIBRARY_ROUTING=tenant` is exercised only against a fake namespace.

## Test checklist (before enabling)

1. `curl -H "Authorization: Bearer $SCIM_TOKEN" https://<ORIGIN>/scim/v2/ServiceProviderConfig` returns 200 `application/scim+json`; without the header, 401.
2. In Entra, Provision on demand for a test person: `scim_users` has one row (ATLAS id, tenant, objectId), the audit shows `scim create`.
3. The test person signs in: allowed. Remove them from the assignment and provision on demand: the next request is 403 `BLOCKED`, `/api/v1` and `/mcp` calls are refused, the audit shows `scim deactivate closed=N`.
4. Re-assign, provision on demand: allowed again within 60 s.
5. Delete the Entra account: `GET /scim/v2/Users/{id}` is 404 and the person is still refused.
6. Check the Worker log for `SCIM:CHECK_UNAVAILABLE` (should be absent) and that no name or address appears in any `atlas_sec` line.
