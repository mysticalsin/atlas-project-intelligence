# ATL-114: two per-request whole-library costs removed

Status: built and locally verified on `day1/atl-00-03-05-foundations` lineage (from `1fddc36`). Not deployed. No provider or Cloudflare resource was touched.

## A. The client-name matcher no longer reads every story

**Problem.** `scrub.js` `compiled(lib)` ran `SELECT data FROM refs` and parsed every story to build the matcher behind recommend, ask, bid match, index (duplicate check) and review. Any story write invalidated it, so the first such call after a write read every story: 50,167 rows and 613 ms at 50k stories (ATL-104, `dev/scale-bench.mjs`).

**Semantics kept exactly.** The matcher is global (not tenant-scoped) today, so the new table is global too. Same inputs: `norm(client.name)` if length >= 2; `norm(client.contact)` and its `contactLead`, each if length >= 2; every `refs` row, merged rows included (an erased row holds a tombstone, so it contributes nothing). Same sort (longest first, then `localeCompare`) and the same `nameMatcher` calls. The old scan is kept as `scanNames` in `scrub.js`: it is the test oracle and the answer while the table is incomplete.

**Design.** `src/client-names.js` (new module; library.js has only hook lines).
- `ref_names (id, names)`: the (kind, name) pairs one story contributes.
- `client_names (kind, name, n)`: one row per distinct name with the number of stories carrying it; a row exists only while n > 0. Editing or erasing the last story that carries a name removes the name.
- `Library.reindex(id)` already runs on every write that changes story data (`commitRevision`, setState, merge, `eraseRefContent`, the subject-rights scrub), inside that write's transaction or the `ref-index` door. It now ends with `cn.record(this, id)`. No edit to `subject-rights.js` was needed: erasure reaches the table through `reindex`.
- `names_ver` (in `ref_index_state`) changes only when the SET of distinct names changes. `compiled()` reads one row to learn that; it rebuilds the in-memory matcher from `client_names` only when the version moved. A revision that leaves the names alone costs the matcher nothing.
- Backfill: `names_complete` and `names_cursor` flags. A new, empty database is marked complete when the tables are created. An older database is read the old way (the scan) until `Library.backfillNames(limit)` (default 500 stories per chunk, resumable, atomic per chunk, inside the `ref-index` housekeeping door) has covered every story. `compiled()` runs one chunk per call while incomplete. `record` is idempotent, so a live write and the backfill can interleave.
- Door and schema: the five statements are added to the `ref-index` housekeeping list (appended; the existing indexes are unchanged) and the two tables to `KNOWN_TABLES`.

**Cost.** `record` is 1 read of `ref_names` per story write, plus 1 read and 2 to 4 writes only when the story's names changed. Upsert at 10k and 50k: 38 -> 44 statements, 25 -> 28 rows.

**Known limit.** The matcher is still compiled over every distinct name, so a very large library of mostly unique contact names rebuilds a large matcher when a new name appears. That compile is in memory and no longer reads or parses stories. An incremental `nameMatcher` is not built here (it would change `name-match.js`); it is the next step if a measurement asks for it.

**Raw writes.** Anything that writes `refs.data` without `reindex` (only test and bench seeding does) must call `reindexAll()`; the old code noticed such writes through a row-count signature, the table does not.

## B. The SQL text guard is cached

**Problem.** `Library.exec` ran about twenty regex and tokeniser checks on every statement (ATL-81 Go load profile: about 15% of CPU).

**Change.** The checks moved, unchanged, into `guardOf(sql, kind, reason, migration, sqlHandle)`, which returns the verdict as data `{ refuse, mutating, pre, post, receipt }`. `exec` caches that per (door, statement) in a per-instance Map (the SQL handle's `statementTail` is part of the input, so the cache is per handle), at most 2,000 entries, cleared when full; statements over 4,096 characters are not cached; a throw inside `guardOf` is never cached. The door is `kind`, plus `reason` for housekeeping and the migration text for `registered`. The one input that is not a function of the statement, whether a write is open, is read live on every call, and the refusal order is the old one (refuse, then pre, then open, then post).

**Not weakened.** Same refusals with the same code and message for every statement and door. Tests: `test/sql-guard-cache.test.js` compares cached and uncached verdicts over every SQL string literal in `src/*.js` and in the `write-*.test.js` guard tests (about 7 doors each, first and second call), plus a refused statement staying refused 100 times, the open-write check read live, and the 2,000 bound. All existing guard tests (`write-*.test.js`) pass unchanged.

## Measured

`dev/exec-bench.mjs` (ns per `lib.exec`, constant statement, 100k calls, SQLite included): see BUILD_STATUS. `dev/scale-bench.mjs` with `VEC=1 DIM=4 OPS=upsert,recommend,afterWrite` (new op `afterWrite`: a story write, then the first recommend and the first duplicate check after it).

| | 10k before | 10k after | 50k before | 50k after |
|---|---|---|---|---|
| recommend after a write: rows / ms | 10,148 / 255 | 158 / 18 | 50,148 / 790 | 158 / 37 |
| duplicate check after a write: rows / ms | 10,066 / 121 | 62 / 8 | 50,066 / 424 | 62 / 27 |
| recommend cold (first call): rows / ms | 10,167 / 234 | 180 / 31 | 50,167 / 999 | 180 / 50 |

(Row counts are the cause; ms is one run on a laptop and includes the fake Vectorize's brute-force scan, 2 to 16 ms, which is not Vectorize latency.)

## Budgets

`test/scale-budget.test.js` has two new cold-after-write budgets (recommend, duplicate check, vectors on): rows read at 2,000 stories must not exceed rows at 200 plus the slack. They failed on `1fddc36` (350 -> 2,150 and 241 -> 2,041) and pass now. The existing budgets still warm the matcher first, as they say.

## Rollback

Revert the commit. The two tables and the flags are derived and ignored by the old code; nothing in `refs` changed.
