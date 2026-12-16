// ATL-23: Idempotency-Key storage for the two inbound docks (POST /api/triggers and POST /api/directory/push).
// One row per (tenant, source, key). The row holds a hash of the key, a hash of the request body, a status and a time. It never holds a body,
// an address, a name or the key itself, so retention is a matter of size, not of privacy. Pure module: library.js takes STATEMENTS from here.
export const RETENTION_MS = 7 * 86400000; // a sender that retries for longer than a week is a new request
export const PRUNE_BATCH = 500; // rows one sweep may delete; the daily job runs again tomorrow

const PRUNE = 'DELETE FROM inbound_keys WHERE rowid IN (SELECT rowid FROM inbound_keys WHERE created_at < ? ORDER BY created_at LIMIT ?)';
// The statements the 'inbound-keys' housekeeping door allows. Nothing here reads or writes any other table.
export const STATEMENTS = Object.freeze([PRUNE]);

// Delete up to `limit` keys older than the retention. Returns how many went. Oldest first, so a backlog is worked off in order.
export function prune(lib, now = lib.now(), limit = PRUNE_BATCH) {
  const cutoff = new Date(Date.parse(now) - RETENTION_MS).toISOString(), batch = Math.max(1, Math.min(Math.trunc(Number(limit)) || PRUNE_BATCH, PRUNE_BATCH));
  const due = Math.min(batch, Number(lib.rows('SELECT COUNT(*) AS n FROM (SELECT 1 FROM inbound_keys WHERE created_at < ? LIMIT ?)', cutoff, batch)[0].n));
  if (!due) return 0;
  lib.housekeeping('inbound-keys', () => lib.exec(PRUNE, cutoff, batch));
  return due;
}
