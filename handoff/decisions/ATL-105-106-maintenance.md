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
