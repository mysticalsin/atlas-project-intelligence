# ATL-107 and ATL-108: tenant-keyed LibraryStore and the global to tenant migration

Date: 2026-12-09. Plan: `handoff/SCALE_PLAN_100K.md` sections 5.2, 5.3 and 7. Decision by Tony (2026-12-09): build the migration tool, staging first; at deploy Tony chooses between migrating existing data and a fresh start; production migration needs his approval.

**A deploy of this code changes nothing a user sees.** `LIBRARY_ROUTING` defaults to `global` (every call to the object named `global`, as before), the migration routes need an admin and a started migration, and nothing flips the routing or the read-only flag except Tony.

## 1. ATL-107 what was built

| Piece | Where | Note |
|---|---|---|
| `libraryStub(env, tenant)` | `src/library-stub.js` | The only module that names a LibraryStore object. A source-scanning test (`test/library-stub.test.js`) fails if `idFromName('global')` or `LIBRARY.idFromName` appears in any other `src/*.js`. |
| Call sites moved to it | `app.js` (triggers, directory push, `/api/me/*`, scale panel, `/api/library/*`, spoken-ask consent read, the cron `post`), `gaps.js`, `privacy.js` (`postReceipts`), `teams-routes.js`, `voice-runs.js`, `winloop.js` | 12 call sites. In `app.js` one wrapper `libraryFetch` turns a routing refusal into a JSON 503 or 403 and a log line. |
| Routing switch | `LIBRARY_ROUTING` (wrangler var, unset = `global`) | `global` or `tenant`. Anything else fails closed. |
| Registry | `src/tenant-registry.js`, `src/registry-routes.js`, table `tenant_registry` | A `registry` object of the same `LibraryStore` class (no new class, so no wrangler migration tag). |
| Daily cron | `app.js scheduled()` | `global`: exactly as before. `tenant`: asks the registry to walk (below). |
| Dev servers | `dev/local-edge.mjs`, `dev/local-server.mjs` | One `Library` per object name; `LIBRARY_ROUTING` passes through. |

### Truth table (every row is a test in `test/library-stub.test.js`)

`enforced` = `tenantEnforced(env)` = `ATLAS_TENANT_ISOLATION !== 'local-synthetic'` (the same predicate the Worker uses everywhere). `verified tenant` = the Entra `tid` in the verified `tid:oid` subject (`tenantOf(who)`), or `ATLAS_SYSTEM_TENANT` for the two bearer ingresses, the Teams bot and the cron. A header, query or body tenant is never an input to `libraryStub`.

| LIBRARY_ROUTING | enforced | verified tenant | Result |
|---|---|---|---|
| unset, blank, `global` (any case) | any | any | object `global` (today's behaviour) |
| `tenant` | yes | valid | object `tenant:<tid lower case>` |
| `tenant` | yes | none or malformed | refused, HTTP 403 `TENANT_REQUIRED`, the library is not opened |
| `tenant` | no (no-Entra sandbox) | valid | object `tenant:<tid>` |
| `tenant` | no (no-Entra sandbox) | none or malformed | object `global` (the one blank-tenant sandbox) |
| anything else | any | any | refused, HTTP 503 `LIBRARY_ROUTING`, log line reason `CONFIG:LIBRARY_ROUTING`; the cron runs nothing |

Spoofing tests: a request carrying `x-atlas-tenant`, `?tenant=` and a body `tenant` of another tenant still reaches only `tenant:<verified>`, and the forwarded `x-atlas-tenant` header is the verified one. A bearer ingress that names another tenant is refused 403 as before.

Not touched: `VoiceGate` (one global object `gate`), the per-person `Interview` objects, `INTERVIEW` limit counters.

### Registry and cron

- `tenant_registry (tenant PRIMARY KEY, first_seen, last_seen)`, day precision, tenant ids only (Entra directory ids, not personal data).
- Self registration (`maybeRegister`, called from `LibraryStore.fetch`): in `tenant` routing only, for a request whose forwarded `x-atlas-tenant` is a valid tenant id, once per object lifetime per UTC day, after the response (`waitUntil`), best effort. The registry itself and the `registry/*` paths never register. The registry writes only when the tenant is new or `last_seen` is older than today.
- Cron in `tenant` routing: `scheduled()` makes one call, `POST /api/library/registry/walk`. The registry object queues the job `registry-walk` (not in `ORDER`, so a tenant object never creates it) and sets its alarm. Each alarm runs one slice of at most `ATLAS_REGISTRY_SLICE` tenants (default 10, max 50), posts `scan-stale` (the existing maintenance `ensure`, which enqueues the jobs and arms that object's alarm) to each tenant object, adds `vector-slice` when `VECTORS` is bound, uses `verify-chain` instead in read-only mode, stores a cursor and re-arms. A tenant that fails is counted (`WALK_PARTIAL`) and tried again the next day; it never stops the others. Tested: 7 tenants in slices of 3, 3, 1; resume from the cursor ensures each exactly once.
- In the no-Entra sandbox with `tenant` routing the cron also posts to `global` as before.

### Cross-tenant platform aggregates

None exist at this commit: `GET /api/admin/scale`, the admin metrics and the voice-run panel all read one object (the caller's own). Nothing cross-tenant was invented. If one is added later it runs from the registry in an alarm (the walk above is the pattern), never on a request path. In `tenant` routing a tenant admin sees only their own tenant's object by construction.

## 2. What is UNVERIFIED without a real account

- Durable Object behaviour of `idFromName('tenant:<uuid>')` (name length, first-use cost) and the registry subrequest cost: written from the documented API, run only against fakes.
- `ATLAS_REGISTRY_SLICE` of 10 subrequests per alarm is assumed well under the platform limits.
- The alarm retry behaviour of the registry object (a failing alarm is retried by the platform; the job stores errors instead of throwing).

## 3. ATL-108 the migration tool

Decision (Tony, 2026-12-09): the tool is built and staging goes first. At deploy Tony chooses between moving existing data and a fresh start. Production migration needs his approval. Nothing here changes what a user sees until `LIBRARY_ROUTING=tenant` is set.

### How it works

0. Who may run it (review fixes F2, F3, F8, F9). In global routing every tenant's admin reaches the same object, and a run freezes that object for every tenant. So the write routes (`start`, `restart`, `unfreeze`) need **both** `ATLAS_MIGRATION_ENABLED=1` (anything else is off; refused with 409 `MIGRATION_DISABLED`) **and** an admin of the operator tenant `ATLAS_SYSTEM_TENANT` (403 `MIGRATION_SCOPE` for any other admin; no operator configured means nobody; the no-Entra local sandbox is allowed; same rule as restore). The operator names the tenant in the body. Reads: the operator sees every run with hashes and the seal; any other tenant admin sees only their own run as a summary (phase, row counts, differing tables, derived and chain verdicts), with no content hashes, no seal head or sealed length (they describe the platform-wide chain) and no other tenant id; another tenant's run answers 404. Production use still needs Tony's decision, and the switch stays off until he turns it on.
1. `POST /api/library/admin/migration/start {tenant}` (operator admin, CSRF, only while routing is `global`): appends one `chain-sealed` audit row `{sealedN, sealedHead}` to the global chain, sets the read-only flag, creates a run row, queues the alarm job `tenant-migration`.
2. The job collects the tenant's people (subjects), then copies 27 tables page by page by internal authenticated fetches to the object `tenant:<tid>` (`migration/import`). A slice stops at `ATLAS_MAINT_ROWS` rows or 8 s and stores its cursor. Import is idempotent (`INSERT OR REPLACE`; append-only tables use plain insert and skip existing ids), so a retried page never duplicates.
3. The target refuses a row of another tenant, a table outside the plan, a wrong column count, a child row whose parent is missing, and a target that already holds rows. "Empty" means every copied table is empty (one `LIMIT 1` probe per table, 30 probes, only before the first page; 409 `TARGET_NOT_EMPTY` names the table), not only the stories, because the import is `INSERT OR REPLACE`. Once a copy has finished, a target that has since written any audit row refuses a re-copy (409 `TARGET_WRITTEN`): that is the rollback-then-migrate-again case, where older global rows would overwrite newer tenant rows. The studio configuration is platform wide, so `interaction_versions.author/note` and `interaction_active.set_by/reason` are copied redacted (`author`, `set_by` become `platform`, `note`, `reason` become empty; the `redact` entry of the plan). Both digests read the redacted form, so verify compares like with like, and the receiver refuses (400 `MIGRATION_REDACT`) any row that carries another value. The hash, version and data columns are unchanged.
4. `finish` (target side): rebuilds the derived index, inserts a not-ready `vector_backfill` row, creates its maintenance jobs, writes `chain-provenance {sourceDb, sealedN, sealedHead, tenant}` once, tells the registry.
5. `verify`: per table, row count and content hash on both sides. Result `verified` or `mismatch` with the names of the differing tables. `GET .../migration/<tenant>` shows the report, including rows deliberately not moved (blank-tenant rows, consent receipts not attributable to a migrated person).

### Tables copied (27)
migration_subjects, profiles, directory, directory_imports, profile_collapsed, manager_trust, staffing, refs, revisions, claims, vector_ids, confirmation_requests, invitations, bids, bid_references, gap_requests, outreach, teams_conversations, journey, telemetry, voice_runs, erasure_holds, privacy_flags, consent_receipts, interaction_drafts, interaction_versions, interaction_active.

### Not copied (reason in `NOT_COPIED`, enforced by a test that every live table is in one list or the other)
audit, audit_anchor, audit_checkpoint (per chain), maintenance_jobs, the ref_* derived tables and ref_index_state (rebuilt by reindex), vector_outbox, vector_state, vector_backfill (re-run), privacy_gate, teams_seen, erasure_log, tenant_registry, migration_state, migration_runs.

### Audit
Seal once at start for the whole move, not once per tenant: one `chain-sealed` row on the global chain. The tenant chain starts fresh and its second row is `chain-provenance` carrying the sealed length and head. Deviation from a per-row copy: old audit rows are not copied, they stay in the sealed global object, so global stays the evidence store. Both chains verify (tested). Erasure: in tenant routing `/api/me/erase` goes to the tenant object and then also to the global object (allowed while frozen); response carries `sealedStoreErased`. Tested: audit rows of the erased person are pseudonymised in the sealed global and its chain still verifies. DSAR export in tenant routing also reads the sealed global object (closed 2026-12-09, see "DSAR export across both objects" below), so the pre-migration audit rows and any rows a fresh start left in global are included.

### Vectorize
Namespaces are already per tenant and keyed by story id, so no vector is copied. The target gets a not-ready backfill row and re-queues every story; an upsert of the same id is idempotent.

### Runbook: staging, existing data (exact steps)
1. Deploy this commit to staging with `LIBRARY_ROUTING` unset. Check `GET /api/admin/scale` and a story list as before.
2. Set `ATLAS_MIGRATION_ENABLED=1` (and `ATLAS_SYSTEM_TENANT` to the operator tenant) on staging only. As an admin of the operator tenant: `POST /api/library/admin/migration/start {"tenant":"<tid>"}` (browser console with the CSRF header, or the admin tool). Staging is now read-only for writes, for every tenant.
3. Wait for alarm slices. Poll `GET /api/library/admin/migration/<tid>` until `phase` is `verified` and `report.equal` is true. If `mismatch`: read `differing`, fix, `POST .../restart {"tenant":..., "from":"verify"}` (or without `from` to recopy).
4. Switch only a tenant whose run is `verified` NOW: `verified` is valid only while the source stayed read-only since the run. An `unfreeze` (or a source found writable at a job step) turns every running or verified run into `stale`; `restart` freezes again, reports the real `readOnly`, and recopies and re-verifies (a stale run always recopies, `from: verify` is ignored). Writes that landed in global after an unfreeze are not in the tenant object until that new verify passes. Set `LIBRARY_ROUTING=tenant` on staging and redeploy. Check the story list, a save, an erase, the admin scale tab.
5. Repeat for each staging tenant. Ensure the registry shows them (`GET /api/library/registry`).
5a. **Stored kill switches do not move (ATL-46).** They live in the operator tenant's store (table `kill_switches`) and the migration does not copy them. If the operator tenant itself moves, or `ATLAS_SYSTEM_TENANT` changes, open the Kill switches tab afterwards as an admin of the new operator tenant, check what is stored (it starts empty), and set again every switch that should stay on. Until then only the environment switches apply, and a stored switch that was on is silently off.
6. Production only with Tony's approval, same steps.

### Rollback
Set `LIBRARY_ROUTING=global` and redeploy: reads and writes go to the sealed global object again. Then `POST .../admin/migration/unfreeze {"reason":"..."}` lifts read-only and appends `chain-unsealed`. Caveat: writes made in tenant routing are not copied back; they stay in the tenant object. Nothing is deleted. The unfreeze marks the tenant's run `stale`. Migrating that tenant again after it served writes is refused (`TARGET_WRITTEN`) so the older global rows cannot overwrite the newer ones; the tenant object must be emptied first. No tool to empty a tenant object is built here (open item: it is an operator action that needs its own approval); until one exists, the rollback is final for that tenant unless Tony accepts losing the writes. A tenant object that never served a write (same freeze, or a failed run) can be recopied by `restart`.

### Fresh start (no migration)
Leave global data as is, set `LIBRARY_ROUTING=tenant`. Tenants begin with empty objects. Old data stays in `global`, untouched; erasure still reaches it. If Tony wants it gone, deletion is a separate decision and a manual step; no code deletes anything.

### UNVERIFIED (ATL-108)
- Behaviour on real Durable Objects: eviction mid-slice, subrequest cost per slice (about 2 fetches per page), 8 s budget against real storage speed.
- Time and cost on real data volumes; only tens of rows tested.
- Real Vectorize backfill after the move.
- Concurrent in-flight writes at the instant of `start` on a live Worker (the flag is checked per request in the object; in-flight ones finish).
- DSAR export across both objects on a real Durable Object (tested with real Library objects and scripted stubs only).

### DSAR export across both objects (tenant routing)
`GET /api/me/export` in `LIBRARY_ROUTING=tenant` pages through the tenant object first, then the sealed `global` object, using the same verified identity headers on both (`x-atlas-user`, `x-atlas-subj`, tenant). Global routing is byte-identical to before (golden test).
- Cursor: `t:<store cursor>` while in the tenant object, `g:<store cursor>` once in the global object. At most 4000 characters, charset `[A-Za-z0-9_-]`, anything else is a 400. The store validates its own part; the cursor carries no subject, so editing it can only move inside the caller's own data.
- Shape: the tenant answer keeps its top-level keys and gains `source: 'tenant'`. When the tenant object has no more pages, the global object's first page rides in the same answer under `sealedStore` (with `source: 'sealedStore'`), never merged with tenant rows. Later global pages are `{ schema, exportedAt, subject, continued: true, source: 'sealedStore', sealedStoreIncluded, sealedStore: {...}, nextCursor? }`. `sealedStoreIncluded` is absent on tenant pages that still have a `nextCursor` (the global part is not reached yet).
- Failure: if the global read fails the answer says `sealedStoreIncluded: false` and `sealedStoreReason` (`SEALED_STORE_UNREACHABLE`, `SEALED_STORE_RATE_LIMITED`, `SEALED_STORE_ERROR`), with `complete: false` as always. A global 400 on a `g:` cursor is returned as a 400.
- Allowances: unchanged at the Worker (`me-export` for a first call, `me-export-page` for any call with a cursor). The global object applies its own per-person allowance too, so one full export spends one `me-export` there plus pages.
- Reads are page by page, not one snapshot (as ATL-106). The UI does not call this route, so no page change.

## Review finding F7: Teams ingress routing (checked 2026-12-09, no code change)
Claim: in `LIBRARY_ROUTING=tenant` every Teams bot event goes to the `ATLAS_SYSTEM_TENANT` object, so another tenant's Teams events would land in the wrong object. Result: **not reproducible as stated**. `verifyBotActivity` (check 8, `src/teams.js`) refuses any activity whose `channelData.tenant.id` / `conversation.tenantId` is not exactly `TEAMS_TENANT_ID`, a configured value, before any object is opened; the Teams app is single tenant, so the only directory that can reach the ingress is that one. Pinned by `test/teams.test.js` (`F7: ...`): a foreign directory gets 403 with no object opened; the configured one reaches `tenant:<ATLAS_SYSTEM_TENANT>`. The decision that the ingress uses the system tenant, and that the Teams directory and the ATLAS tenant are different namespaces, is recorded in `src/teams-routes.js` and `test/library-stub.test.js` and was left alone.
Residual configuration note: `teams_conversations` rows are migrated by `tenant_id` (the Teams directory) into `tenant:<that id>`, while the ingress writes `tenant:<ATLAS_SYSTEM_TENANT>`. These are the same object only when `TEAMS_TENANT_ID` equals `ATLAS_SYSTEM_TENANT`. Set them equal before `LIBRARY_ROUTING=tenant`, or Teams conversation rows from the migration and the live ingress end up in different objects. Decision (Tony, 2026-12-10): enforced. `teamsTenantMismatch(env)` in `src/teams.js` (ids trimmed, lower-case). In tenant routing both Teams paths answer 503 `TEAMS_TENANT_MISMATCH` before the body is read or any object opened; with `TEAMS_TENANT_ID` set and different, migration `start` and `restart` answer 409 `TEAMS_TENANT_MISMATCH` and freeze nothing (`unfreeze` is never blocked). Global routing keeps one object, so a difference is still allowed there. Tests: `test/teams.test.js` and `test/tenant-migration.test.js` (`F7 enforced: ...`).

### Erasure and deletes across both objects (review fixes F4, F5, F6, F10; 2026-12-09)
A person's rows can sit in two objects: the tenant object and the global object. The Worker's `otherStore` names the one the routing does not serve: tenant routing -> the sealed global object (`sealedStore`); global routing -> the tenant object (`tenantStore`), but only when the global object has a migration run for the tenant (it answers a system-role `POST rights/targets {tenant}` with `{ tenantCopy }`), so a deployment that never migrated opens no tenant object. If that question fails, the answer says the other object was not reached (`tenantStoreErased: false`, `tenantStoreReason: TENANT_STORE_UNKNOWN`); it is never silently skipped.
- F4, the copy window: in global routing, once the copy started (copied, verified or mismatch), `/api/me/erase` also goes to the tenant object with the same verified identity; the answer carries `tenantStore` and `tenantStoreErased`. Re-verification is not marked: both objects run the same erasure but with different random tokens, so a digest comparison would report a mismatch that is not a defect, and `tenant-migration.js` is not edited here. The fan-out alone closes the hole: the erased person's rows are gone from both objects before and after the routing switch. Dependency to know: a `restart` of the copy after an erase would copy global's (already erased) rows over the tenant's.
- F5, faithful report: `sealedStoreErased` (or `tenantStoreErased`) is true only when that object returned `erased` with `pendingReview` empty, no `auditPending` and no `auditRefused`. The object's own answer rides along: `sealedStore: { erased, at, counts, pendingReview, auditPending, auditRefused, note? }`. A failure is `sealedStoreErased: false` plus `sealedStoreReason` (`OTHER_STORE_UNREACHABLE | OTHER_STORE_RATE_LIMITED | OTHER_STORE_ERROR`). Top-level `erased` stays false and `complete` false.
- F5, holds: `GET /api/library/erasure-holds` returns the object's own `items` plus `sealedStore: { source: 'sealedStore', items }` (or `tenantStore` in global routing), from the same admin-of-this-tenant check. `POST .../erasure-holds/<id>/resolve` that is a 404 in the routed object is tried on the other object (ids are random per object); a plain user is refused 403 by both; another tenant's admin sees none of it (holds are tenant-scoped in each object).
- F6, deletes: `POST /api/library/privacy/delete` and `POST /api/library/profile/delete` go to the other object too after the routed one succeeded, answers labelled `sealedStore` / `tenantStore: { ok, ...that object's body }` or `{ ok: false, status, reason }`. A failure of the routed object returns its error unchanged and the other is not touched (nothing was deleted anywhere, the person retries).
- The frozen (sealed) object stays read-only, with delete-only exemptions added to the gate in `library-routes.js`: privacy delete, profile delete, an erasure-hold resolve, and the system routes `rights/targets` and `rights/retention`. A story or profile write is still refused (tested).
- F6, retention: decision: allow a delete-only job on the frozen object and let the cron start it. New maintenance job `sealed-retention` (`frozenOk: true`, not in ORDER): for each tenant that has stories or a migration run in the object, in id order, it runs the existing `retention` sweep (slices, cursor `{t, cur, c}`). The cron in tenant routing (enforced) posts `rights/retention` to the global object after the registry walk, skipped under ATLAS_READ_ONLY. It never runs the stale scan, outreach, profile dailies or vector sync on the sealed object (tested: the only jobs that ran are `tenant-migration`, `sealed-retention`, `chain-verify`). Not covered: consent receipts (no tenant column; only the blank sandbox sweeps them, as before) and tenants whose rows are in tables the sweep does not read; the retention periods are still DPO proposals.
- F10: `/api/me/export` and `/api/me/erase` decide the routing first; a bad `LIBRARY_ROUTING` is the same JSON 503 `{ error, code: 'LIBRARY_ROUTING' }` that `libraryFetch` gives, before any allowance is spent.
- Cost: every erase and every subject delete in global routing now makes one extra internal call (`rights/targets`) to the global object; in tenant routing the extra call is the existing one to the sealed object.
- UNVERIFIED: a real Durable Object (all of this is tested with real Library objects behind a fake namespace); the alarm path of `sealed-retention` (Node tests drain it in the same call, as for the other jobs); the volume of a sweep over a large sealed object.
