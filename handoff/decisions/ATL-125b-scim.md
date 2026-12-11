# ATL-125b part 1: SCIM 2.0 provisioning (leaver lockout)

Status: built and locally verified (`deploy/cloudflare-edge/test/scim.test.js`, 42 tests; follow-ups and review fixes in `test/scim-followups.test.js`, 25 tests); the admin route for leavers in `test/admin-subject-rights.test.js`, 13 tests. Provider verified: NO. Nothing here has run against a real Entra tenant.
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
  closed-invitation count; never a name or address. The tombstone (objectId and flags) is kept after DELETE because the lockout needs it. Since the
  2026-12-10 follow-ups the record is in the subject-rights export and erasure (below).

## Not covered (open)

- An interview WebSocket already connected is stopped at a client message (follow-up 4 below). A socket that sends nothing keeps running until the
  session limit, and nothing reaches the person on it until they speak.
- Teams tab: a static launcher with no data; it opens the signed-in page, which is checked. The Teams bot is checked since the 2026-12-10 review fix: an event
  whose actor (directory tenant : aadObjectId) is deprovisioned gets the same 403 `BLOCKED` answer, is not forwarded to `teams-event`, and is logged as
  `subject_blocked` / `SCIM_DEPROVISIONED` with no subject. Same fail mode as the page (`SCIM:CHECK_UNAVAILABLE`, nobody blocked).
- Invitations created later for a leaver: suppressed by the daily jobs since follow-up 1, except for an address that is neither the userName nor the
  profile sign-in address, and except after an erasure removed both keys (follow-up 2). A reviewer still approves every send, and the person cannot sign in.
- Groups are not provisioned (`GET /Groups` is an empty list). Roles still come from app roles in the token.
- Failed SCIM authentication is throttled per client address since follow-up 3. A Cloudflare rate-limiting rule on `/scim/v2/*` is still possible as an outer layer.
- A deprovisioned person is still refused on `/api/me/export` and `/api/me/erase` like everywhere else. Since follow-up 5 an admin runs their export or
  erasure for them (below); the request still reaches the admin through the DPO, outside ATLAS.
- No live Entra test. `LIBRARY_ROUTING=tenant` is exercised only against a fake namespace.

## Follow-ups (2026-12-10)

Code: `src/scim.js` (`invitationSuppressor`, `scimRecordFor`, `eraseScimRecordFor`, the bearer throttle, `lockoutWatch`), `src/maintenance.js`,
`src/library.js` (`scanStaleSlice` skip), `src/outreach.js` (`daily` skip), `src/subject-rights.js`, `src/operate.js`, `src/ratelimit.js` (the new
limit), `src/worker.js` (the Interview object), `src/voice-runs.js` (end reason `subject_blocked`). Tests: `test/scim-followups.test.js`.

1. **Daily scan suppression.** The six-month update scan and the staffing due dates skip a person whose SCIM record in `SCIM_TENANT` is deactivated or
   deleted, matched by the same two keys the close uses: the userName, and the address of the profile row of their `tid:oid` (after DELETE erased the
   names this is the only key). No invitation and no outreach row is written; the outreach daily result counts `scimSuppressed`. Only while SCIM is on
   and only for invitations of `SCIM_TENANT`; other tenants and global routing (invitations without a tenant) are unchanged, like the close. This also
   stops the six-month scan from re-creating, the next day, the invitations the deactivation dismissed (its duplicate check looks at open ones only).
   Review fix (2026-12-10): the keys are read once per job step into a Set (two statements whatever the number of candidates, using the profile
   index expressions; past 20,000 keys per statement each candidate is an indexed lookup instead). The staffing CSV import and the webhook trigger
   use the same suppressor (the webhook then answers 200 `{ invited: false, scimSuppressed: 1 }` and still records staffing). A key that an active,
   non-deleted record holds as its userName (a rehire, a recycled UPN) is never suppressed.
2. **Subject rights: tombstone, not deletion (decision to review).** The record (ATLAS id, objectId, userName, displayName, active, deleted, two times)
   is the `scim` section of the export (`/api/me/export`, and the library privacy export). Erasure (`/api/me/erase` and the library privacy delete) keeps
   id, objectId, active, deleted and the times and erases the displayName. Review fix (2026-12-10): while the record is active and not deleted the
   userName is kept too. Entra finds the record with `userName eq` before it patches; with no match it POSTs a create, which is a 409 on the existing
   objectId, so the deactivation would never land. Keeping it is necessary for the lockout (a security purpose). Once deprovisioned or deleted, an
   erasure erases the userName as well, and a `userName eq ""` filter matches nothing. Why not delete:
   - a deprovisioned person: deleting the row un-blocks them (the check finds nothing). Keeping a pseudonymous objectId with a flag is necessary to
     keep a leaver out, which is a security purpose the erasure right yields to; it holds no name or address.
   - an active person: deleting the row would make Entra's later `PATCH active=false` on the id it holds a 404, so the leaver would never be locked out.
     Their displayName is erased; the userName stays while they are active (above).
   Limits: while the person stays assigned in Entra, a later provisioning cycle can send the userName again (Entra is the employer's system; removing
   the assignment stops it). After the erasure of a deprovisioned person the suppression has no key left for them (no name, no profile row). The SCIM audit lines keep
   their keyed `subj=` pseudonym, as other audit lines keep ids.
3. **Failed bearer throttle.** Each failed bearer (missing, wrong, malformed) counts in the INTERVIEW object named `scim:<salted hash of
   CF-Connecting-IP>` (`ipHash`, LOG_SALT), fixed window of one clock hour, `RL_SCIM_BEARER_FAIL_HOUR` (default 20). Review fix (2026-12-10): the token
   is compared first. A valid bearer is never throttled and never reaches the limiter, because Entra's provisioning service shares source addresses
   and failures by anyone else must not delay leaver lockouts. A failed bearer consumes the limiter; over the limit it gets 429 `Retry-After` with the
   SCIM error body and a `RATE:SCIM_BEARER` line instead of 401. A success is never counted. The shared limiter is unchanged (the earlier `peek` was
   removed). **Fail mode: open.** When the limiter cannot answer (no binding, an error, any other status) a failed bearer gets 401 and
   `SCIM:LIMIT_UNAVAILABLE` is logged: the 32+ character secret is the control, and the throttle only reduces noise.
4. **Running interview.** Built, because it needed no new signalling. The Interview object already knows the verified `tid:oid` of the socket and
   already calls the tenant Library object. On each client message it pokes a watch that, at most once a minute (the first after one minute, because
   the Worker checked the person at connect), runs the page's lockout check (same 60 s cache, same fail mode: a check that cannot run blocks nobody and
   logs `SCIM:CHECK_UNAVAILABLE`). Review fix (2026-12-10): a check with no answer within 5 s (`WATCH_TIMEOUT_MS`) counts as one that could not run,
   and the watch always frees itself for the next check. When the person is deprovisioned the session fails once with the `BLOCKED` message (code `voice-contract`, end reason
   `subject_blocked`), which closes the socket; nothing is approved. Worst case after the store records the change: about two minutes, at the next
   client message. A silent socket is not checked (no timer was added); it ends at the session limit. Pushing the change from the SCIM write to the
   open socket would need the SCIM tenant object to find and signal every Interview object of that person, which is new cross-object signalling and was
   not built.

## Follow-up 5 (2026-12-10): admin export and erasure for a leaver

Code: `src/app.js` (the `/api/admin/subject-rights/*` block, and `rightsRun`, the /api/me pipeline moved into one function both routes call), `src/scim.js`
(`leaverRequest`, `leaverState`, `leaverAudit`, `exportRows`; store ops `GET subject` and `POST dsar-audit`), `src/ratelimit.js` (`ADMIN_DSAR_HOUR`),
`src/security-log.js` (event `admin_subject_rights`, buckets `admin-dsar`, `admin-dsar-page`). Tests: `test/admin-subject-rights.test.js` (13).

- **Routes.** `POST /api/admin/subject-rights/export` `{ objectId, cursor? }` and `POST /api/admin/subject-rights/erase` `{ objectId, confirm: true }`.
  objectId is a GUID (any case), else 400. Erase without exactly `confirm: true` is 400 `CONFIRM_REQUIRED`. Other methods are 404.
- **Who.** Admin role only (403), same Origin and CSRF header as every page write (403), a verified tenant that equals `SCIM_TENANT` (403 `SCIM_TENANT`).
  SCIM off is 404 `SCIM_OFF`; SCIM on but incomplete is 503 `SCIM_NOT_CONFIGURED`.
- **For whom.** Only an objectId whose record in the SCIM tenant store is deprovisioned (`active=0`) or deleted. Active: 409 `SUBJECT_ACTIVE` (they use
  self-service). Unknown: 404 `SUBJECT_UNKNOWN`. This keeps the route from becoming a way to read anyone's data.
- **Fail closed (unlike the page lockout).** The state is read from the store with a 3 s bound; no answer, an error or an unexpected answer is 503
  `SCIM_UNAVAILABLE` and nothing runs.
- **Rate limit.** `RL_ADMIN_DSAR_HOUR` (default 10) per admin, spent after the body is validated and BEFORE the SCIM state is read, so probing for
  active or unknown objectIds costs the allowance. Later pages of one export (a `cursor`) use a separate 200 per hour, as on `/api/me/export`.
- **Same answer as self-service.** The route builds the leaver's identity (`tid:oid`, its subject key, role `user`, and as address the sign-in address
  on their profile row, the same value the page forwards; empty when there is no profile row) and calls `rightsRun`, the code `/api/me/*` runs: same
  forwards, same tenant and sealed-store split, same erasure in the second store, same `notCovered` list. Erasure keeps the SCIM objectId tombstone
  (follow-up 2), so the person stays locked out; the record stays a leaver, so a later export still works.
- **Audit.** One hash-chained row in the SCIM tenant store per successful call: action `admin subject export` or `admin subject erasure`, actor
  `admin:<first 16 of the admin's subject key>`, detail `subj=<first 16 of the leaver's key> n=<rows exported or rows erased>` (erasure also
  `held=<items held for the DPO>`). The target pseudonym is the one the SCIM audit lines use. Never content, names, addresses or ids. An export whose
  row cannot be written is 503 `AUDIT_UNAVAILABLE` and is not released. An erasure has already run when its row is written; if the row fails the
  answer carries `adminAuditWritten: false` and an `ADMIN_DSAR:AUDIT_UNAVAILABLE` line is logged. Security log: `admin_subject_rights` with reason
  `ADMIN_DSAR_EXPORT` or `ADMIN_DSAR_ERASE`, the admin's pseudonym and `n`; refusals log `access_denied` with `ADMIN_DSAR:*` reasons. No address.
- **Decisions to review.** (1) The store-side lines and limits are the self-service ones: the store records `data export` / `erasure completed` under
  the leaver's identity, and its per-subject allowance (5 exports, 3 erasures per hour per person) also applies. The admin row next to it says who ran
  it. (2) The leaver's address comes from their profile row; an address held only elsewhere (for example on an invitation to a third mailbox) is not
  reached, as for follow-up 2. (3) Not covered, as for self-service: the Interview object (checkpoint, consent, private memory) and Hindsight.
  (4) No UI; an admin calls the route directly (the DPO process decides who asks).

### Follow-up 5 review fixes (2026-12-10)

Code: `src/scim.js` (`leaverSubject`, `addressHeldByOther`, `eraseWait`, `eraseGraceDays`, `eraseOutcome`, `leaverAuditRow`, the `deactivated_at` stamping in
`createUser`, `updateUser`, `deleteUser`), `src/app.js` (the admin route, and the cursor check in `rightsRun`), `src/library.js` (migration
`scim-users-deactivated-at`). Tests: `test/admin-subject-rights.test.js` (19).

- **Address reuse.** The leaver's profile address is forwarded only when nobody else in the tenant holds it: not another subject's profile row, not
  the userName of an active non-deleted SCIM record, not the userName of any other SCIM record. Otherwise the address is not forwarded: the export and
  the erasure reach the leaver's rows by `tid:oid` only (profile, own stories, SCIM record), and rows keyed only by that address (invitations,
  outreach, staffing, mentions in stories) are not touched; the DPO decides them by hand. The answer carries `addressRowsSkipped` (true or false, never the address) and the erasure audit row
  `addrSkipped=0|1`. Decision to review: a mailbox recycled to a new person cannot be told apart from the leaver's own past rows by address alone.
- **Empty cursor.** In tenant routing `t:` and `g:` (nothing after the prefix) were taken as the first page of a store on the later-page allowance, so
  the first-page limit could be skipped. The cursor now needs at least one character after the prefix; `t:` and `g:` are 400. This applies to
  `/api/me/export` as well (the same gap there). In global routing the store already refused them.
- **State re-check and erase grace.** An erasure reads the SCIM state a second time immediately before it runs (after the body, the confirmation, the
  allowance and the first check); a person reactivated meanwhile is 409 `SUBJECT_ACTIVE`, a store that cannot answer is 503 `SCIM_UNAVAILABLE`, and
  nothing is erased. Policy: export is allowed for a deprovisioned or deleted record; erasure only for a deleted record, or a deprovisioned one whose
  `active=false` is at least `ADMIN_ERASE_GRACE_DAYS` old (default 30; 0 to 3650, anything else is the default). Inside the wait: 409 `grace_period`
  with `graceDays`. The time is the new `scim_users.deactivated_at` column (additive, registered migration `scim-users-deactivated-at`), set when
  `active` flips to false (create inactive, PATCH or PUT, DELETE keeps an earlier time), cleared when it flips back. The store measures it on its own
  clock and answers `inactiveMs`. A record with no time (deactivated before this change) counts as not past the wait. The time is part of the SCIM
  record in the person's export (`deactivatedAt`) and stays in the erasure tombstone. `scim_users` is not in the tenant-copy plan
  (`src/migration-plan.js`, `PLAN` and `NOT_COPIED`): the table is created on first SCIM use in the SCIM tenant's object, so there was no column list to
  extend; whether the global to tenant copy should carry SCIM records is still open.
- **Full outcome in the audit row.** The erasure row is now `subj=<p> n=<rows> held=<n> erased=0|1 auditPending=0|1 auditRefused=0|1 addrSkipped=0|1`
  then `s2=0` (no second store) or `s2=1 s2erased=0|1 s2n=<rows> s2held=<n> s2auditPending=0|1 s2auditRefused=0|1`. Numbers and flags only: no
  reason text, no content. The store refuses a row with any of them missing or malformed (the answer then says `adminAuditWritten: false`).

## Test checklist (before enabling)

1. `curl -H "Authorization: Bearer $SCIM_TOKEN" https://<ORIGIN>/scim/v2/ServiceProviderConfig` returns 200 `application/scim+json`; without the header, 401.
2. In Entra, Provision on demand for a test person: `scim_users` has one row (ATLAS id, tenant, objectId), the audit shows `scim create`.
3. The test person signs in: allowed. Remove them from the assignment and provision on demand: the next request is 403 `BLOCKED`, `/api/v1` and `/mcp` calls are refused, the audit shows `scim deactivate closed=N`.
4. Re-assign, provision on demand: allowed again within 60 s.
5. Delete the Entra account: `GET /scim/v2/Users/{id}` is 404 and the person is still refused.
6. Check the Worker log for `SCIM:CHECK_UNAVAILABLE` and `SCIM:LIMIT_UNAVAILABLE` (should be absent) and that no name or address appears in any `atlas_sec` line.
7. With an interview running, remove the test person and provision on demand: the interview stops with the `BLOCKED` message within about two minutes of speaking.
8. Send three wrong tokens with `RL_SCIM_BEARER_FAIL_HOUR=3` from one address: the fourth wrong call is 429; the right token from that address and Entra's own calls still work.
