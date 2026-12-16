# ATL-23 Idempotent inbound docks

Medium. A retried `POST /api/triggers` or `POST /api/directory/push` (a sender that timed out and tried again) must not repeat its work. Done when a replayed trigger creates no second invitation.

Main checked before this branch: `c56b5ab3`. Branch: `atl-23/idempotent-docks`. Contract for senders: `docs/INTEGRATIONS.md`, section *Idempotency-Key on the inbound docks*.

## What the research found (step 0)

- The trigger already deduplicates on a natural key: `Library.invite` returns the existing row for the same address, reason, project, reference and tenant while its status is `open` or `scheduled` (and a unique partial index `invitations_open_scope` backs it). Outreach rows are unique per invitation and channel, staffing rows per project and consultant.
- The claim "a replay creates a second invitation" holds only once the first invitation has left `open` or `scheduled` (the consultant dismissed it or marked it done). Then the same delivery, retried later, makes a new invitation. `test/inbound-replay.test.js` failed on main for exactly that case (2 invitations, expected 1) and passes now.
- The directory push already deduplicates on `batch` and `part` (`directory_import_parts` receipts, `PARTS_MISSING`, a finished batch refuses a repeat). A replayed part changed nothing before this work; that test is kept as a regression test.
- `docs/INTEGRATIONS.md` documented both contracts without any header. No live consumer is documented: the project-management connection is External and the DNA push is BLOCKED_EXTERNAL. The only senders in the repository are test scripts (`tests/reuse_browser.py` sends a trigger to the local edge; it now sends a key).
- Precedent: `outreach.idempotency_key` and `claimSend` (a claim written before the network call, an idempotency key on the row). The new table follows the same claim-first idea.

## Decisions

1. **Header required at the Worker, optional inside the library object.** The Worker is the only ingress. A call into `/api/library/trigger` with no key (dev tools, tests, the cron) runs as before. A key present but malformed is 400 there too.
2. **Table `inbound_keys(tenant, source, key, body_hash, status, response_status, created_at)`, UNIQUE(tenant, source, key).** `key` is the SHA-256 of the header value, so a sender that put an address in its key leaves no address in the row. `body_hash` is the SHA-256 of the raw request bytes, computed by the library object from the body it received (review fix L2: a hash forwarded by the Worker is not trusted and is no longer sent). Created with the other library tables, registered in `KNOWN_TABLES` and `KNOWN_INDEXES` (`inbound_keys_created`), written through a fixed housekeeping door `inbound-keys` (five statements).
3. **Migration: copied.** `inbound_keys` is in `migration-plan.js` `PLAN` (scope: tenant column). Reason: a sender that retries just after a tenant moves to its own object should still be recognised; the rows hold only hashes, so carrying them costs nothing in privacy. The generic plan-covers-schema test enforces the column list.
4. **Retention 7 days, 500 rows per slice.** `inbound-keys.js` `prune`, run by its own daily job `inbound-keys-prune` (`maintenance.js`). A slice deletes at most 500, oldest first, and the job reports not done while a full slice went, so it resumes after `budget.gapMs` and a backlog of any size clears the same day (review fix M1; the first version pruned 500 once a day from `outreach.daily`, which a busy tenant would outgrow).
5. **Semantics (Stripe style).** Same key and body: stored status plus `{ replayed: true }`, no rerun. Other body: 409 `IDEMPOTENCY_KEY_REUSED`. Only success (status below 400) is remembered; a throw or an error answer frees the key.
6. **Trigger is atomic; push is staged.** The trigger is synchronous, so claim, work and settle run in one `recorded` transaction: a crash leaves neither a key without its work nor work without its key. `importPart` cannot be wrapped: it commits a restage or a refusal and then answers 409 (`PARTS_MISSING`, the shrink guard), and one outer transaction would roll that back. So the push claims the key as `processing`, runs, then settles. A duplicate while `processing` is 409 `IDEMPOTENCY_IN_PROGRESS`; a claim older than 60 s (a crash) is taken over, which is safe because the push is idempotent on batch and part. This is the one deviation from "claim in the same transaction as the work".
7. **Order of checks in the Worker:** bearer, body size, system tenant, caller-named tenant, audit key, then the key header. A wrong secret stays 401 and a missing system tenant stays 503, as before. The refusal is logged as event `inbound_reject` with the code and status only.

## A bug found on the way

A first design wrapped `onTrigger` in the transaction without more. A failing first trigger on a fresh store rolled back the lazily created outreach tables while the module still believed they existed, so every later trigger on that object answered 500 until it restarted. The route now creates the outreach tables and builds the SCIM suppressor before the transaction. `test/inbound-replay.test.js` ("a failed request on a fresh store") covers it.

## Not done / open

- The replay answer carries no copy of the first answer (no invitation id). Storing the first answer would put an address in the table. A sender that needs the id can read it from the first response.
- A claim abandoned by a crash blocks the same key for up to 60 s on the push (409 in progress), then is taken over.
- `tests/reuse_browser.py` was edited (it sends the header) but not run: no Playwright here.
- No live call, no deploy. Senders must add the header before the connections are switched on.
