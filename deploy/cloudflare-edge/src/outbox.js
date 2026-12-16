// ATL-20: the approval outbox (handoff/decisions/ATL-20-outbox.md). One row per (target, record, revision, op) says "tell this target that
// this record was published or withdrawn". The row is written inside the SAME transaction as the state change (setState), so a rolled-back
// approval leaves no row. A drain, run by the store's maintenance alarm, delivers the rows later, never inside a transaction.
// Delivery is at-least-once with an idempotency key; the receiver dedupes by that key. Together: exactly-once in effect.
// A row holds ids, a revision, an op, a hash and a code. No story text, no name, no address: the target builds its payload at delivery time.
// Same shape as the Vectorize outbox (src/vectors.js): fixed statements, bounded batches, backoff, dead letter.
import { sha256Hex } from './audit-chain.js';


const MAX_ATTEMPTS = 8;               // failed deliveries before a row is dead-lettered (kept, visible, replayable by an admin)
const DRAIN_DEFAULT = 25;             // rows delivered per drain call
const DRAIN_MAX = 100;
const BACKOFF_MS = 30 * 1000;
const BACKOFF_MAX_MS = 60 * 60 * 1000;
const BLOCKED_MS = 60 * 60 * 1000;    // a target that is not configured yet: the row waits this long, nothing is lost, no attempt is counted
const OPS = Object.freeze(['publish', 'withdraw']);
const STATUSES = Object.freeze(['pending', 'delivered', 'dead_letter']);

// The statements this module runs: the writes inside `recorded` (setState) and the 'outbox' housekeeping door (the drain, the replay).
export const SQL = Object.freeze({
  put: `INSERT INTO outbox (tenant, record_id, revision, target, op, payload_hash, idempotency_key, status, attempts, next_at, last_error, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, '', ?) ON CONFLICT(idempotency_key) DO NOTHING`,
  done: "UPDATE outbox SET status = 'delivered', last_error = ?, delivered_at = ? WHERE id = ? AND status = 'pending'",
  retry: "UPDATE outbox SET attempts = ?, next_at = ?, last_error = ?, status = ? WHERE id = ? AND status = 'pending'",
  wait: "UPDATE outbox SET next_at = ?, last_error = ? WHERE id = ? AND status = 'pending'",
  replay: "UPDATE outbox SET status = 'pending', attempts = 0, next_at = ?, last_error = '' WHERE id = ? AND status = 'dead_letter'",
});
export const HOUSEKEEPING = Object.freeze(Object.values(SQL));
export const DDL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant TEXT NOT NULL DEFAULT '', record_id TEXT NOT NULL, revision INTEGER NOT NULL,
    target TEXT NOT NULL, op TEXT NOT NULL, payload_hash TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT NOT NULL, last_error TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, delivered_at TEXT)`,
  'CREATE INDEX IF NOT EXISTS outbox_due ON outbox(status, next_at, id)',
  'CREATE INDEX IF NOT EXISTS outbox_record ON outbox(record_id, target, revision, id)',
]);
export const TABLES = Object.freeze(['outbox']);
export const INDEXES = Object.freeze(['outbox_due', 'outbox_record']);

const verifiedTenant = row => String(row?.tenant || row?.state?.tenant || '').trim().toLowerCase();

// ---- write path ----
// Call inside `recorded`, after the status column changed (Library.setState). `row` is the story as read BEFORE the change (row.storedStatus is
// the old status), `status` the new one. A story that becomes published queues `publish`; a published story that stops being published (withdrawn,
// or any other leave) queues `withdraw`. Nothing else queues. One row per (target, record, revision, op) in a row of events: a repeat of the same
// op is no event, and the same op again after the opposite one (withdraw, reinstate) gets the key suffix `:n` so the receiver treats it as new.
export function queue(lib, row, status) {
  const targets = lib.outboxTargets;
  if (!targets?.length || !row) return 0;
  const was = row.storedStatus === 'published', now = status === 'published';
  const op = now && !was ? 'publish' : was && !now ? 'withdraw' : null;
  if (!op) return 0;
  const id = String(row.id), revision = Number(row.revision), tenant = verifiedTenant(row), at = lib.now();
  const hash = sha256Hex(['atlas-outbox', id, revision, op, row.content_hash || ''].join('|'));
  let added = 0;
  for (const t of targets) {
    const latest = lib.rows('SELECT op FROM outbox WHERE record_id = ? AND target = ? AND revision = ? ORDER BY id DESC LIMIT 1', id, t.name, revision)[0];
    if (latest?.op === op) continue;
    const n = Number(lib.rows('SELECT COUNT(*) AS n FROM outbox WHERE record_id = ? AND target = ? AND revision = ? AND op = ?', id, t.name, revision, op)[0].n);
    lib.exec(SQL.put, tenant, id, revision, t.name, op, hash, `${t.name}:${id}:${revision}:${op}${n ? ':' + n : ''}`, at, at);
    added++;
  }
  return added;
}
