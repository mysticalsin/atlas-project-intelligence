# ATL-113 Scale telemetry and alert thresholds

Status: built, locally verified (Node tests). Nothing was created in Cloudflare: no dashboard, no alert policy, no cron. Everything below is written for Tony to set up. Plan: `handoff/SCALE_PLAN_100K.md` (ATL-113 row of section 7; triggers in 5.2 item 5; limits in section 3).

## What an operator gets

1. **Scale tab** in the admin view (`#admin/scale`): every signal with its value, limit, warn and page levels, status and source. "Not measured yet" is shown, with the reason, for anything that has no data. It never shows a zero that looks healthy.
2. **`GET /api/admin/scale`** (Worker, admin only, read only, no-store). Two bounded reads: the VoiceGate status op and the library's `GET /api/library/admin/scale`. Returns `{ status, counts, signals[], now }`; `status` is the worst measured signal (`ok | warn | page`, or `unmeasured` when nothing could be measured). Each signal also carries `unmeasured` as a status when absent, plus `basis` (plan, platform, choice, unverified) and `source`.
3. **Two push log lines** for Workers Logs alerts: `atlas_gate` (written by the VoiceGate object) and `atlas_metric` (written by the library object, sampled). The existing `atlas_sec` lines are reused for rate limiting and chain breaks.

Thresholds live in one table, `THRESHOLDS` in `deploy/cloudflare-edge/src/scale-telemetry.js`. Rule: warn at 70% and page at 90% of the limit, except rows that name their own levels.

## Cost of each signal (all bounded)

| Source | Cost per read | Grows with stories or audit rows? |
|---|---|---|
| Voice gate status | one stored-state read in the gate object; per-minute counters pruned to 60 buckets | no |
| `voice_runs` window | one indexed range query on `voice_runs(at)`, last hour, capped at 2,000 rows (`voiceRunsTruncated` says when cut) | no |
| Audit tail, chain state | 1 checkpoint row + `max(seq)` on the primary key | no |
| Verified-through age | one primary-key lookup | no |
| Row counts by table | `max(rowid)` per table (one B-tree probe, an upper bound). Never `count(*)`, which scans every row and bills them as rows read | no |
| Database size | `storage.sql.databaseSize` in the Durable Object; Node fallback `page_count x page_size` | no |
| Request path | in-memory ring, 32 classes x 200 samples; the metric line is sampled | no |

`test/scale-telemetry.test.js` pins this: rows read are the same with 20 or 2,000 voice runs apart from the capped window.

## Signals, thresholds and sources

| Signal | Value | Limit | Warn / page | Basis and source |
|---|---|---|---|---|
| `gate_leases` | leases in use | gate cap (`VOICE_GATE_CAP`, else `gateCap()`; 57 on the shared text pool) | 70% / 90% | plan 6.3: cap = limit x 0.8 / calls per session |
| `gate_queue` | people waiting | max(5, 10% of cap) | 1 / limit | choice (plan silent). Calibrate in ATL-111 |
| `gate_max_wait` | longest wait, ms | 15 min (one average interview) | 70% / 90% | choice; 15 min is the figure the honest wait estimate uses (plan 6.3) |
| `gate_rejections` | people queued per minute, last 5 min | cap / 15 per minute | 70% / 90% | plan 6.3: the line empties at cap / session length |
| `gate_reclaims` | expired leases reclaimed, last hour | max(3, 5% of cap) | 1 / limit | choice. A lease only expires when an interview object died without releasing it |
| `gate_tenant_share` | largest tenant's share of the cap | 0.6 | 70% / 90% | plan 6.3 fair share. Tenants appear only as 16-hex hashes |
| `ai_rate_limited` | 429 responses per minute, worst model, last 15 min (from `voice_runs.counters.rate_limited`) | 1 per minute | 0.05 / 1 | choice (plan 6.3 only says "counted") |
| `ai_talker_rpm` | talker requests per minute of the busiest model (non-paid talker: talker plus analyst, one shared 300 rpm pool) | account rpm: 300, DeepSeek 20 (50 prepaid) | 70% / 90% | platform, plan section 3 [V]: workers-ai/platform/limits/ |
| `ai_talker_calls_per_session` | observed talker calls per session per minute (replies + withdrawn retries, over session minutes, last hour) | `TALKER_CALLS_PER_SESSION`, default 2.2 | limit / 125% of limit | plan 6.1 assumption, now measured. Needs 5 sessions for a status, 20 sessions and 60 session minutes for a suggested value |
| `store_audit_tail` | audit rows after the checkpoint | 100 | 70% / 90% | choice; plan 5.3 says usually 0 |
| `store_chain` | 1 if the chain is damaged or the checkpoint tampered | 1 | page at 1 | plan 5.3 and section 8 |
| `store_verify_age` | age of the audit row the last full verification reached | 48 h | 70% / 90% | plan section 8: window <= 24 h, limit is two missed nightly passes |
| `store_maintenance_lag` | maintenance alarm lag | 24 h | 70% / 90% | **Not measured: ATL-105 is not merged**, nothing records it. The row and threshold exist so the panel shows the honest absence |
| `store_rows` | highest row id per table (informational) | none | none | no row limit is documented |
| `store_bytes` | database size | 10 GB | 70% / 90% (7 GB / 9 GB) | platform: developers.cloudflare.com/durable-objects/platform/limits/ , recorded as [V] in the plan section 3 |
| `store_bytes_split` | database size | 6 GB | 70% / 90% (4.2 GB / 5.4 GB) | plan 5.2 item 5 (split trigger) |
| `req_p95_ms` | worst request class p95, wall ms | 20 ms | 70% / 90% | plan 5.2 item 5 (p95 library CPU per request > 20 ms). Workers expose no CPU time: wall time at I/O points is a lower bound |

UNVERIFIED, deliberately not alerted: TTS (aura-2), turn detection (smart-turn-v2) and WebSocket-per-object limits have no published figure (plan section 3, B12). ATL-111's staging run measures them; add rows then. The plan's other 5.2 triggers (DO CPU > 50% of wall time, > 300k users in one tenant) have no source here: Workers do not report DO CPU time to the code, and the user count is the directory's, not the library's.

## Environment

| Name | Default | Meaning |
|---|---|---|
| `TELEMETRY_SAMPLE` | `0.01` | fraction of library requests that write one `atlas_metric` line. `0` turns the lines off; `1` writes all. The in-memory ring (used by the panel) records every request regardless |
| `VOICE_GATE_CAP` | computed | already existing; the gate limit the panel and the alerts measure against |
| `TALKER_CALLS_PER_SESSION` | `2.2` | already existing; set it from the suggested value on the panel (`ai_talker_calls_per_session`, detail `suggested`) once 20 sessions are in |

## Log lines (no personal data)

- `atlas_gate`: `{ atlas_gate: 1, v: 1, ts, event: "queued" | "busy", leases, cap, pct, position?, queue? }`. `queued` when a person is put in the line; `busy` when an admission takes the leases to 70% of the cap or more. At most one per acquire, so volume is bounded by the admission rate.
- `atlas_metric`: `{ atlas_metric: 1, v: 1, ts, class, method, status, ms, rows, statements }`. `class` is a route template (`routeTemplate` of `security-log.js`: ids, e-mail addresses and free text become `:id`, the query string is never read). All other fields are integers. `ms` is wall time measured with `Date.now()`, which in Workers only advances at I/O, so it is a lower bound. `rows` is the rows returned to the application, or `rowsRead` when the platform reports it.
- Existing: `atlas_sec` with `event` `rate_limited` (a request limiter, not Workers AI), `audit_chain_break`, `audit_chain_ok`, `audit_chain_witness`.

## Alerts to create (written, not created)

How to read these: Cloudflare dashboard, Workers & Pages, the `atlas` Worker, Observability (Workers Logs), Query Builder. Filters are on the JSON fields above. The exact labels in the dashboard were not checked from here (no dashboard access): treat the field names as certain and the click path as UNVERIFIED. For a notification, use the Query Builder's alert option if your plan has it, otherwise Notifications, Workers observability. Each alert below says the signal, the query, the trigger and the runbook line.

| Alert | Query (Workers Logs) | Trigger | Runbook |
|---|---|---|---|
| **A1 Gate busy (warn)** `gate_leases` | filter `atlas_gate.event = busy` AND `atlas_gate.pct >= 70`; count over 5 minutes | count >= 1 | Open the Scale tab. Check `ai_rate_limited` and `ai_talker_rpm` are quiet. If a deadline day is coming, file the Workers AI limit form now (plan 6.3, Custom Requirements Form) and tell the campaign owner to stagger. |
| **A2 Gate near full (page)** `gate_leases` | filter `atlas_gate.event = busy` AND `atlas_gate.pct >= 90`; count over 5 minutes | count >= 1 | New interviews are about to queue. File the Workers AI limit increase; do NOT raise `VOICE_GATE_CAP` first (the cap is 0.8 x the limit, a higher one means 429 mid-interview). If measured calls per session are lower than 2.2, set `TALKER_CALLS_PER_SESSION` from the panel and the cap rises with data. To shed load, lower `VOICE_GATE_CAP` (existing leases are never revoked). |
| **A3 People are waiting** `gate_queue`, `gate_rejections` | filter `atlas_gate.event = queued`; count over 5 minutes | count >= 1 warn; count >= `max(5, cap/10)` page | The waiting people see their position and an honest estimate; nothing is lost. Same action as A2. If `gate_tenant_share` is above 0.6 one tenant is crowding the others: tell that tenant's owner. |
| **A4 Wait too long** `gate_max_wait` | panel only (no log carries the wait); poll `GET /api/admin/scale` | status warn or page | A person waited close to a full interview. Treat as A2 and raise the limit request priority. |
| **A5 Leaked leases** `gate_reclaims` | panel only; poll `GET /api/admin/scale` | status warn or page | Interview objects are dying without releasing. Check `atlas_sec` `internal_error` lines near the time. Leases free themselves in 20 minutes, so capacity returns on its own; find the crash. |
| **A6 Workers AI 429s** `ai_rate_limited` | panel only (reads `voice_runs`); no log line carries it | status warn or page | Interviews are failing on the account limit. Lower `VOICE_GATE_CAP` now; file the limit increase; consider the prepaid AI Gateway route for DeepSeek (`PREPAID_AI_GATEWAY=1`, plan 6.2). |
| **A7 Talker rpm near limit** `ai_talker_rpm` | panel | status warn or page | Same as A6 before it fails. |
| **A8 Calls per session above the assumption** `ai_talker_calls_per_session` | panel | status warn or page | The gate cap was sized on 2.2 calls per session and sessions use more. Set `TALKER_CALLS_PER_SESSION` to the suggested value (rounded up) and redeploy; the cap shrinks to match. |
| **A9 Chain damaged** `store_chain` | filter `atlas_sec.event = audit_chain_break`; count over 15 minutes | count >= 1 (page) | Audited writes are refused (409 CHAIN_DAMAGED). Do not retry writes. Read `GET /api/library/admin/chain` for where it broke, and restore from point-in-time recovery (30 days, whole object, plan section 3) if tampering is confirmed. The ATL-101 decision note in `handoff/decisions/` has the chain semantics. |
| **A10 Nightly verify missing** `store_verify_age` | filter `atlas_sec.event = audit_chain_ok` (nightly passes); alert when the count over 36 hours is 0 | count = 0 | The daily cron did not complete a verify. Check the cron run in the dashboard. The verify only runs from the daily cron (system role); re-run the cron from the dashboard. |
| **A11 Audit tail growing** `store_audit_tail` | panel | status warn or page | Writes are verifying more rows than expected, so something stopped moving the checkpoint. Check `GET /api/library/admin/chain` and the A9 runbook. |
| **A12 Storage 70% / 90% of 10 GB** `store_bytes` | panel (`databaseSize`) | status warn or page | Plan 5.2: split or tier before the wall. Move embeddings out (ATL-104), enable cold audit segments, and start ATL-107 (tenant keyed objects). A restore is whole-object; do not wait. |
| **A13 Storage 70% of the 6 GB split trigger** `store_bytes_split` | panel | status warn | Start the split decision (plan 5.2 item 5): `catalogue:<tid>` plus `workspace:<tid>:<hash>` objects. |
| **A14 Request p95 over 20 ms** `req_p95_ms` | `atlas_metric`: group by `class`, calculation p95 of `ms`, last hour; filter `ms > 14` (70% of 20) | any class with p95 >= 14 (warn), >= 18 (page) | Find the class in the panel's detail. Rows per request (`rows` p95) tells scan or CPU: high rows means a missing index (ATL-103 budget test), low rows means CPU (hashing, JSON). Plan 5.2 item 5 lists the split as the last resort. |
| **A15 Maintenance lag** `store_maintenance_lag` | none yet | not measurable until ATL-105 records it | Add the signal input (`maintenanceLagMs` of `libraryScale`) when ATL-105 lands. |
| **A16 Row counts** `store_rows` | panel, informational | none | Watch growth between ATL-111 runs. |

Panel-only rows (A4 to A8, A11 to A13, A15) are computed from the database, which Workers Logs cannot see. There is no push for them yet: either poll `GET /api/admin/scale` from an uptime monitor with an admin token (not built, and Tony decides whether a monitor identity is acceptable), or approve a follow-up that adds an hourly cron writing one `atlas_scale` line per non-ok signal. That needs a second cron expression in `wrangler.jsonc`, so it was not done here (the existing daily cron also runs the stale-story scan).

## What Tony must set up

1. Create the Workers Logs alerts A1, A2, A3, A9, A10, A14 from the table (written here, not created).
2. Decide how A4 to A8, A11 to A13 are watched: look at the Scale tab on busy days, or approve the follow-up above.
3. After ATL-111 staging: calibrate the rows marked `choice` (`gate_queue`, `gate_reclaims`, `ai_rate_limited`, `store_audit_tail`, `gate_max_wait`) and set `TALKER_CALLS_PER_SESSION` from the panel.
4. Optionally set `TELEMETRY_SAMPLE` (default 1% of library requests).
5. File the Workers AI limit increase (plan 6.3) before a deadline day. The panel only tells you how near you are.
