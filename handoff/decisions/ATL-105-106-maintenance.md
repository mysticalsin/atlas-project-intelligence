# ATL-105 and ATL-106: maintenance in small resumable batches, bounded erasure, DSAR and retention

Status: built locally, 2026-12-09, branch `worktree-agent-aaefd8c34f36de2ab` (from `1a4a777`). Not deployed. No provider or Cloudflare resource was called.
Plan: `handoff/SCALE_PLAN_100K.md`. Measured problem (ATL-101 report): at 300,000 audit rows the retention sweep took 21.6 s and is O(N); the Workers limit is 30 s CPU per invocation and the cron route ran every job on the one global LibraryStore.

## ATL-105 What changed

**Job table.** `maintenance_jobs` (`name`, `cursor`, `next_at`, `last_ok`, `last_error`, `runs`, plus `scope`, the verified tenant the cron runs for). Written only through the new `maintenance` housekeeping door (five exact statements). Rows hold names, row positions, times and error codes, never story or person content.

**Runner.** `src/maintenance.js` is pure (no `cloudflare:workers`), so Node tests drive it with a plain `Library` and a fake storage. `LibraryStore.alarm()` in `worker.js` is a one-line wrapper around `alarm()`.

| Job | One slice | Cursor |
|---|---|---|
| `chain-verify` | `dailyChain({slice: budget.rows, maxSlices: 1})`, witnesses to the security log | the checkpoint row's own `scan_*` cursor (ATL-101) |
| `scan-stale` | `scanStaleSlice`: up to `budget.rows` units (a row read costs 1, an audited invitation 10) | `(next_review, id)` keyset on the new index `refs_next_review` |
| `outreach-daily` | whole job (not row-sliced) | none |
| `profile-daily` | whole job (not row-sliced) | none |
| `retention` | see ATL-106 | see ATL-106 |
| `consent-retention` | see ATL-106 | see ATL-106 |

Per alarm each due job gets one slice. `ATLAS_MAINT_ROWS` (default 2,000) caps rows per job per alarm, `ATLAS_MAINT_MS` (default 200) stops the alarm from starting another job once it has run twice that long, `ATLAS_MAINT_GAP_MS` (default 1,000) is the wait before an unfinished job's next slice. A finished job waits 24 hours. The alarm is set again for the earliest `next_at`, never sooner than the gap away, and `alarm()` never throws: a step error is stored as a code in `last_error` (never the message), the cursor stays, the job backs off 5 minutes (1 hour on a 409, for example a damaged chain).

**Cron.** `scheduled()` still posts `/api/library/scan-stale` (or `verify-chain` in read-only mode). With a Durable Object storage that has `getAlarm`/`setAlarm`, both routes now only create the job rows if missing and make sure an alarm is pending (`ensureAlarm`: set when none is pending or the pending one is later than needed, otherwise nothing; idempotent). They return `{queued: true, jobs}`. Without alarm support (Node tests, `dev/local-edge.mjs`) the same jobs are drained to completion inside the call and the old response shape is kept.

**At-least-once.** A slice and its cursor write are two commits (a nested transaction is not possible: `recorded()` opens its own). A crash between them repeats the slice, so every step is idempotent (the invitation lookup, tombstoning and deletes already are). Tested by killing the cursor write mid-job.

### Security change: chain damage is sticky

Before: a clean full nightly pass cleared `damaged` (event `CHAIN_RECOVERED`, ATL-101 deviation 1). Now:

| State (`audit_checkpoint.state`) | Writes | How it is entered | How it is left |
|---|---|---|---|
| `''` ok | allowed | start, or acknowledged | a failed check goes to `damaged` |
| `damaged` | 409 `CHAIN_DAMAGED` | any failed check in a nightly slice | a later complete pass that verifies clean goes to `clean_pending_ack`; a failed pass stays `damaged` |
| `clean_pending_ack` | 409 `CHAIN_DAMAGED` | a clean full pass while damaged | `POST /api/library/admin/chain/acknowledge` goes to `''`; a failed pass goes back to `damaged` |

A clean pass after damage reports reason `CHAIN_CLEAN_ACK_REQUIRED` ("verifies clean; acknowledgement required"). `POST /api/library/admin/chain/acknowledge` needs the admin role (403 otherwise) and, like every write through the Worker, the CSRF token and same origin (the Worker refuses it before it reaches the LibraryStore). Body `{reason}` is required (400 if blank, kept to 200 characters). It is refused with 409 `ACK_NOT_VERIFIED` until a clean full pass has run since the damage, and with 409 `ACK_NOT_DAMAGED` on a healthy chain. The flag clears and one audit line (`chain acknowledged`, actor = the admin, detail = the reason) is written in one transaction, so a refused line leaves the flag set. The security log gets one `audit_chain_ok` line with reason `CHAIN_ACKNOWLEDGED`, `n` (the damaged row), `head` (16 hex): numbers and hashes only, never the reason text or the person. `GET /api/library/admin/chain` shows `state: 'damaged'` with `ack: 'not_verified' | 'required'`.

Decision inside the instruction: acknowledging requires a clean pass first (the instruction says a clean pass "only reports" and an admin acknowledges; it does not say an admin may acknowledge an unverified chain). An admin cannot start a pass; the next nightly slice does. If Tony wants an override for a chain that cannot be repaired, that is a separate decision (it would be a restore, ATL-112).

## Deviations and residual risk (ATL-105)

- `outreach-daily` and `profile-daily` are moved onto the alarm but not row-sliced. `profile.daily` reads `profiles` whole (`SELECT rowid, tenant, seen_at FROM profiles`) and `outreach.daily` reads the staffing window; both are small tables today (people, not stories). Slicing them is not in this change.
- The runner is untested against a real Durable Object alarm (only `node:sqlite` and a fake storage). Unverified on workerd: `setAlarm` semantics when called inside `alarm()`, and that `getAlarm()` returns null while the handler runs.
- Reading `audit` for a slice is now a literal `LIMIT n` with `n` the rows still to check (was always 500), so a 50-row slice reads 50 rows.

## ATL-106 What changed

Erasure, the retention sweep and the DSAR export no longer read whole tables. Numbers are in the bench section below; the guards are `deploy/cloudflare-edge/test/bounded-erasure.test.js`.

- **Erasure of one subject touches that subject's rows by index.** New indexes: `audit_actor_lc` (on `lower(actor)`), `revisions_author`, `invitations_email_lc`, `invitations_source_lc`, `refs_t_upd_asc`, `invitations_created`, `telemetry_persona`, `voice_runs_persona`. A new table `ref_people (email, id)` (kept by `reindex`, filled by the `ref-people` backfill job, flag `people` in `ref_index_state`) finds the stories where the person is listed or named, so other people's stories are no longer scanned. Until the flag is set (a database that has not backfilled yet) `eraseWithin` reads the stories the old way, and the result is the same. A test runs `EXPLAIN QUERY PLAN` on every statement of an erasure at 2,000 stories / 3,000 audit rows and fails on any `SCAN` of a table (the catalog, `pragma_table_info` and the audit tip lookup that stops at its first row are allowed).
- **Chain rewrites are bounded.** `rewriteRows` takes the row numbers and reads only those rows by primary key (it used to read the whole `audit` table). The audit part of an erasure is read in windows by `seq`: the first `auditInlineRows` rows (2,000) run inside the erase call; if the trail is longer the rest continues as the maintenance job `erase-audit:<token>`, which resumes from its cursor and deletes its own row when it is done. The call says so (`auditPending: true`). Until the job finishes, rows beyond the first window may still hold the address. That is a delay, not a skip, and it is reported.
- **Retention is sliced.** `sweep(lib, { budget, cursor })` runs the phases (drafts, withdrawn, confirmations, gaps, outreach, invitations, staffing, audit) in order; every phase reaches its rows by index (`refs_t_upd_asc`, the story primary key, `invitations_created`, `audit_id_seq`), pages by keyset, and deletes with `DELETE ... WHERE rowid IN (SELECT rowid ... LIMIT ?)`. A slice costs about `budget` rows however large the tables are. The audit phase keeps a watermark (`audit_swept|<tenant>` in `ref_index_state`): the seq through which every row was already older than the cutoff and handled, so a daily pass starts there and reads only the new tail. `sweep` without `budget` keeps the old one-shot behaviour and return shape. `sweepConsent` pages by subject.
- **DSAR export pages.** `exportMine(lib, user, key, { cursor, pageSize })`. Each list section returns at most `pageSize` rows (default and maximum 2,000) and the audit section reads windows of the trail (at most 20,000 rows a page). A result that fits one page has exactly the old shape. A longer one adds `nextCursor`; calling again with `?cursor=` returns `{ schema, exportedAt, subject, continued: true }` plus only the sections that still had rows. The old export cut each section at 2,000 rows without saying so; the paged one does not drop rows. Continuation pages have their own limiter bucket (`me-export-page`, 200 an hour) so paging a large export does not spend the 5 an hour of a new export. Pages are read one after another, not as one snapshot: a row written between two pages can appear or be missed.
- **Privacy guarantees kept.** The golden test (`bounded-golden.json`, produced by the baseline code at `1a4a777`) compares every table after an erasure and after a retention sweep with the one-shot results. A separate test erases a person who is listed on someone else's story and searches for the name afterwards: `ref_index`, `ref_terms`, `ref_tags` and `ref_people` hold nothing for it.

## Deviations and residual risk (ATL-106)

- While an `erase-audit:<token>` job runs, its cursor holds the erased addresses (lower-cased) so later slices can match them. The row is deleted when the job finishes. This is a short, bounded residue of the data being erased, in the same database. A backup taken in that window would hold it. Without this the job could not know whom to scrub.
- Each retention slice draws its own erasure token, so one person's audit rows swept in two different slices carry two different tombstones instead of one. This is less linkable, not more; no read path depends on the tombstone being shared.
- The first audit retention pass on a database with no watermark reads the trail from the start, in slices. Every later pass starts at the watermark.
- The `people` backfill makes erasure fast only once it has finished. On the 50k-story bench database the flag is set by the build (`reindexAll`); a deployed database fills it from the alarm.
- Not tested on a real Durable Object: only `node:sqlite` and fake storage, as in ATL-105.

## ATL-106 Bench (50,000 stories, 300,000 audit rows, one tenant, `node:sqlite` on disk)

`SQLITE_PATH=... S=50000 A=300000 P=1000 SINGLE=1 OPS=dsar,erase,retention node dev/scale-bench.mjs` (run from `deploy/cloudflare-edge`). The subject owns 3 stories and is the actor of about 7,500 audit rows. Before is commit `1a4a777` run in a copy of the tree; after is this branch. The before run shared the machine with a second bench, so treat its milliseconds as an upper bound; the statement counts are exact. This is `node:sqlite` in one process, not a Durable Object: it says how much work each call does, not what a Durable Object costs.

| Operation | Before | After |
|---|---|---|
| Retention sweep, whole pass | 1 call, 42.3 s, 95,334 statements | 173 slices of at most 2,000 units, worst slice 145 ms, 16.2 s and 374,763 statements in all |
| Erasure of one subject | 5.4 s, 7,642 statements, one call | 1.2 s, 15,754 statements (one primary-key read per audit row of the person), the rest of the audit scan continues as the `erase-audit` job (`pending: true`) |
| DSAR export | 2.2 s, 53 statements, cut silently at 2,003 rows (2,000 audit rows) | first page 0.4 s, 92 statements, `nextCursor` set; all 16 pages 2.7 s, worst page 177 ms, 5,006 rows |

The retention total went up in statements (each slice is its own bounded delete) and down in time; the point is the worst slice, 145 ms against 42 s, which is what a Durable Object alarm can afford. The erase statement count doubled because the rewrite reads only its own rows, one by one, instead of the whole `audit` table: 7,505 reads instead of 300,000 rows, which is where the time went. The actor rows were still done inside one call (about 7,500 here); the next section closes that.

## ATL-106 follow-up: the actor phase is sliced too (closes the open item above)

- **What changed.** `actorSlice` (`src/audit-scrub.js`) reads at most `rows` actor rows by the index `audit_actor_lc`, continuing at address number `i` after seq `after`. `pseudonymiseAudit` runs it first with the inline budget (`auditInlineRows`, 2,000): the actor rows and the first text window share that budget. If the person has more actor rows, the call returns `auditPending: true` and the job `erase-audit:<token>` carries `actor: { i, after }` in its cursor. Each alarm slice does `budget.rows` (`ATLAS_MAINT_ROWS`) actor rows, rewrites them, advances the cursor, and when the actor phase is done drops `actor` and goes on with the text windows as before. A cursor without `actor` (a job queued by the earlier code) starts at the text windows, which is what it did.
- **Same result.** Every actor row of the subject is tombstoned exactly as before (same tenant and story rule, `allowedIds`); the rows go through the same `rewrite` and `rewriteRows`, which keeps the keyed hash, `prev_hash` and `commit` and stores the proof, so the chain verifies after every slice. Test `test/erasure-actor-slices.test.js`: 6,000 actor rows, slice 500; the table after the job equals the table after an unsliced erasure (the `audit erasure` log lines are left out of the comparison: they count rewrite chunks, so they depend on the slice size); the chain verifies after each slice; the DSAR export after the erasure has no audit rows; another person's rows are untouched.
- **Crash safety.** A slice is one transaction for its rewrite, and the cursor is saved afterwards. A crash before the rewrite changes nothing; a crash after it and before the cursor save repeats the slice, and the rewritten rows have left the index (their actor is now the tombstone), so the repeat only finds what is left. The result is the same. Both crashes are simulated in the test. A second erasure request while one is pending queues its own job under its own token and finishes cleanly.
- **Measured** (`SQLITE_PATH=... S=50000 A=300000 P=1000 SINGLE=1 SUBJ_ROWS=50000 OPS=erase node dev/scale-bench.mjs`, from `deploy/cloudflare-edge`; `SUBJ_ROWS` is a new bench parameter that makes the subject the actor of about that many rows, here 50,000 of 300,000; `eraseJob` is a new op that drains the job one alarm slice at a time, `ERASE_BUDGET` rows each, default 2,000). `node:sqlite` on disk, one process, so work per call and not Durable Object cost.

| | Before (`37e0f5e`) | After |
|---|---|---|
| Erasure call, 50,000 actor rows | 3,840 ms, 114,883 statements, 207,207 rows read, 55,003 rows rewritten in the one call | 296 ms, 4,325 statements, 7,163 rows read, 2,000 rows rewritten, `pending: true` |
| Rest of the erasure (job) | 150 slices, worst 3 ms (text windows only) | 178 slices, worst slice 151 ms (4,365 statements), 3.3 s in all; 0 actor rows left at the end |
| Worst single call | 3,840 ms | 296 ms |

The total work is about the same (the sliced version pays a little more for the repeated queries); the worst call falls from 3.8 s to 0.3 s and no longer grows with the number of actor rows. The cost of a slice is the primary-key read and update per row (about two statements a row) plus one chain tail verification per 200 rows.
- **Residual risk.** The job row keeps the lower-cased addresses until the last slice, as before (and now for longer for a heavy actor: 25 alarm slices of 2,000 rows for 50,000 rows). Not run on a real Durable Object. Each `rewriteAudit` call still verifies the chain tail (`verifyTail`); that cost was not measured separately on a database with a very long unchecked tail.
