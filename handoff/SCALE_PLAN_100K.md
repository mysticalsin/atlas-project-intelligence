# ATLAS scale plan: 100,000 users (edge app)

Requirement (Tony, 2026-12-09): real, scalable and solid, 100,000 users minimum.
Scope: `deploy/cloudflare-edge` (Worker, `Interview` DO per person, one global `LibraryStore` DO, Workers AI voice).
Baseline: branch `day1/atl-00-03-05-foundations`, HEAD `bbff3d1`. Ticket numbers shifted by 20 (ATL-100 to ATL-113) because ATL-81 to ATL-83 were taken by the Go load generator, the Rust kernels and the scoring backend. Planner output, read-only: no repo file was changed.
Supersedes `handoff/SCALE_PLAN.md` (12,000 consultants, Python gateway era) for the edge app only.

Labels used on every figure: **[V]** verified in current Cloudflare docs (page cited), **[M]** measured here, **[A]** assumed (replace with staging data), **[UNVERIFIED]** not found in docs.

Measurement conditions [M], 2026-12-09: macOS (Darwin) workstation (load average 15 to 18 from other agents during the runs), Node 22.22.3, `node:sqlite` through `test/sqlite.js` (the same harness the edge tests use), file-backed SQLite for the 10k to 100k story runs. Wall-clock ms. Same V8 as Workers, but not Cloudflare hardware: treat absolute numbers as within about 2x of production, and the *growth rate* as the finding. Scripts: `$TMPDIR/scale/deploy/cloudflare-edge/dev/scale-bench.mjs` (drives the real `Library`), `$TMPDIR/proto/target-bench.mjs` (target query shapes, not ATLAS code).

---

## 0. Verdict in five lines

1. **The library is the blocker, not voice or Workers.** Every audited write walks the whole audit chain twice in pure-JS SHA-256, every story `get` walks it once, and list, analytics, recommend, dedupe, retention and DSAR load whole tables into JS. All grow linearly (or worse) with data, inside one single-threaded DO.
2. **Measured break points:** an audited write passes the 30 s default CPU limit [V] at about **0.8 M audit rows** [M fit]; manager list, admin list and analytics pass it at about **50k to 100k stories** [M]. A 100k-user rollout makes 3 to 5 M audit rows and 100k to 400k stories per year [A]. The current store fails within the first months, and its write ceiling (0.27 writes/s at 100k rows [M]) is below campaign demand (0.5 to 2.5 writes/s [A]) within weeks.
3. **Voice is capped by Workers AI account rate limits**, not by our code: DeepSeek V4.1 Flash (current default talker in `interaction.js`) is a paid model at **20 requests/min per account** [V], which is about 9 concurrent interviews. Peak demand is 63 to 125 concurrent (busy hour), 104 to 417 (deadline day) [A].
4. **Recommendation:** option (c) first (make every library operation O(1) or O(log n), checkpointed audit verification, chunked alarms, embeddings out of row scans), then key the store by tenant (one `LibraryStore` per Entra tenant). This is required under every option, keeps one class and one storage engine, and measured headroom for a single 100k-user tenant is 4x to 20x. Owner sharding inside a tenant is a documented escape hatch with numeric triggers, not built now.
5. **Voice:** a global admission gate (one small DO) with an honest wait message and per-tenant fair share, a non-paid or prepaid talker route, and a Workers AI limit increase request (Tony). Cost at 100k users: about **$4.6k to $10.4k per month** for the selected Workers AI path [A inputs, V prices].

---

## 1. Load model

### 1.1 Assumptions
| # | Quantity | 12k plan | 100k plan | Label / basis |
|---|---|---|---|---|
| A1 | Users (consultants) | 12,000 | 100,000 | Tony's floor |
| A2 | Tenants | 1 | 1 worst case (Mantu holds all 100k) | [A] design for one tenant |
| A3 | Interviews per person per year | 2 to 4 | 2 to 4 | [A] same cadence as 12k plan |
| A4 | Interview length | 15 min cap | 15 min cap | [M] `INTERVIEW_LIMIT_S = 900` in `policy.generated.js`; used as upper bound |
| A5 | Business hours per month carrying load | 200 h | 200 h | [A] 22 days x 9 h one region; several time zones only lower the peak |
| A6 | Busy-hour factor / deadline-day factor | 3x / 5 to 10x | 3x / 5 to 10x | [A] |
| A7 | Audited writes per interview (save, review, dedupe, validation, consent receipt, publish) | n/a | 8 | [A] measure in staging from `audit` growth / `voice_runs` count |
| A8 | Stories created per interview | n/a | 0.5 to 1 | [A] rest are revisions |
| A9 | Managers / presales / admins | n/a | 10,000 / 1,000 / 50 | [A] 1 manager per 10 consultants |
| A10 | Library requests per day (lists, gets, searches, interview-side calls) | n/a | 85k average, 250k campaign day | [A] 10% consultant DAU x 3, 50% manager DAU x 5, presales x 20, 5 per interview |
| A11 | Recommend calls per day (each writes an audit line today) | n/a | 5,000 | [A] 1,000 presales x 5 |

### 1.2 Derived demand
| Metric | 12k plan (low to high) | 100k plan (low to high) | Formula |
|---|---|---|---|
| Interviews per month | 2,000 to 4,000 | **16,667 to 33,333** | A1 x A3 / 12 |
| Voice hours per month | 500 to 1,000 | **4,167 to 8,333** | interviews x 15 / 60 |
| Average concurrent interviews | 2.5 to 5 | **21 to 42** | voice hours / 200 |
| Busy-hour peak concurrent | 8 to 15 | **63 to 125** | x3 |
| Deadline-day spike concurrent | 12 to 50 | **104 to 417** | x5 to x10 |
| Audited writes per business day | n/a | 6k to 12k (campaign day 30k to 60k) | interviews/month x A7 / 22 |
| Peak audited writes/s | n/a | **0.5 (peak hour) to 2.5 (deadline)** | 15% of day in one hour, x5 deadline |
| Audit rows per year | n/a | **3 to 5 M** | 200k to 400k interviews x 8 + 1.25 M recommend lines |
| Stories in library | n/a | 100k to 400k per year; design points **200k (year 1), 500k (year 3 with retention)** | A8 |
| Library requests/s, peak hour / burst | ~1 / ~6 | **10 / 50** | A10 x 15% / 3600; burst x5 |
| Interview starts per minute, deadline peak | ~3 | ~28 | 417 concurrent / 15 min |

---

## 2. Measured limits of the current store

### 2.1 Audit chain vs length (stories 2,000, profiles 1,000)
| Audit rows | verifyChain (one full walk) | upsert (audited write) | get /:id (manager, full) | retention sweep | DB bytes |
|---|---|---|---|---|---|
| 20k | 379 ms | 805 ms | 333 ms | 1.5 s | 12.0 MB |
| 100k | 1,575 ms | 3,378 ms | 1,646 ms | 6.3 s | 41.2 MB |
| 250k | 4,737 ms | 8,430 ms | 4,171 ms | 25.1 s | 96.0 MB |
| 500k | 8,200 ms | 19,191 ms | 15,267 ms | 45.6 s | 187.3 MB |
| 1M | 36,210 ms (contended run) | 60,214 ms | 26,682 ms | 118.9 s | 370.6 MB |

All [M]. The 20k row matches ATL-77's ~314 ms per walk. Fit through the origin on 20k to 500k (uncontended): **verify 16.9 us/row, upsert 37.3 us/row** (2.2 walks), get about one walk. Storage **370 bytes per audit row** including `audit_id_seq` [M].

| Audit rows | Upsert CPU (fit) | Write ceiling, one DO | vs 30 s default CPU [V] | vs 300 s max CPU [V] |
|---|---|---|---|---|
| 100k | 3.7 s | 0.27 writes/s | ok | ok |
| 500k | 18.7 s | 0.05 writes/s | ok | ok |
| **0.8 M** | **30 s** | 0.03 writes/s | **every write fails (Error 1102)** | ok |
| 3 M (year 1) | 112 s | 0.009 writes/s | fails | ok but useless |
| 8 M | 300 s | 0.003 writes/s | fails | **fails** |

Demand is 0.5 to 2.5 writes/s (section 1.2). The write ceiling falls below the **peak-hour** demand at about **55k audit rows** (37.3 us x 55k = 2 s per write = 0.5/s), which a 100k-user rollout reaches within about one week (3 to 5 M rows per year is 60k to 100k per working week) [A].
The non-chain part of an upsert is about **47 ms** [M: 805 ms minus 2 x 379 ms at 20k], so after the chain fix one DO can serialize about 20 audited writes/s [M-derived].

### 2.2 Stories vs count (one tenant, 100k profiles, 20k audit rows, 1024-dim embeddings, 2 revisions per story)
| Stories | list, non-owner manager | list, admin | analytics | recommend (stub model) | index (dedupe on save) | scanStale, 5 due | DB bytes |
|---|---|---|---|---|---|---|---|
| 10k | 2.8 s (10,006 SQL) | 1.0 s | 0.8 s | 3.7 s | 2.2 s | 3.6 s | 305 MB |
| 50k | 20.4 s (50,006 SQL) | 9.8 s | 10.1 s | 21.4 s | 18.9 s | 12.6 s | 1.41 GB |
| 100k | 70.0 s (100,006 SQL) | 62.7 s | 58.8 s | 81.5 s | 36.5 s | 15.4 s | 2.78 GB |

All [M]. Growth is linear to super-linear (memory pressure from `SELECT *` with embeddings). **Every list-type route passes the 30 s default CPU limit between 50k and 100k stories.** The manager list issues one SQL statement per visible story (N+1 in `access()`).
Storage [M]: **24.6 KB per story in `refs`** (of which about 21 KB is the JSON embedding as written by this bench; real bge-m3 floats may print shorter [A]), 1.4 KB per revision, about 240 bytes per profile.

| Stories (with embeddings in `refs`) | refs + revisions | + 5 M audit rows | vs 10 GB per SQLite DO [V] |
|---|---|---|---|
| 200k | 5.6 GB | 7.5 GB | 75% |
| 300k | 8.4 GB | 10.3 GB | **over** |
| 500k without embeddings (moved out) | about 3.1 GB (3.5 KB + 2.8 KB revisions per story) [M-derived] | 5.0 GB | 50% |

### 2.3 Other O(N) paths found in code (not separately timed)
| Path | File | Shape today |
|---|---|---|
| `auditLines` on every full `get` | `library.js:1024` | `chainVerdict()`: full walk per read |
| `recommend` writes an audit line | `library.js:1363` | read route becomes an audited write (2 walks) |
| `rewriteRows` (erasure, retention) | `audit-chain.js:429` | reads the whole audit table |
| retention audit pass | `retention.js:99` | `SELECT ... FROM audit` (whole table) |
| DSAR audit match | `subject-rights.js:164` | `SELECT ... FROM audit` then JS filter |
| profile daily purge | `profile.js:675` | `SELECT ... FROM profiles` (whole table), JS tenant fold |
| scanStale | `library.js:1550` | one audited write (2 walks) per due story, all in one request |
| cron | `app.js:523` | one HTTP call into the global DO doing scanStale + outreach + profile daily + retention + full verify |

### 2.4 Target shapes (prototype, 200k stories, 1 M audit rows)
Prototype in plain `node:sqlite` with the target indexes (not ATLAS code), 200k stories in one tenant, 1 M chained audit rows, DB 549 MB. Medians of 5 runs [M].

| Operation | Target shape | Today (section 2.1 / 2.2) |
|---|---|---|
| List page of 50, newest, tenant | 0.04 ms | admin list 62.7 s at 100k |
| List page of 50, status + country filter | 0.03 ms | in JS after loading all rows |
| Deep page by keyset (no OFFSET) | 0.02 ms | n/a |
| Manager scope page, owner-driven `owner IN (SELECT owner FROM manager_trust ...)` with index `(tenant, owner, updated_at)` | **0.04 ms** | 70 s at 100k (N+1) |
| Same, written as a JOIN ordered by `updated_at` | 40 ms (planner scans by date): the query shape matters | |
| Facets `GROUP BY status, practice, country` over the whole tenant | 116 to 153 ms: cache 5 min or keep counters | 58.8 s analytics at 100k |
| FTS5 search, selective / common term | 5 ms / 36 ms (FTS5 in DO SQLite [UNVERIFIED]) | JSON.stringify of every story |
| Due stories for the stale scan, batch of 100 | 0.03 ms | full due list in one request |
| Audit lines for one story / DSAR rows for one actor | 0.01 ms / 0.03 ms | full chain walk / whole-table read |
| Audited append + verify the tail since the checkpoint | **0.02 ms** | 60 s upsert at 1 M rows |
| Full verify of 1 M rows with `node:crypto` | 3.3 s (**3.3 us/row**, about 5x faster than the pure-JS 16.9 us/row) | 36 s (contended) / 16.9 s (fit) |

---

## 3. Cloudflare platform limits (checked 2026-12-09)

| Limit | Value | Label | Source |
|---|---|---|---|
| DO requests per object | soft limit 1,000 req/s; overload error after queueing | [V] | developers.cloudflare.com/durable-objects/platform/limits/ (FAQ) |
| Storage per SQLite-backed DO | 10 GB | [V] | same page |
| Storage per account (SQLite DO) | unlimited on Workers Paid | [V] | same page |
| Number of DOs | unlimited | [V] | same page |
| CPU per DO request | 30 s default, configurable to 5 min | [V] | same page; workers/platform/limits/#cpu-time |
| CPU per Worker HTTP request / Cron Trigger | 30 s default, 5 min max (cron 15 min if interval >= 1 h) | [V] | workers/platform/limits/ |
| DO alarm wall time | 15 min | [V] | workers/platform/limits/ (Duration table) |
| Alarms | one alarm per DO at a time; at-least-once; 6 retries with backoff from 2 s | [V] | durable-objects/api/alarms/ |
| Memory per isolate | 128 MB | [V] | workers/platform/limits/ |
| Simultaneous outgoing connections per request | 6 | [V] | durable-objects/platform/limits/ |
| Max bound parameters per SQL query | 100 | [V] | durable-objects/platform/limits/ |
| WebSockets per DO | no number published | [UNVERIFIED] | durable-objects/best-practices/websockets/ (not stated); ATLAS uses 1 per Interview DO |
| PITR for SQLite DO | any point in the last 30 days, whole database | [V] | durable-objects/api/sqlite-storage-api/ (PITR section) |
| FTS5 in SQLite DO | not stated | [UNVERIFIED] | docs mention FTS5 for D1 only; ATL-103 checks it in staging |
| `node:crypto` createHash / createHmac | fully supported (needs `nodejs_compat` for compat dates before 2026-08-04; ours is 2025-09-01) | [V] | workers/runtime-apis/nodejs/crypto/ |
| Workers AI, Automatic Speech Recognition (nova-3) | 720 req/min | [V] | workers-ai/platform/limits/ |
| Workers AI, Text Generation, non-paid models (llama-3.3-70b, gpt-oss-120b) | 300 req/min; whether per model or shared per task type is not explicit | [V] value, [UNVERIFIED] scope | workers-ai/platform/limits/ |
| Workers AI, paid models (DeepSeek V4.1 Flash is "Paid access required") | 20 req/min per account per model; 50 with prepaid AI Gateway credits + Unified billing | [V] | workers-ai/platform/limits/ ; workers-ai/models/deepseek-v4.1-flash-1017/ |
| Workers AI, Text Embeddings (bge-m3) | 3,000 req/min | [V] | workers-ai/platform/limits/ |
| Workers AI, Text-to-Speech (aura-2-en, aura-2-es) | not listed | [UNVERIFIED] | workers-ai/platform/limits/ has no TTS row |
| Workers AI, smart-turn-v2 ("Dumb Pipe") | not listed | [UNVERIFIED] | same |
| Workers AI higher limits | "Custom Requirements Form" | [V] | workers-ai/platform/limits/ |
| D1 database size | 10 GB, cannot be increased | [V] | d1/platform/limits/ |
| D1 throughput | single-threaded per DB, ~1/query-duration; each read replica is its own DO | [V] | d1/platform/limits/ |
| D1 transactions | BEGIN/COMMIT rejected; only `batch()` is atomic | [V] | d1/sql-api/sql-statements/ (Transactions) |
| D1 read replication | needs Sessions API + bookmarks; otherwise primary only | [V] | d1/best-practices/read-replication/ |
| D1 databases per account | 1,000,000 (100,000 included) | [V] | d1/platform/limits/ |
| Queues | 5,000 msg/s per queue; 250 concurrent consumers; 128 KB messages | [V] | queues/platform/limits/ |
| Vectorize | 20 M vectors/index, 1,536 dims max, 50,000 namespaces/index, topK 50 with metadata | [V] | vectorize/platform/limits/ |

Prices used in section 6 [V]: nova-3 $0.0052 per audio min (HTTP); aura-2 $0.03 per 1k chars; llama-3.3-70b-fp8-fast $0.293/M in, $2.253/M out; DeepSeek V4.1 Flash $0.30/M in, $1.20/M out, $0.006/M cached in; gpt-oss-120b $0.35/M in, $0.75/M out; bge-m3 $0.0118/M in; smart-turn-v2 $0.000338 per audio min (each model page under workers-ai/models/). DO: $0.15/M requests, $12.50/M GB-s, rows read $0.001/M over 25 B, rows written $1.00/M over 50 M, storage $0.20/GB-month (durable-objects/platform/pricing/). Vectorize: $0.01/M queried dims over 50 M, $0.05/100 M stored dims over 10 M (vectorize/platform/pricing/). ElevenLabs flash v2.5 price: [UNVERIFIED] (Tony's contract).

---

## 4. Bottlenecks ranked

| # | Bottleneck | Rank | Evidence | Fix (ticket) |
|---|---|---|---|---|
| B1 | Full audit-chain walk (pure-JS SHA-256) twice per audited write | **blocker** | write fails at 0.8 M rows (30 s CPU) [M+V]; write ceiling under peak demand at ~55k rows [M] | ATL-101, ATL-102 |
| B2 | Full chain walk on every `get` (audit lines "verified" flag) | **blocker** | 1.6 s at 100k rows, 26.7 s at 1 M [M]; serializes all other requests | ATL-101 |
| B3 | list / analytics load every tenant story (`SELECT *` incl. embedding) and filter in JS; manager list N+1 | **blocker** | 58 to 70 s at 100k stories [M] | ATL-103 |
| B4 | recommend and dedupe parse every embedding of the tenant per call | **blocker** | 21 s / 19 s at 50k, 81 s / 36 s at 100k [M] | ATL-104 |
| B5 | Workers AI paid-model talker limit (DeepSeek 20 rpm per account) | **blocker** for voice at > ~9 concurrent | [V] limit vs 63 to 417 demand [A] | ATL-110 (decision), ATL-109 |
| B6 | No global voice admission control on the edge (`capacity: 1` is a label only) | **blocker** | `app.js:330`; nothing stops session 301 from failing mid-interview on 429 | ATL-109 |
| B7 | 10 GB per DO with embeddings in `refs` | **risk** (year 2) | 7.5 GB at 200k stories + 5 M audit [M-derived] | ATL-104 (embeddings out), ATL-107 |
| B8 | Cron does all maintenance in one request into one DO | **risk** turning blocker | scanStale 3.6 to 12.6 s for 5 due at 10k to 50k [M]; retention 119 s at 1 M rows [M] | ATL-105, ATL-106 |
| B9 | DSAR, erasure, retention, profile purge read whole tables | **risk** | `rewriteRows`, `retention.js:99`, `subject-rights.js:164`, `profile.js:675` | ATL-106 |
| B10 | One global DO for every tenant: PITR restores everyone, one hot object, one region | **risk** | PITR is whole-database [V]; DOs do not move after creation [V] | ATL-107 |
| B11 | Non-paid text-generation 300 rpm, scope unclear (per model or per task type) | **risk** | [V] value, [UNVERIFIED] scope; 71 to 136 concurrent sessions | ATL-109 gate sizing, Tony limit request |
| B12 | TTS and turn-detection limits unpublished | **risk** | [UNVERIFIED] | measure in ATL-111 staging run |
| B13 | Rows-read billing from chain walks | **risk** (cost) | 2 walks x 3 M rows x 12k writes/day = 72 B rows/day, x 22 days, about $1,600/month [V price, A volume] | removed by ATL-101 |
| B14 | Interview DO per person, WebSocket, Worker routing | fine | unlimited DOs [V]; 1 socket per object; no shared state | none |
| B15 | Queues / Vectorize capacity | fine | 5,000 msg/s, 20 M vectors [V] vs < 500k stories | none |
| B16 | Directory push of 100k profiles | unknown | not benchmarked | ATL-111 includes it |

---

## 5. Library store architecture

### 5.1 Options
| | (a) Shard by tenant + owner-hash, small directory | (b) D1 (+ read replication) | (c) One DO, every operation O(1)/O(log n), chunked alarms |
|---|---|---|---|
| Change size | L: router, directory, fan-out for every cross-owner read, new consistency rules | XL: rewrite of every `transactionSync` write (D1 has no interactive transactions [V]); audit append needs a single writer anyway | M: inside `library.js`, `audit-chain.js`, routes; no new class |
| Audit chain | one chain per shard; cross-shard ordering lost; per-shard checkpoints | needs a serializing writer (a DO) in front of D1 for the head; two stores | one chain; tail verified per write, full verify nightly in chunks, external head witness |
| Manager list (owners spread) | fan-out to N shards, 6 concurrent connections per request [V] | one SQL query (good) | one indexed SQL query (owner subquery on `manager_trust`) |
| JEV / recommend across tenant library | fan-out or a separate catalogue | one DB + Vectorize | Vectorize (namespace = tenant) + one DO read |
| Admin aggregates | fan-out | SQL | SQL (`GROUP BY`) or cached counters |
| Tenant isolation | strong (separate objects) | by column, or DB per tenant | by column only, unless keyed per tenant (5.2) |
| Erasure / DSAR | every shard holding the person | SQL by index | SQL by index (`audit_actor`) |
| Migrations | per shard, lazy | `wrangler d1 migrations` | lazy in constructor (as today) |
| Backups | PITR per shard [V] | Time Travel 30 days [V] | PITR 30 days, whole object [V] |
| Throughput | N x one DO | one writer; replicas for reads | one DO: ~20 audited writes/s, hundreds of reads/s after fixes [M-derived]; soft cap 1,000 req/s [V] |
| Storage ceiling | N x 10 GB | 10 GB per DB [V] | 10 GB [V] |
| Verdict | not needed at 100k; keep as escape hatch | rejected: rewrite + second store + no gain on the real bottleneck (our own O(N) code) | **required first under every option** |

### 5.2 Recommendation: (c) then key by tenant ("c + T")
1. **(c) Make every operation bounded** (ATL-100 to ATL-106). Without this, sharding only divides an O(N) problem by the shard count; the Mantu tenant alone is 100k users, so any tenant-keyed shard would still hit B1 to B4.
2. **Key the store by verified tenant** (ATL-107): `env.LIBRARY.idFromName('tenant:' + tid)` behind one helper, replacing the 10 `idFromName('global')` call sites (`app.js` 233, 251, 359, 431, 515, 529; `gaps.js:281`; `privacy.js:89`; `teams-routes.js:99`; `voice-runs.js:70`). No directory service is needed: the tenant id comes from the validated Entra token. A tiny registry (one row per tenant in a `registry` instance of the same class) lets the cron and platform-admin aggregates iterate tenants.
3. **Why tenant keying even if Mantu is the only tenant:** PITR restores a whole object [V], so a per-tenant object limits a restore to one customer; per-tenant 10 GB [V]; per-tenant erasure, export and location hint; no cross-tenant blast radius from one hot or broken object.
4. **Mantu as one 100k-user tenant fits one object after (c):** demand 10 req/s peak hour, 50 req/s burst, 0.5 to 2.5 audited writes/s (section 1.2) vs about 20 audited writes/s and hundreds of indexed reads/s per object [M-derived], under the 1,000 req/s soft limit [V]. Headroom about 8x on writes, 4x to 20x on reads. Storage about 5 GB at year 3 with embeddings out of `refs` and audit cold segments archived (section 2.2).
5. **Escape hatch inside one tenant (not built now).** Trigger any of: p95 library CPU per request > 20 ms, DO CPU > 50% of wall time in the peak hour, storage > 6 GB, or > 300k users in one tenant. Then split that tenant into `catalogue:<tid>` (published, read-mostly summaries, facets, Vectorize) plus `workspace:<tid>:<hash(owner) mod 16>` (drafts, revisions, per-owner audit chain), with workspaces pushing summary changes to the catalogue through one Queue (5,000 msg/s [V]). Manager list and JEV read only the catalogue, so no fan-out on the read path.

### 5.3 What happens to each concern under "c + T"
| Concern | Design |
|---|---|
| Audit hash chain | One chain per tenant object (chain-start already binds `dbId`, `audit-chain.js:114`). Per write: verify only rows after the checkpoint `(seq, n, head)` plus the checkpoint row itself, append, move the checkpoint: O(k), k is usually 0 [M: 0.02 to 0.06 ms in prototype]. Nightly: full verify in an alarm, 50k rows per slice with a stored cursor (0.8 s CPU per slice in pure JS, 0.17 s with `node:crypto` [M]), then writes `verified_through` and the head. Every slice and every checkpoint move is also sent as `{tenant, n, head}` to the security log (external witness), so rewriting old rows plus the in-database anchor is detected the next night. **Policy change: "every write verifies the whole chain" becomes "every write verifies the tail; the whole chain is verified nightly and witnessed outside the database". Tony approves; Vera reviews.** |
| Hashing | `node:crypto` createHash/createHmac (supported [V], needs `nodejs_compat`); same bytes, about 5x faster than the pure-JS SHA-256 [M: 3.3 us/row vs 16.9 us/row]. Output must be byte-identical: golden-vector test. |
| `get` audit lines | `verified` when `seq <= verified_through` or inside the checked tail; otherwise `pending verification` (new UI word, honest). No walk. |
| Manager list | `WHERE tenant = ? AND owner IN (SELECT owner FROM manager_trust WHERE tenant = ? AND email = ?) ORDER BY updated_at DESC LIMIT 50` with index `(tenant, owner, updated_at)`: 0.04 ms at 200k [M] (the JOIN form took 40 ms); keyset-paged; facets from `GROUP BY` on indexed columns, cached per tenant for 5 min. `access()` stays the final per-row check on the page only (50 rows). |
| Text search `q` | FTS5 if it works in DO SQLite ([UNVERIFIED], check in staging); otherwise a `ref_terms(term, id)` table maintained on write. |
| JEV / recommend / dedupe | Embeddings move from `refs.embedding` (JSON text, ~21 KB) to Vectorize, namespace = tenant id, metadata = status + visibility class; the DO re-checks `access()` on the topK ids it returns. Recommend no longer writes an audit line per call; it writes a counter (telemetry) instead. **New binding: Tony approves (story text derived vectors leave the DO, same Cloudflare account).** |
| Admin aggregates (tenant) | `GROUP BY` over indexed columns; `voice_runs` and `telemetry` already indexed by `at`. |
| Admin aggregates (cross-tenant, platform owner only) | Iterate the registry in an alarm, one tenant per step, store the result; never on the request path. |
| Tenant isolation | Separate objects per tenant; existing `sameTenant` checks stay as defence in depth. |
| Erasure / DSAR | New index `audit(actor)`; `rewriteRows` touches only `WHERE seq IN (...)` chunks of 100 (bound-parameter limit [V]); profile purge by `WHERE tenant = ? AND seen_at < ?` with an index. Erasure covers: tenant store, the person's Interview DO, Hindsight bank, Vectorize ids of their stories. |
| Cron | `scheduled()` only sets an alarm on each tenant object (registry). Each alarm handles one batch (100 due stories, 1,000 retention rows, 50k verify rows), stores its cursor, and re-arms itself until done; one alarm per object [V], 15 min wall [V], catch-and-rearm because alarm retries stop after 6 [V]. |
| Migrations | Lazy per object in the constructor, as today. New indexes are additive. The `refs.embedding` column stays (nulled after Vectorize backfill) because schema rules forbid DROP (`library.js:298`). |
| Global to tenant move | One-time chunked copy (alarm) from `global` into each tenant object; the global chain gets a final `chain-sealed` row; each tenant chain-start detail records `{sourceDb, sealedN, sealedHead}`; global turns read-only. **Irreversible in production: Tony approves; staging first; if prod holds only pilot/test data, Tony may choose a fresh start instead.** |
| Backups | PITR 30 days per object [V] plus a weekly encrypted export of each tenant object to R2 (new bucket: Tony approves). Restore drill in ATL-112. **2026-12-09: Tony did not approve the R2 bucket, so PITR is the only backup; there is no off-platform copy (residual risk in `docs/RESTORE_RUNBOOK.md`).** |

---

## 6. Voice capacity and cost

### 6.1 Per-session model calls (all [A] until ATL-111 measures them from `voice_runs` counters)
| Call | Per turn | Turns/min | Calls/min per session |
|---|---|---|---|
| STT nova-3 (HTTP, per utterance) | 1.2 | 2 | 2.5 |
| Turn check smart-turn-v2 (8 s tail per pause) | 2 | 2 | 4 |
| Talker (stream) | 1.1 (withdrawn replies retried) | 2 | 2.2 |
| Analyst gpt-oss-120b | 1 | 2 | 2 |
| TTS aura-2 (first clause + phrases, cache misses) | 2.5 | 2 | 5 |

### 6.2 Concurrent sessions each account limit allows
| Model | Limit [V] | Sessions = limit / calls per session | vs busy hour 63 to 125 | vs deadline 104 to 417 |
|---|---|---|---|---|
| DeepSeek V4.1 Flash talker (paid) | 20 rpm (50 prepaid) | **9 (22)** | fails | fails |
| llama-3.3-70b talker | 300 rpm | 136, or 71 if the 300 rpm is shared with the analyst [UNVERIFIED scope] | ok / partial | fails |
| gpt-oss-120b analyst | 300 rpm | 150 (or shared, above) | ok | fails |
| nova-3 STT | 720 rpm | 288 | ok | partial |
| aura-2 TTS | [UNVERIFIED] | unknown | unknown | unknown |
| smart-turn-v2 | [UNVERIFIED] | unknown (falls back to the silence rule on timeout, `session.js:315`) | n/a | n/a |

### 6.3 What to do
| Action | Owner | Effect |
|---|---|---|
| Admission gate: one `VoiceGate` DO (global, because the limits are per account), leases with 20 min expiry and heartbeat, cap = min over models of (limit x 0.8 / calls per session), per-tenant fair share (no tenant above 60% of cap while others wait) | ATL-109 | no interview starts that the account cannot serve; nobody is cut mid-interview |
| Honest wait: "All interview lines are busy. You are number N, expected wait about M minutes. Nothing is lost." Retry and book-a-slot from the UI; never a silent failure | ATL-109 | product requirement: no simulated success |
| 429 / rate-limit responses from Workers AI mid-session: one backoff retry, then the existing honest "voice-failed" path; counted in `voice_runs` | ATL-109 | visible, measured |
| Talker at scale: llama-3.3-70b (300 rpm) or DeepSeek only with prepaid AI Gateway credits and a granted increase; config guard refuses a default talker whose limit cannot carry the gate cap | ATL-110 + **Tony decision** | removes B5 |
| Request higher Workers AI limits (Custom Requirements Form [V]) sized for 250 concurrent sessions (middle of the deadline-day range): text generation about 1,050 rpm, ASR about 625 rpm, TTS about 1,250 rpm, turn detection about 1,000 rpm [A-derived from 6.1] | **Tony** | removes the cap for most deadline days |
| Stagger campaigns by country/BU over 2 to 4 weeks (from the 12k plan) | Tony / campaign owner | cuts deadline peak 3 to 5x for free |

### 6.4 Cost per month at 100k users (selected path: Workers AI, English/Spanish)
Formula per interview:
`C = M_c x 0.0052 + M_tail x 0.000338 + (chars / 1000) x 0.03 + T x (I_t x p_in + O_t x p_out) / 1e6 + T x (I_a x 0.35 + O_a x 0.75) / 1e6 + R + D`

| Input | Value | Label |
|---|---|---|
| M_c consultant audio minutes transcribed | 9 | [A] 60% of 15 min |
| M_tail turn-check audio minutes (60 checks x 8 s) | 8 | [A] |
| chars spoken by ATLAS | 5,000 | [A] 30 turns x ~165 chars |
| T turns | 30 | [A] |
| I_t / O_t talker tokens per turn | 5,000 / 60 | [A] policy ~2.4k tokens + history |
| I_a / O_a analyst tokens per turn | 4,000 / 500 | [A] |
| R post-session review + embedding | $0.01 | [A] |
| D Interview DO duration: 900 s x 0.125 GB x $12.50/M GB-s | $0.0014 | [V price] |

| Item | llama-3.3-70b talker | DeepSeek talker (80% cached input) |
|---|---|---|
| STT | $0.047 | $0.047 |
| Turn checks | $0.003 | $0.003 |
| TTS | $0.150 | $0.150 |
| Talker | $0.048 | $0.012 |
| Analyst | $0.053 | $0.053 |
| Review, DO | $0.011 | $0.011 |
| **Per interview** | **$0.31** | **$0.28** |
| **Per month, 16,667 to 33,333 interviews** | **$5,200 to $10,400** | **$4,600 to $9,200** |

Platform (after the fixes) [V prices, A volumes]: Workers Paid subscription $5 [V]; library DO requests ~3 M/month about $0.30; storage ~5 GB about $1; Vectorize about $0.10 stored (200k x 1,024 dims) plus about $3 queried (docs count stored vectors plus queries per month: (200k + 150k) x 1,024 dims); total platform **under $50/month**. ElevenLabs share for other languages = (share of interviews in other languages) x 5,000 chars x ElevenLabs price per char [UNVERIFIED price]. TTS is half the voice bill: a cached opening and fillers (already partly cached, `session.js:631`) are the first lever.

---

## 7. Tickets (build order)

Sizes: S <= 1 day, M 2 to 3 days, L about 1 week. Every ticket: worktree, fail-first test, `node --test test/*.test.js` in `deploy/cloudflare-edge`, `python3 build.py` + browser suites when UI changes, independent review PASS at head SHA. Tickets touching `app.js`, `worker.js`, `session.js`, `studio.js` wait for the in-flight branches on those files to merge.

| Ticket | Size | Change | Acceptance criteria | Fail-first test |
|---|---|---|---|---|
| **ATL-100** Scale budget harness | S | `dev/scale-bench.mjs` (the script used here; it needs the 1-line `SQLITE_PATH` option in `test/sqlite.js` for file-backed runs) + `test/scale-budget.test.js` asserting **SQL statements and rows read per operation do not grow** between 10k and 100k audit rows / 2k and 20k stories (counts, not ms, so CI is stable) | budget test exists; runs < 60 s; documents baseline numbers | budget test fails today: upsert reads 2x audit rows, list issues N statements |
| **ATL-101** Checkpointed audit verification | L | `audit-chain.js`: checkpoint `(seq, n, head, verified_through)`; tail-only verify in `recorded()`; `auditLines` uses `verified_through`; nightly chunked full verify (alarm) with cursor; witness `{n, head}` to security log per slice and checkpoint | upsert and get read O(1) audit rows (ATL-100 budget); a tampered old row is reported by the nightly verify and blocks further writes after detection; a tampered tail row is refused at the next write; truncation still refused; all existing chain tests pass unchanged or are amended only where the policy changed (listed in the PR) | new tests: (1) upsert at 100k rows reads < 10 audit rows; (2) edit row seq 5, run nightly verify, next write returns 409 CHAIN_DAMAGED; (3) delete tail row, next write 409. (1) fails today. **Needs Tony approval of the policy change.** |
| **ATL-102** Native hashing | S | `nodejs_compat` flag in `wrangler.jsonc`; `sha256Hex`/`hmacHex` via `node:crypto`; pure-JS kept only as test oracle | byte-identical outputs on 10k random vectors and on every stored fixture chain; verify 50k rows < 400 ms locally | golden test comparing both implementations fails until the new path exists |
| **ATL-103** Indexed, paged library reads | L | `list`/`analytics`: SQL filters on indexed columns, keyset cursor, page 50, facets via `GROUP BY` cached 5 min, manager scope via owner-driven `IN (SELECT owner FROM manager_trust ...)` on index `(tenant, owner, updated_at)`, FTS5 or `ref_terms` for `q`; browser library view paginates (rebuild 4 HTML aliases) | list at 200k stories < 50 ms CPU locally; same visible set as today for every role on the existing fixtures (equivalence test over all roles); no N+1 (ATL-100) | equivalence + budget tests: budget fails today (100,006 statements at 100k) |
| **ATL-104** Embeddings to Vectorize | M | `VECTORS` binding, namespace = tenant; `index()` upserts the vector and queries topK 20 for duplicates; `recommend` queries topK 50 then `access()`; backfill job (alarm); recommend stops writing an audit line (telemetry counter instead) | recommend and dedupe touch <= 50 rows; no cross-tenant id ever returned (test with two tenants); backfill resumable | test with fake Vectorize: dedupe at 50k stories reads <= 50 `refs` rows; fails today (reads all). **Needs Tony approval (new binding).** |
| **ATL-105** Chunked maintenance alarms | M | `scheduled()` arms alarms; LibraryStore `alarm()` runs scanStale / outreach daily / profile daily / retention / verify in batches with stored cursors, catch-and-rearm | each alarm invocation < 2 s CPU at 200k stories / 3 M audit (local); every due story invited exactly once across interrupted runs | test kills the run after batch 1 and resumes: no duplicate invitations; fails today (no resumable scan) |
| **ATL-106** Bounded erasure, DSAR, retention, profile purge | M | indexes `audit(actor)`, `profiles(tenant, seen_at)`; `rewriteRows` by seq chunks of 100; retention and DSAR by indexed predicates | ATL-100 budgets for erasure and retention independent of table size; existing privacy tests pass | budget test on erasure at 100k audit rows; fails today (reads all rows) |
| **ATL-107** Tenant-keyed LibraryStore | M | `libraryStub(env, tenant)` helper, replace the 10 call sites; tenantless sandbox keeps `global`; registry rows; cron iterates registry | two tenants never share an object id (test); all library routes still pass; cross-tenant admin aggregate runs from registry in an alarm | test asserts the stub name for tenant A differs from B and from `global`; fails today |
| **ATL-108** Global to tenant migration | M | resumable copy job, chain seal + provenance, global read-only switch, verification report | staging: copied counts and hashes match; sealed global verifies; tenant chains verify; rollback = keep reading global (switch) | migration test on a fixture DB; **Tony approval before production; staging first** |
| **ATL-109** Voice admission gate + honest wait | M | `VoiceGate` DO (leases, heartbeat, per-tenant fair share, cap from env); Worker asks before upgrading the socket; UI wait state with position and ETA; Workers AI 429 handling counted in `voice_runs` | session N+1 above cap gets the wait state, never a started-then-failed interview; leases free on socket close and on expiry; fair share holds with two tenants | test: cap 2, start 3 sessions, third gets `queued` with position 1; fails today (no gate) |
| **ATL-110** Talker route at scale | S | config guard: default talker must have `limit x 0.8 / 2.2 >= gate cap`; documented choice | deploy refuses DeepSeek as default with cap > 9 unless `PREPAID_AI_GATEWAY=1` and cap <= 22 | unit test of the guard; **Tony decides the talker** |
| **ATL-111** 100k load test | L | local: seed 100k profiles, 200k stories, 3 M audit via ATL-100 harness; replay a synthetic day (85k requests, 1,500 interviews with `dev/fake-model.mjs`) through `dev/local-edge.mjs`; staging: same data shape, 50 req/s for 1 h, 2.5 audited writes/s, 100 fake-voice sessions through the gate, then 20 real-model sessions to measure calls per session and TTS / turn limits | local: p95 library < 200 ms, zero 5xx, every op within ATL-100 budgets; staging: p95 < 300 ms, DO CPU < 50%, zero exceededCpu, gate never admits above cap, measured calls/session recorded and section 6 updated | the same script run on today's HEAD fails the p95 and exceededCpu criteria (baseline recorded) ; **staging run and its model spend need Tony's authorization** |
| **ATL-112** Backup and restore drill | S | **Status 2026-12-09: PITR part built (R2 export NOT approved by Tony, dropped).** Admin restore route with dry run, switch `ATLAS_RESTORE_ENABLED`, rewind record that reconciles the witnesses; `dev/restore-drill.mjs` (local, fake storage); `docs/RESTORE_RUNBOOK.md`. **Staging drill not run (needs Tony).** Was: weekly R2 export per tenant object; PITR runbook; restore drill on staging | restore of one tenant object to T-1 day leaves other tenants untouched; chain verifies after restore (anchor/witness reconciled) | drill script fails until the export exists; **Tony approves the R2 bucket** |
| **ATL-113** Scale telemetry and split triggers | S | per-route CPU ms, storage bytes, audit rows, `verified_through` age, gate queue length; alerts at the section 5.2 triggers | dashboard numbers match ATL-111 runs; alert fires in a forced test | test feeds synthetic metrics over the threshold; fails until the alert exists |

Critical path: ATL-100, 81, 82, 83, 84, 85, 86 (store is bounded), then 87, 88 (tenant keying), with 89 and 90 in parallel (voice), then 91 (proof), 92, 93. Rough total about 7 to 8 weeks for one builder; 89/90 can run in parallel with 81 to 86.

---

## 8. Risks and approvals

| Risk | Impact | Mitigation | Needs Tony |
|---|---|---|---|
| Audit policy relaxation (ATL-101) | tampering of an old row found at the nightly verify, not at the next write | external witness of `{n, head}`; writes stop at detection; window <= 24 h | **yes** |
| Vectorize holds vectors derived from story text (ATL-104) | new data location (same account) | namespace per tenant; erase vectors in DSAR | **yes** |
| Global to tenant migration (ATL-108) | irreversible in production | staging first; read-only global kept; or fresh start if prod data is pilot-only | **yes** |
| Talker model choice (ATL-110) | quality vs capacity vs cost | bake-off on `EVALUATION_v12` scenarios at the gate cap | **yes** |
| Workers AI limit increase | deadline-day capacity | campaign staggering until granted | **Tony files the form** |
| Staging load run with real models (ATL-111) | spend (about 20 interviews, about $6 at $0.31) and synthetic data only | fake model for the 100-session part | **yes** |
| Workstation numbers vs Cloudflare CPU | limits may be hit earlier or later than measured | ATL-111 staging run measures exceededCpu directly | no |
| FTS5 availability in DO SQLite | search fallback needed | `ref_terms` table fallback | no |
| Text-generation 300 rpm scope | gate cap may be half | gate cap configurable; measure 429s in ATL-111 | no |
| Concurrent edits by other agents (`session.js`, `worker.js`, `studio.js`, `app.js`) | merge conflicts | 87 and 89 start after those branches merge | no |

Nothing merges without independent review PASS at the current head SHA. This plan is not a verdict.
