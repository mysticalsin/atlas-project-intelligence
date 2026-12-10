# ATL-101 Checkpointed audit verification

Date: 2026-12-09. Plan: `handoff/SCALE_PLAN_100K.md` sections 2.1, 2.4, 5.3 and 8.

## Policy change and approval

Before: every audited write verified the whole audit chain twice (once before the body, once after it). At 100,000 audit rows one upsert took 3.4 s of CPU in the plan's measurement, and the write ceiling of one Durable Object fell below peak demand at about 55,000 rows.

After: **every write verifies the tail since the last checkpoint; the whole chain is verified nightly and its head witnessed outside the database (security log). Saves stop once tampering is detected.**

Approved by Tony in chat on 2026-12-09: "every write verifies the whole chain" becomes "every write verifies the tail since the last checkpoint; the whole chain is verified nightly and its head witnessed outside the database (security log). Saves stop once tampering is detected." Vera reviews.

`docs/state-machines.md` has no row for the audit chain, so nothing was changed there.

## What a write checks now (all by key, a handful of rows)

`verifyTail` in `deploy/cloudflare-edge/src/audit-chain.js`, before the write body and again after it:

1. The checkpoint row's MAC (HMAC over every column and the Durable Object id). An edit, a forged row or a replayed copy with a changed column fails it.
2. The row at `seq`: it exists (else `TRUNCATED`), its hash equals the checkpoint `head` (else `ANCHOR_MOVED`), and its own hash and commit recompute.
3. The chain-start: exactly one signed start, prev is genesis, no signed row before it (else `TAMPERED`). `n` equals `seq - start seq + 1`, `verified_through <= seq`.
4. The `audit_anchor` row (kept for compatibility) equals the checkpoint `n` and `head`.
5. Every row after the checkpoint is linked, hashed and committed. At the start of a write there must be none: a checkpoint behind the tail is a rolled-back checkpoint (`ANCHOR_MOVED`). After the body, the rows the body appended are that tail.
6. The nightly state: once `damaged`, every audited write returns 409 `CHAIN_DAMAGED`.

Then the checkpoint and the anchor move to the new tail in the same transaction. A database with no checkpoint (built before this change, or the row was deleted) is rebuilt by one full walk with the old anchor check. A deleted checkpoint therefore never skips a check.

Still refused at the next write, each with a test in `test/audit-checkpoint.test.js`: truncation (tail row deleted, several deleted and padded), a tampered tail row, a tampered checkpoint row (every column), a rolled-back or rolled-forward checkpoint, a moved anchor, a chain-start mismatch (relinked first row, planted signed row before the start, start deleted).

## What waits for the nightly verification (the policy change)

An edit, deletion or reorder of a row that is **neither the checkpoint row nor after it** is not seen by a write. It is found by the nightly full walk (`verifyNightly`, `Library.dailyChain`): 50,000 rows a slice, each slice its own transaction, a stored cursor (`scan_*` columns of the checkpoint row, in the MAC) so a restart resumes. Window: at most one day, plus the time to finish a long run.

On any failure the nightly job stores `state = 'damaged'` with the reason and the row. Every later audited write returns 409 `CHAIN_DAMAGED`. Consent receipts still record on a damaged chain without an audit line, as before. `GET /api/library/admin/chain` (admin) and the system `POST /api/library/verify-chain` response report where (`brokenSeq`, `damaged`).

Witness: every slice that passes is logged as `audit_chain_witness` with `{tenant, n, head}`: the tenant as a 16 hex hash (never the id), `n` a number, `head` the first 32 hex characters of the hash. Numbers and hashes only. Rewriting old rows and the in-database checkpoint is therefore detectable against the log.

## Decisions I took inside the approval (Vera and Tony can overturn)

- **Recovery.** A clean complete nightly pass clears a `damaged` state it set earlier and re-anchors (event reason `CHAIN_RECOVERED`). There is no operator route. Reason: a flag that cannot clear is a permanent outage for a false positive, and a full clean walk means the rows verify. Restoring an old row text is equivalent to there being no tamper. The alternative (sticky until a restore, ATL-112) is a one-line change in `verifyNightly`.
- **Witness frequency.** The plan says every slice and every checkpoint move. I log every nightly slice only. One log line per write at 0.5 to 2.5 writes/s is 40,000 to 216,000 lines a day. The checkpoint `n` and `head` are in the database after each write.
- **Table placement.** `audit_checkpoint` is created and written by `audit-chain.js` like `audit_anchor`, not through the schema allowlist: it is in `GUARDED_TABLES` and `AUDIT_TABLES`, `schemaAllowed` refuses it by name, and it is not in `KNOWN_TABLES`. Adding it to `KNOWN_TABLES` would let the schema door create the guarded table. No DROP anywhere.
- **Cursor integrity.** The cursor is in the MAC. A resume also checks that the row at the cursor still has the stored hash. A row behind the cursor edited between two slices of one run is found by the next run.
- **`get` audit lines.** `verified` when `seq <= verified_through` or at or after the checkpoint row; otherwise `pending: true` (UI word "Pending verification"). `unverified: true` is unchanged and means a failed check or a legacy line. A freshly written history shows pending lines until the nightly run covers them.
- **The one-time walk.** The first write after upgrading an existing database runs one full walk (the old cost) to build the checkpoint.

## Amended assertions (existing tests)

| Test | Change | Reason |
|---|---|---|
| `test/write-checkpoint.test.js` "a failed checkpoint leaves no row" | the injected tamper now edits the hash of the checkpoint row (`MAX(seq) - 1` at the moment of the append) instead of the chain-start row | an old row is now covered by the nightly verification; the checkpoint row is what a write verifies. The assertions (409, no business row, no audit row left) are unchanged |
| `tests/audit_marker_browser.py` "a verified history has no marker" | now "a fresh history has no Unverified or Legacy marker"; new cases for the `pending` marker | lines written since the last nightly pass show "Pending verification". Not run here (Chromium cannot launch in this sandbox); it compiles |

`test/page-guard.test.js` tests 389 and 395 fail on a clean checkout of `e3fbe36` (the committed page differed from a fresh build). They pass after this ticket's page rebuild.

## Measured (this machine, `dev/library-bench.mjs`, in-memory SQLite, native hashing in both columns)

| Audit rows | upsert before | upsert after | get before | get after | scanStale before | scanStale after |
|---|---|---|---|---|---|---|
| 20,000 | 147.8 ms | 1.5 ms | 82.9 ms | 7.6 ms | 15,367 ms | 87.7 ms |
| 100,000 | 815.2 ms | 2.7 ms | 400.6 ms | 12.1 ms | 111,192 ms | 123.5 ms |
| 300,000 (after only) | n/a | 2.0 ms | n/a | 12.0 ms | n/a | 125.9 ms |

Audit rows read by one upsert at 100,000 rows: 200,017 before, under 10 after (`test/audit-checkpoint.test.js` test 1).

## Not done here

- Moving the nightly job into Durable Object alarms with one slice each is ATL-105. Today `dailyChain` runs up to 20 slices (1,000,000 rows) per cron call and resumes the next day.
- `rewriteRows` still reads the whole audit table to find rows by predicate. That is ATL-106.
- No staging run. The first write on a large production database pays one full walk.
