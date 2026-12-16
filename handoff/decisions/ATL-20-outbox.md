# ATL-20: approval outbox (delivery mechanics, fake target)

Status: built and locally verified on `atl-20/outbox` (from `c56b5ab3`). Not deployed. No provider, Cloudflare resource or Spotlight call was made. The connector itself is ATL-21 and is blocked on its contract owner (D6).

## What it is
One row in `outbox` per (target, record, revision, op) says "tell this target that this record was published or withdrawn". Delivery is at-least-once with an idempotency key; the receiver dedupes by that key. Together that is exactly-once in effect. Exit E9 parts that do not need Spotlight are proven by `test/outbox.test.js` against a fake receiver that dedupes.

## Design
- Table `outbox(id, tenant, record_id, revision, target, op, payload_hash, idempotency_key UNIQUE, status, attempts, next_at, last_error, created_at, delivered_at)`. `op` is `publish` or `withdraw`; `status` is `pending`, `delivered` or `dead_letter`. `idempotency_key = target:record_id:revision:op`. `last_error` is a short code, never a message. The row carries ids, revision, op and a hash: no story text, no person.
- Written in `Library.setState` (`src/library.js`), the one place approval, admin publish, withdrawal and reinstatement all go through, inside the same `recorded` transaction as the status change and the audit line. A story that becomes published queues `publish`; a published story that stops being published queues `withdraw`. A rolled-back change leaves no row (tested by failing the audit insert). A repeat of the same op is no event, so repeated approval adds no row.
- Withdraw, reinstate, publish again at the same revision: the second `publish` gets the key suffix `:1` (then `:2`), because a receiver that dedupes by key would otherwise drop it.
- Targets are a code registry (`src/outbox-targets.js`). Only `spotlight` is registered and its delivery answers `{ blocked: 'not_configured' }` until ATL-21. A target answers `{ ok }`, `{ retry, code }` or `{ blocked }`. Tests inject targets with the `outboxTargets` Library option.
- Drain (`src/outbox.js` `drain`), run by the store's existing maintenance alarm as the job `outbox-drain` (`src/maintenance.js`; no second alarm). Batch of at most 25 rows (cap 100), one at a time, each outcome written before the next call. `retry`: attempts + 1, backoff 30 s doubling to one hour with plus or minus 20 percent jitter, `dead_letter` after 8 attempts. `blocked`: no attempt counted, back in one hour, row stays `pending` so nothing is lost before ATL-21. A target that throws is a retry with the code `target_error`; the message is dropped (it can hold client data).
- Superseded check before every call: a `publish` is sent only while the story is still published at that revision, a `withdraw` only while it is not, and only the newest row of a story and target is sent. Otherwise the row is closed as `delivered` with `last_error = 'superseded'` and the target is not called. The target builds its payload at delivery time, so a withdrawn or edited story is never shipped from a stale copy.
- One drain per store at a time (a second overlapping call returns `skipped: 'busy'`).
- Wake: a committed write that queued a row makes the job due and sets the alarm (`wakeOutbox` in `src/library-routes.js`), so delivery does not wait for the daily cron. The job asks for its next run at the earliest waiting row (`afterMs`, at most 15 minutes), so a 30 s backoff is not stretched to a quarter of an hour. Without alarms (Node tests, `dev/local-edge.mjs`) the full maintenance pass drains it.
- Admin: `GET /api/library/admin/outbox` gives counts by target and status and up to 50 dead letters (id, target, op, revision, record id, attempts, code, time). `POST /api/library/outbox/:id/replay` (admin, same tenant) moves a `dead_letter` row to `pending` with attempts 0 and writes an audit line (the outbox id only). A delivered or pending row is refused with 409, an unknown id or another tenant's row is 404. Origin and CSRF are the Worker's generic guard for every library POST; the Worker also spends a per-admin budget (`OUTBOX_REPLAY_HOUR`, 30 per hour, bucket `outbox-replay`) before the forward.

## Deviations from the plan, and why
- "Via MIGRATIONS": `MIGRATIONS` holds only named ALTER, DROP and trigger statements. New tables are created by `CREATE TABLE IF NOT EXISTS` in the schema block that runs on every open (the Vectorize pattern, `vx.DDL`), listed in `KNOWN_TABLES` and `KNOWN_INDEXES`, so existing stores gain the table on their next open.
- "Withdrawal or expiry transaction": there is no separate withdrawal transaction; `withdraw` calls `setState`. Expiry does not change a status today (the stale scan only invites), so there is nothing to hook. If expiry later withdraws a story it must go through `setState`.
- The key suffix for a repeat of the same op (above) is an addition.
- Admin counts are a new `GET /api/library/admin/outbox`, next to `admin/vectors`, not a change to `admin/scale`.
- `src/migration-plan.js`: the schema-coverage test needs a decision for every table. `outbox` is listed as not copied, with the reason below.

## Known gaps (follow-ups, none block ATL-21 design)
- Statuses that leave `published` outside `setState` queue no `withdraw`: a new revision of a published story (`upsert` resets the status), a merge, and an erasure scrub. The pending `publish` is superseded safely, but a target that already received the old revision is not told. ATL-21 needs these three paths to call `ob.queue`, or the drain to compare against what was delivered.
- Tenant migration (ATL-108) does not carry `outbox` rows. A row still pending in the global object stays there. Safe while the only target is blocked; before a target goes live, drain the global object first or copy the table.
- Delivered rows are never pruned. They are ids and hashes, bounded by approvals per tenant store; a retention rule is not decided.
- `admin/outbox` counts scan the table with GROUP BY. Fine at per-tenant store size.

## Tests
`deploy/cloudflare-edge/test/outbox.test.js` (schema and migration, same-transaction write, idempotency, rollback, registry, drain, backoff, dead letter, blocked, superseded, batch bound, alarm job, wake, admin counts, replay) and `test/outbox-worker.test.js` (CSRF, origin and rate limit at the Worker). All fakes.
