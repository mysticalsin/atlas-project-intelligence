# Restore runbook: point-in-time recovery of one LibraryStore object (ATL-112)

Status: built and tested locally against a fake storage. **Not yet run against Cloudflare.** The staging drill below needs Tony's go-ahead; nothing in this repository calls Cloudflare for it.

Decision of 2026-12-09 (Tony): the weekly R2 export is **not approved**. Point-in-time recovery (PITR) is the only recovery path.

## 1. The platform API, as verified

Verified on 2026-12-09 by reading the official pages (fetched as Markdown):

- https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/ (section "PITR (Point In Time Recovery) API")
- https://developers.cloudflare.com/durable-objects/api/state/ (`abort`)
- https://developers.cloudflare.com/durable-objects/best-practices/access-durable-objects-storage/

| Call | Signature | What it does |
|---|---|---|
| `ctx.storage.getCurrentBookmark()` | `Promise<string>` | A bookmark for the current point in time. |
| `ctx.storage.getBookmarkForTime(timestamp)` | `timestamp: number \| Date`, `Promise<string>` | A bookmark for approximately that time, which **must be within the last 30 days**. A number is read as `new Date(number)`. |
| `ctx.storage.onNextSessionRestoreBookmark(bookmark)` | `Promise<string>` | Arms the object so that **the next time it restarts** its storage matches the bookmark exactly. Returns a bookmark for the moment just before the restore, so a second restore to it **undoes** the first. |
| `ctx.abort(message?, { retryAlarm? })` | none | Resets the object immediately. The runtime logs an Error with the message; **application code cannot catch it**. The request in flight fails. An interrupted alarm retries unless `retryAlarm: false`. |

Caveats stated by the docs:

- PITR is **per object** and covers the whole SQLite database of that object, SQL tables and key-value data alike.
- Bookmarks are mostly alphanumeric, for example `0000007b-0000b26e-00001538-0c3e87bb37b3db5cc52eedb93cd3b96b`, and compare lexically in time order.
- The window is 30 days.
- **PITR is not supported in local development** (no durable change log locally), so `wrangler dev` and `dev/local-edge.mjs` cannot run a real restore.
- The docs' own example shows `getBookmarkForTime` without `await`, while the signature says `Promise<string>`. The code awaits it.

Not documented, so **unverified** (the staging drill measures them): how long the restart and restore take for a large object, whether `getBookmarkForTime` rounds to a point before or after the requested time, whether the object's alarm survives the restore (the code does not rely on it: the next cron tick re-arms it), what the caller sees when the object is aborted mid-request.

## 2. What the code does

Routes on the object (admin only: the Worker checks the role, CSRF and Origin; POSTs spend the per-admin `restore` bucket, `RL_RESTORE_HOUR`, default 6):

| Route | Effect |
|---|---|
| `GET /api/library/admin/restore` | switch state, whether PITR exists on this runtime, chain position, recorded rewinds. Same operator gate as the restore (below): in global routing a non-operator admin gets 403 `RESTORE_SCOPE` |
| `POST /api/library/admin/restore/dry-run` `{ at }` | the bookmark for that time, the chain position a restore would rewind from, what would happen. Changes nothing. Works with the switch off. A caller who is not allowed to restore gets `allowed: false` and `refusedBecause`, with no bookmark and no chain position. |
| `POST /api/library/admin/restore` `{ at, confirmBookmark, reason }` | the real restore. Refused (409 `RESTORE_DISABLED`) unless `ATLAS_RESTORE_ENABLED` is exactly `1`. Needs the bookmark from a dry run for the same `at`, and a reason. |
- **Who may restore (shared object).** With `LIBRARY_ROUTING` unset or `global`, the one library object holds every tenant, so a restore rewinds all of them. The real restore is then refused (403 `RESTORE_SCOPE`, logged as `RESTORE_REFUSED`) unless the admin belongs to the operator tenant named in `ATLAS_SYSTEM_TENANT`; with no operator tenant set, nobody can restore it. The dry run shows `allowed` and the reason. With `LIBRARY_ROUTING=tenant`, any verified admin restores only their own tenant's object.
| `POST /api/library/admin/restore/reconcile` `{ reason, undo, from: { n, head } }` | after the restart: records the rewind in the chain. Gated like the real restore (operator tenant in global routing, `ATLAS_RESTORE_ENABLED=1`) and accepted only for a restore that was really armed (see below) |
| `POST /api/library/admin/restore/witnesses` `{ witnesses: [{ n, head, at }] }` | classifies witness lines from the log against the chain. Same operator gate as the restore |

Which object: the object is chosen by the Worker with `libraryStub(env, <verified tenant>)` (ATL-107). A tenant in a header or in the body is ignored. With `LIBRARY_ROUTING=tenant` it is the tenant object of the admin's own verified tenant. With `global` it is the `global` object, **which holds every tenant's data**: restoring it rewinds all of them. Do not restore in global routing unless that is what you mean.

The real restore, in order: refuse unless the switch is on; validate `at` (past, within 30 days), `confirmBookmark`, `reason`; log `RESTORE_REQUESTED` (security log, event `audit_restore`: chain `n`, `head`, target `bookmark`, tenant hash); call `onNextSessionRestoreBookmark`; log `RESTORE_ARMED` (adds `undo`, the bookmark that undoes the restore); call `ctx.abort()`. The Worker also logs `RESTORE_FORWARDED` with the admin's pseudonymous `subj` before it forwards (who asked). The security log never carries the e-mail or the reason text. The object's own audit rows cannot hold the request, because the restore rewinds them; the security log is the durable record.

The browser sees an error for the real restore (the object was reset under the request). That is expected. Check with `GET .../restore` afterwards.

### The audit chain after a restore

The audit table, its checkpoint and its anchor live in the same database, so they rewind together and the chain verifies (shorter, consistent). What is now ahead is everything **outside** the database: the nightly witnesses `{ n, head }` in the security log (`audit_chain_witness`). A rewind must never be silent, so:

1. `reconcile` appends one signed chain row, action `chain rewound`, detail `{ fromN, fromHead, toN, restoredAt, reason }`, and logs `RESTORE_RECONCILED` and a fresh witness. It is refused unless all of these hold: the caller may restore this object (403 `RESTORE_SCOPE`), the switch is on (409 `RESTORE_DISABLED`), `from.n` is ahead of the chain (409 `NOT_A_REWIND`: it cannot excuse a truncation), and the restore ledger has an armed restore of this object whose `n`, `head` and `undo` equal what was sent (409 `NO_RESTORE_ARMED` when none, 409 `RESTORE_MISMATCH` when different). Each armed restore can be recorded once (409 `ALREADY_RECORDED`). If the row is written but the restore ledger does not confirm it, the answer is 502 `LEDGER_UNCONFIRMED`: run the same reconcile again until it answers `ALREADY_RECORDED`.
2. `witnesses` classifies each witness: `MATCH` (the row at position n has that head), `REWOUND_EXPLAINED` (it does not, but a recorded rewind covers it: the witness was taken **before** the restore, its `at` is earlier than `restoredAt`, and the object was at `fromN >= n` and went back to `toN < n`; at `n = fromN` the head must be `fromHead`), `UNEXPLAINED` (ahead of the chain, or no time given, or taken after the restore, and no record covers it), `MISMATCH` (inside the chain and different). Only the first two count as reconciled. Rows written after the restore are never explained: a witness from after the restore must match the live chain. `at` is the time on the witness line in the log (ISO 8601 or milliseconds); a witness with no `at` cannot be explained.

`fromN`, `fromHead` and `undo` come from the `RESTORE_REQUESTED` and `RESTORE_ARMED` lines in the security log (or from the dry run for the position).

**The proof that a restore happened (restore ledger).** The restore rewinds the object's own storage, so the object cannot remember that it was restored, and the security log is not readable from the Worker. Arming therefore writes a record into the **registry object** (`registry`, same class, never rewound by this route; one name/value row `restore:<object name>` in its `vector_state` table, no new table): `{ state, n, head, bookmark, undo, armedAt }`, with `n` and `head` the chain position before the restore. The ledger is written **before** the platform is armed; if it cannot be written, nothing is armed (500/502 `LEDGER_UNAVAILABLE`). `reconcile` claims the record with a compare-and-set in the registry object (synchronous, so atomic): the state must be `armed` or `claimed` and `n`, `head`, `undo` must match; it becomes `claimed`. The object then checks its own chain and writes the row in one synchronous step, and marks the record `recorded`, which is terminal: every later claim is refused `ALREADY_RECORDED`, even after the object was rolled back out of band to before its row. A `claimed` record can be claimed again, so a lost answer or a crash before the row never strands an armed restore. If writing the chain row fails the claim is released so the operator can retry. Residual: if the `record` call is lost (502 `LEDGER_UNCONFIRMED`), nobody retries, and the object is then rolled back out of band to before its row, a replay can record that rollback with the old arm; always retry until `ALREADY_RECORDED`. Residual: a restore that was armed but whose `ctx.abort()` never took effect leaves an armed record; `reconcile` then still needs `from.n` ahead of the live chain, so it cannot be used.

Review finding F1 (fixed): before this, reconcile ran before the operator gate and accepted any `from.n`; a tenant-B admin could write a signed "chain rewound" row for position 1,000,000 and later rows with wrong heads came back `REWOUND_EXPLAINED`. F11 (fixed): status, dry run and witnesses leaked the global chain position, head and bookmarks to any tenant admin in global routing.

## 3. Local rehearsal (no Cloudflare)

```
cd deploy/cloudflare-edge
node dev/restore-drill.mjs                 # 15 checks, exit 0 when all hold
node --test test/restore-pitr.test.js      # the same flows through the real Worker handle()
```

The fake storage (`test/fake-pitr-storage.js`) follows the documented contract. It proves the application logic. It does not prove the platform's restore.

## 4. Staging drill (needs Tony's go-ahead; not run)

Preconditions: a staging deployment with `LIBRARY_ROUTING=tenant`, at least two test tenants holding **synthetic** data only (never customer data), an admin account for one of them, `wrangler` logged in to the account that owns **staging**. Check which account first: `npx wrangler whoami`.

1. Seed and pick the recovery point. In tenant A save a few synthetic stories. Note the time as T1 (UTC). Wait a few minutes, then save two more stories (the "bad import"). Note the count in tenant A and in tenant B, and the chain position: `GET /api/library/admin/chain` as the tenant A admin and `GET /api/library/admin/restore`.
2. Make sure the nightly witness exists for the current chain (it is logged by the chain-verify job): `npx wrangler tail <staging-worker> --format json | grep audit_chain_witness`. If none, trigger the job as the system role the usual way. Save the line: its `n` and `head` are the witness that will be "ahead".
3. In the tenant A admin's browser console on the staging origin (this uses the signed-in session and its CSRF token; nothing leaves the browser):
   ```js
   const csrf = (await (await fetch('/api/bootstrap')).json()).csrf;
   const call = (p, body) => fetch('/api/library/admin/restore' + p, { method: 'POST', headers: { 'content-type': 'application/json', 'X-Atlas-CSRF': csrf }, body: JSON.stringify(body) }).then(r => r.json().then(j => [r.status, j]));
   const at = '<T1 plus 1 minute, ISO 8601 UTC>';
   const dry = await call('/dry-run', { at });   // read dry[1].bookmark, dry[1].chain, dry[1].wouldDo
   ```
   Check: `scope` says the tenant object of your own tenant; `bookmark` is non-empty; `chain.n` equals the chain position noted in step 1.
4. Try the real restore **with the switch off**: `await call('', { at, confirmBookmark: dry[1].bookmark, reason: 'staging drill' })`. Expect 409 `RESTORE_DISABLED`. Nothing changed.
5. Turn the switch on for staging only, redeploy staging: `npx wrangler deploy --var ATLAS_RESTORE_ENABLED:1` from `deploy/cloudflare-edge`, targeting the staging worker name and account. (Never production. Remember `--var` also overrides any other value of that name.)
6. Run the real restore: `await call('', { at, confirmBookmark: dry[1].bookmark, reason: 'staging drill' })`. Expect the request to fail or return an error (the object was reset). In `wrangler tail` expect, in order, `RESTORE_FORWARDED`, `RESTORE_REQUESTED`, `RESTORE_ARMED` (with `undo`). **Copy the `undo` bookmark now.**
7. Verify, as the tenant A admin: the two "bad import" stories are gone and the earlier ones are present; `GET /api/library/admin/restore` shows a lower `position.n`; `GET /api/library/admin/chain` is not damaged. As the tenant B admin: nothing changed (counts and `GET /api/library/admin/chain`). Run the chain verify job and confirm `audit_chain_ok` `CHAIN_VERIFIED`, no `audit_chain_break`.
8. The witness from step 2 is ahead: `await call('/witnesses', { witnesses: [{ n: <n>, head: '<head>', at: '<time on that log line>' }] })` returns `UNEXPLAINED` and `reconciled: false`. Expected, and it is meant to be loud.
9. Record the rewind: `await call('/reconcile', { reason: 'staging drill', undo: '<undo from RESTORE_ARMED>', from: { n: <fromN from RESTORE_REQUESTED>, head: '<32 hex from RESTORE_REQUESTED>' } })`. The switch must still be on. Then repeat the witnesses call with the witness's log time as `at` (it is earlier than the restore): `REWOUND_EXPLAINED`, `reconciled: true`. A second reconcile for the same rewind must answer 409 `ALREADY_RECORDED`. Also try a reconcile with a made-up `undo` (409 `RESTORE_MISMATCH`) and, from another tenant's admin in global routing, any restore route (403 `RESTORE_SCOPE`).
10. Record the measured numbers: seconds from the real restore request to the first successful read, object size (`GET /api/library/admin/scale`), and whether the object's alarm still fires (the next maintenance run in the tail). Update the unverified list above.
11. Turn the switch off again (redeploy staging without the variable) and confirm a real restore answers 409.

What to check, in one line each: only tenant A changed; the chain verifies; the old witness is reported until reconciled and explained after; `undo` was logged before the restart; no e-mail or reason text appears in the security log; the switch is off afterwards.

## 5. Rolling forward again (undoing a restore)

The `undo` bookmark in the `RESTORE_ARMED` line is the platform's way back: restoring to it returns the object to the state it had just before the first restore. **This route cannot do that**, because it accepts a time (in the past) and looks the bookmark up with `getBookmarkForTime`; `undo` is a bookmark for a moment the platform calls "technically in the future", so there is no time that yields it. Options:

1. Prefer prevention: do the dry run, check the stories and counts you expect to lose, and only then restore.
2. To roll forward, an operator with platform access arms `onNextSessionRestoreBookmark(<undo>)` from a one-off Worker script and calls `ctx.abort()`. That script does not exist in this repository and needs Tony's approval before anyone writes or runs it. The `undo` bookmark stays valid for the 30 day window.
3. If neither is acceptable, treat what was written after the recovery point as lost to the object and re-enter it from its sources.

After a roll forward the `chain rewound` row is gone again (it was written after the restore), and the witnesses logged before the first restore point at positions that exist again. Check with `witnesses`; the `RESTORE_*` lines stay in the security log as the record that both restores happened.

## 6. Residual risks

- **No off-platform backup.** R2 export was not approved. If Cloudflare loses an object, or the account is lost or locked, there is no copy outside Cloudflare. PITR also does not survive deletion of the object, a deleted Worker or Durable Object class migration that drops the class, or an account closure. Revisit when the R2 bucket is approved (`handoff/SCALE_PLAN_100K.md` section 5, Backups row).
- The window is 30 days. Damage found after that cannot be undone by this path.
- A restore removes **everything** written after the recovery point in that object, including erasures. If a person's erasure (privacy delete) happened after the recovery point, their data returns. After any restore, re-run erasure for every erasure request made since the recovery point (the security log lines `privacy_erase` have the times). This is a legal exposure; the DPO should be told before a restore in production.
- Consent receipts and withdrawals written after the recovery point are lost the same way.
- In global routing one restore rewinds every tenant.
- The Interview objects (per person), the registry object and the voice gate are separate objects and are not rewound by this route.
- The security log is the durable record of a restore. If the log sink retention is shorter than the window, the `fromN` and `fromHead` needed for `reconcile` may be gone; copy them from the dry run at the time of the restore.
- The restore ledger is one more place a restore depends on: if the registry object is unreachable, a restore is refused (nothing armed). The registry object is a separate object and is not covered by this route's PITR; it holds no story data.
- A witness's `at` is read from the log line by the operator who submits it; the route cannot check it. The proof of the restore itself (position, `undo`, once) does not depend on it.
- Untested against the real platform until the staging drill is run.
