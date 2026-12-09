# ATL-104 Story embeddings in Cloudflare Vectorize

Date: 2026-12-09. Plan: `handoff/SCALE_PLAN_100K.md` sections 2 and 8 (ATL-104). Approval: Tony approved Vectorize in chat on 2026-12-09 ("Approve Vectorize"). This is a new binding and a new data location (same Cloudflare account); see `docs/privacy/PROCESSORS.md`.

Status: implemented and locally verified against an in-memory fake. **Provider verified: no.** No Cloudflare resource was created and no provider was called. The binding is commented out in `deploy/cloudflare-edge/wrangler.jsonc` on purpose (a deploy fails when the index does not exist). Deploy steps for Tony are at the end.

## What changed

Before: `recommend`, `index` (duplicate check), `ask` and bid `match` read every story of the tenant from SQLite (`visibleRows`, or the `others` query in `index`), JSON-parsed every embedding (about 19 KB of text per story at 1024 numbers) and computed cosine in JavaScript. `insights` read every visible story to keep the newest 60 published ones. At 50,000 to 100,000 stories these pass the 30 s CPU limit (plan section 2.1).

After, when the `VECTORS` binding exists **and** the tenant's backfill is complete:

| Read | Candidates | Then |
|---|---|---|
| `recommend`, `ask`, bid `match` | Vectorize topK 100 in the tenant namespace, plus every story this tenant wrote in the last 2 minutes (at most 200) | Rows are re-read from SQLite (`id IN json_each(?)`, same tenant), pass `access()`, then the existing scoring and ranking run on those rows |
| `index` (duplicate check) | Vectorize topK 20, plus the last 2 minutes, plus the stories with the same project id (new index `refs_t_project`) | Same duplicate rules and reciprocal flags as before |
| `insights` | Not a similarity search. The newest 60 visible published stories, read in pages of 100 by the existing `(tenant, status, updated_at, id)` index | Same set and order as the scan (test oracle). Needs no Vectorize |

Without the binding, with a tenant that is not ready, or when a Vectorize call fails, every read uses the old SQLite scan, which stays in the code and is the test oracle (`recentPublished(user, n, { scan: true })`, `lib.vectors = null`).

## Rules that keep it safe

1. **Vectorize is a candidate generator only.** It returns ids. Each id is read again from SQLite, must be in the reader's tenant (`lower(COALESCE(tenant,'')) = ?` in the read itself) and must pass `Library.access()`. A poisoned or stale Vectorize result can never widen access (tests b and c). The status and the published flag are never trusted for access; they are used only for the bid-match filter (`published: true`) and the row is checked again.
2. **No sensitive data in Vectorize.** Per vector: the id, the embedding, and metadata `{ status, published }`. No title, client name, text or email.
3. **Namespace = hash of the tenant id**: `'t' + sha256('atlas-vector-namespace|' + tenant).slice(0, 40)` (41 bytes, limit 64). Never the raw tenant. Status output shows only this hash. Tenants without a verified id (blank column, tenantless sandbox) never use Vectorize and are never written to it.
4. **Vector id = story id** when it is 1 to 64 URL-safe characters (the generated ids are 32 hex). Otherwise `'h' + sha256('atlas-vector-id|' + id).slice(0, 48)` with the mapping stored in `vector_ids`.
5. **Dimensions = the embedding model.** `EMBED_MODEL` is `@cf/baai/bge-m3` (wrangler.jsonc and `workersAI().embed` in `src/app.js`): **1024** dimensions, cosine. The Library is given `vectorDimensions` (default 1024, override with the var `EMBED_DIMENSIONS` if the model changes). A vector of any other length is dead-lettered, never sent.
6. **Honest short lists.** Vectorize proposes at most 100 stories and `access()` removes what the reader may not see. If fewer than `limit` results remain, `recommend` says `Only N of the M most similar references are visible to you; no others were added.` There is no padding.

## Write path (outbox, same transaction)

`vector_outbox (seq, id UNIQUE, tenant, op upsert|delete, attempts, next_at, dead, enqueued_at)`: one row per story, the latest op wins (a new write replaces the row and takes a new `seq`).

`touchVector(id, op)` runs **inside the same `recorded` transaction** as the story write, next to `reindex`:

- `commitRevision` (create and revise): upsert. A revision clears the stored embedding, so the drain skips it until `index()` writes the new embedding and queues the upsert again.
- `setState` (review, validate, withdraw, reinstate, publish): upsert, so the `status` and `published` metadata follow.
- `merge`: delete for the merged story, upsert for the keeper.
- `index()` (new embedding stored): upsert.
- Erasure (`eraseRefContent`, used by subject erasure, retention and DPO hold resolution): **delete**. A story held for the DPO (withdrawn, pending review) also leaves the index. Scrubbing a person from *other* people's stories queues an upsert.

Vectorize is never called inside a transaction. A forced failure after the write leaves neither the story change nor the outbox row (test d).

**Drain** (`vectorDrain`, bounded by `limit` <= 1000, default 500): reads due rows, builds one `upsert` (all namespaces in one call) and one `deleteByIds`, deletes finished rows by `seq` (a row replaced meanwhile is kept), and on failure sets `attempts + 1` and `next_at` = now + 30 s x 2^(attempts-1), capped at 1 hour. After **8** failed attempts the row is dead-lettered (`dead = 1`): kept, counted in `GET /api/library/admin/vectors`, never retried, and the tenant is not marked ready while it exists. A story with an unusable embedding is dead-lettered at once and does not block its batch. A story that was merged or erased between the write and the drain becomes a delete.

Who calls the drain:
- `index()` and every successful non-GET library route call `wakeVectors()` after the commit. It hands one bounded run (`vectorRun`: up to 10 slices or 10 s) to `ctx.waitUntil`, one at a time. The response never waits for Vectorize.
- The daily cron (`scheduled()` in `src/app.js`) posts `POST /api/library/vector-slice` (system role) when `env.VECTORS` exists.
- **ATL-105's alarm** should call `lib.vectorRun()` (or `lib.vectorSlice()` once per alarm). That is one line; it was not added because the alarm entry does not exist at this commit.

## Read path and eventual consistency

Vectorize writes become queryable after a median under 30 s and a p99 under 2 minutes. Every Vectorize read therefore unions the stories this tenant wrote in the last `RECENT_MS` = 2 minutes (read by the `updated_at` index, capped at 200). A story saved a moment ago is visible to its author before Vectorize can return it, and it is still access-filtered (test: a draft stays private while it waits). Stories without an embedding yet are scored lexically, as in the scan.

Known differences from the scan, all small and bounded:
- Ranking is over the 100 nearest stories (plus recent ones), not over every story. The industry and win-history boosts are applied to those rows only, so a boost can no longer lift a story that is outside the 100 nearest. Equal scores may order differently (tests compare ids and scores for seeded data with fewer than 100 stories per tenant, where the sets are identical).
- A story with no embedding (legacy data that was never indexed) is lexical-only on the scan and absent from Vectorize candidates until `index()` embeds it.
- The duplicate check writes the reciprocal flag only on the neighbours it read. The scan wrote it on every story above 0.9; both keep the 10 strongest on the story itself.
- A project id that differs only by non-ASCII case is matched by the JavaScript rule after SQLite `lower()` (ASCII only) narrows it.
- A question that **names a library client** is a filter over the reader's own stories of that client, which the 100 nearest may not contain, so `ask` reads the scan for it (unchanged cost).
- Any tenant that still has a story with a blank tenant column reads the scan (access() judges those from the tenant in the story state, which only a scan reads).

## Backfill

`vector_backfill (tenant, cursor, ready, ready_at)`. `backfillSlice(limit)` (default 500, cap 1000): first call discovers the verified tenants in `refs`; each call then takes the first tenant that is not ready and walks its stories **newest first** by the `(updated_at, id)` index from the stored cursor, queueing an upsert for each story that has an embedding, in one transaction with the cursor update. The cursor survives eviction (test h). A tenant becomes `ready` only when its whole backfill is queued **and its outbox is empty** (everything pushed, nothing dead). New tenants and new writes are queued by their own writes. After `ready`, the last pushed (oldest) stories may take up to 2 minutes to be queryable; they are the least recent ones.

## Storage and the embedding column

The `embedding` column in `refs` is **kept**: it is the fallback, the backfill source, the scoring input for the candidate rows, and the dedupe input. It is about 19 KB of JSON per story, about 1.9 GB at 100,000 stories (plan section 2.1).

It can be dropped when all of these hold: (1) Vectorize has been the read path in production for 30 days with `vector_query_failed` at zero; (2) scoring takes the Vectorize `score` for candidates instead of recomputing cosine from the column (a small change in `recommend`, `ask`, `match` and `index`, not made here because the scan oracle needs the column); (3) the scan fallback is retired, or a re-embed job exists to rebuild a tenant's vectors from story text; (4) Tony approves, because the column is the only copy of the vector outside Vectorize. Until then it stays.

## Limits used (Cloudflare docs, checked 2026-12-09; not re-verified in this build, no docs tool)

1536 dimensions float32 maximum; vector id <= 64 bytes; metadata <= 10 KiB; up to 10 metadata indexes; string filters see the first 64 bytes; namespaces <= 64 bytes, 50,000 per index on Workers Paid; the namespace filter is applied before the search; topK <= 100 (50 with metadata or values); upsert batch <= 1000 from a Worker; 20 million vectors per index. The fake (`test/fake-vectorize.js`) enforces these. Size: 200,000 stories is 200,000 vectors (1 % of the 20 million per-index limit) and about 205 million stored dimension values at 1024 dimensions. The Vectorize storage and query allowance and price for that volume were not checked (no docs tool, no account access in this build): check them before the backfill.

**Unverified assumptions** (check in staging): (a) `deleteByIds` takes ids without a namespace, so ids are assumed unique per index (story ids are globally unique); (b) the metadata filter `{ published: true }` needs a boolean metadata index created **before** the first insert, and a filter on a property with no index returns nothing; (c) the exact `wrangler vectorize create-metadata-index` flags below; (d) a 500-vector upsert of 1024 floats (about 10 MB of JSON) is accepted from a Durable Object (lower `limit` if not); (e) `json_each` inside `IN (...)` and the partial expression index `refs_t_project` on a real Durable Object SQLite (tested only on `node:sqlite`, as for ATL-103).

## Measured (local, `dev/scale-bench.mjs`, 128-dimension embeddings, one tenant, file-backed `node:sqlite`)

Command: `SQLITE_PATH=<file> S=<n> A=3000 P=200 DIM=128 SINGLE=1 VEC=<0|1> OPS=verify,upsert,recommend,index,insights node dev/scale-bench.mjs`. `VEC=0` is the scan path (what runs without the binding), `VEC=1` is the fake Vectorize after a complete backfill. **The fake is a JavaScript brute-force scan with no network: its time is `fakeMs` and says nothing about Vectorize latency. Read `rows`, `sql` and the other milliseconds (SQLite and JavaScript side only).** 128 dimensions understate the scan's JSON parsing cost; production stories carry 1024.

| Operation | Stories | Scan: rows, ms | Vectorize path: rows, ms (of which fake) |
|---|---|---|---|
| recommend, masking cache warm | 10,000 | 10,040 rows, 1,205 ms | 142 rows, 54 ms (6) |
| recommend, masking cache warm | 50,000 | 50,040 rows, 6,787 ms | 142 rows, 240 ms (38) |
| recommend, right after a write (cold masking cache) | 50,000 | 100,065 rows, 7,782 ms | 50,167 rows, 613 ms (44) |
| index (duplicate check) | 10,000 | 10,026 rows, 284 ms | 55 rows, 15 ms (6) |
| index (duplicate check) | 50,000 | 50,026 rows, 1,579 ms | 55 rows, 67 ms (38) |
| insights (newest 60 published) | 10,000 and 50,000 | not run on the old code in the bench (the paged read is on in both modes); budget test before the change: 448 rows at 200 stories, 3,868 rows at 2,000 | 181 rows at both sizes |

Backfill of 50,000 stories: 101 slices of 500, 11 s of SQLite and JavaScript time in total (about 110 ms a slice, fake push included).

The cold line is finding 1 below: the first `recommend` after any story write still reads every story for the masking cache. Budget tests (`test/scale-budget.test.js`, 200 vs 2,000 stories, counts not milliseconds) fail on the old code (recommend 426 to 3,846 rows, index 390 to 3,810, insights 448 to 3,868) and pass with the binding: rows read are bounded between the small and the large size.

## Findings outside this ticket

1. **The query-masking cache reads every story.** `pseudonymise` (called by `recommend`, `ask`, `match`, `index`, `review`) uses `compiled()` in `src/scrub.js`, which runs `SELECT data FROM refs` and parses every story to collect all client names and contacts, once per change of the `refs` table (signature `COUNT, MAX(updated_at), SUM(revision)`). After **any** story write the next such call rebuilds it from all rows, at any size. At rest the cost is one aggregate scan per call. This is not fixed here (`scrub.js` is not in this ticket and it masks other tenants' client names by design). **Until it is bounded, `recommend` right after a write is still O(stories) in CPU even with Vectorize.** The budget tests warm the cache first and say so. Suggested ticket: keep a `client_names` table maintained in the story write, like `ref_tags`.
2. `recommend` still writes one audit line per call (`recommendation`). The plan proposed a telemetry counter instead. With ATL-101 an audit append is O(1), so it was left alone.

## Rollback

Comment the `vectorize` line out of `wrangler.jsonc` and deploy. Every read returns to the SQLite scan, the outbox stops filling, and the `vector_*` tables stay inert (they are derived and can be dropped later). Optionally `npx wrangler vectorize delete atlas-stories` (Tony; deletes the index). Nothing else depends on Vectorize.

## Deploy steps for Tony (not run; staging first)

All from `deploy/cloudflare-edge/`. Confirm the flags with `npx wrangler vectorize --help`.

1. Check the account: `npx wrangler whoami` (local login 282a9ba2, production 294885a2; wrangler.jsonc has no `account_id`).
2. Create the index: `npx wrangler vectorize create atlas-stories --dimensions=1024 --metric=cosine`.
3. Create the metadata indexes **before any vector is written**: `npx wrangler vectorize create-metadata-index atlas-stories --property-name=published --type=boolean` and `npx wrangler vectorize create-metadata-index atlas-stories --property-name=status --type=string`.
4. In `wrangler.jsonc` add `"vectorize": [{ "binding": "VECTORS", "index_name": "atlas-stories" }],` (the commented line near `"ai"`). Run `./deploy.sh` (it runs the tests first).
5. Watch the backfill: `GET /api/library/admin/vectors` (admin only) lists per tenant hash `ready`, `queued` (none, partial, all), and the counts `pending` and `dead`. The first story write or the next cron starts it; each run does up to 10 slices of 500 stories. Until ATL-105's alarm calls `vectorRun`, a 100,000 story library backfills slowly (the cron is daily). Reads keep using the scan, with no change in behaviour, until a tenant shows `ready: true`.
6. `dead` must be 0 before a tenant counts as ready. A dead row is a story whose vector could not be pushed (wrong embedding size or 8 failed calls); read the Worker logs for `vector_drain` metrics.
7. Verify in staging: `recommend` for two tenants returns no other tenant's story; an erased test story disappears (`vectorize` delete count); compare `recommend` results with the binding commented out.
8. Rollback: see above.
