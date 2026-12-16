// ATL-20: the approval outbox (handoff/decisions/ATL-20-outbox.md). One row per (target, record, revision, op) says "tell this target that
// this record was published or withdrawn". The row is written inside the SAME transaction as the state change (setState), so a rolled-back
// approval leaves no row. A drain, run by the store's maintenance alarm, delivers the rows later, never inside a transaction.
// Delivery is at-least-once with an idempotency key; the receiver dedupes by that key. Together: exactly-once in effect.
// A row holds ids, a revision, an op, a hash and a code. No story text, no name, no address: the target builds its payload at delivery time.
// Same shape as the Vectorize outbox (src/vectors.js): fixed statements, bounded batches, backoff, dead letter.
import { sha256Hex } from './audit-chain.js';


export const MAX_ATTEMPTS = 8;               // failed deliveries before a row is dead-lettered (kept, visible, replayable by an admin)
export const DRAIN_DEFAULT = 25;             // rows delivered per drain call
const DRAIN_MAX = 100;
const BACKOFF_MS = 30 * 1000;
const BACKOFF_MAX_MS = 60 * 60 * 1000;
export const BLOCKED_MS = 60 * 60 * 1000;    // a target that is not configured yet: the row waits this long, nothing is lost, no attempt is counted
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
    // The tail is random, not a count of local rows: a count repeats after a migration, a restore or pruning, and a receiver that dedupes by key would drop the repeat.
    lib.exec(SQL.put, tenant, id, revision, t.name, op, hash, `${t.name}:${id}:${revision}:${op}:${lib.newId()}`, at, at);
    added++;
  }
  if (added) lib.outboxDirty = true; // the route wrapper wakes the drain job once the write has committed (a rolled-back write wakes it for nothing: harmless)
  return added;
}

// ---- drain ----
const iso = ms => new Date(ms).toISOString();
const clampBatch = n => Math.max(1, Math.min(DRAIN_MAX, Math.floor(Number(n)) || DRAIN_DEFAULT));
const codeOf = (v, fallback) => String(typeof v === 'string' ? v : fallback).toLowerCase().replace(/[^a-z0-9_:.-]/g, '').slice(0, 48) || fallback;
const note = (lib, name, values) => { try { lib.metric?.(name, values); } catch { /* a metric never breaks a drain */ } };
const running = new WeakSet(); // one drain per store at a time: two overlapping drains would send the same row twice

// Is this row still true? A publish is only sent while the story is published at that revision, a withdraw only while it is not, and only the
// newest row of a story and target is sent: an older one is closed as `superseded`. The target builds its payload at delivery time, so a
// withdrawn or edited story is never shipped from a stale copy.
function current(lib, row) {
  if (lib.rows('SELECT 1 AS x FROM outbox WHERE record_id = ? AND target = ? AND id > ? LIMIT 1', row.record_id, row.target, row.id)[0]) return false;
  const story = lib.rows('SELECT status, revision, merged_into FROM refs WHERE id = ?', row.record_id)[0];
  const live = !!story && story.status === 'published' && Number(story.revision) === Number(row.revision) && !story.merged_into;
  return row.op === 'publish' ? live : !live;
}
function settle(answer) {
  if (answer?.ok === true) return { kind: 'ok' };
  if (answer?.retry) return { kind: 'retry', code: codeOf(answer.code, 'retry') };
  if (answer?.blocked) return { kind: 'blocked', code: codeOf(answer.blocked === true ? answer.code : answer.blocked, 'blocked') };
  return { kind: 'retry', code: 'bad_answer' };
}

// Delivers up to `limit` due rows, one at a time, writing each outcome before the next call (a crash repeats at most one delivery, and the
// idempotency key lets the receiver ignore it). retry: attempts + 1, backoff 30 s doubling to an hour with +-20% jitter, dead letter after
// MAX_ATTEMPTS. blocked (target not configured): no attempt counted, back in an hour. The delivered answer of a target is never stored, only a code.
export async function drain(lib, { limit = DRAIN_DEFAULT, random = Math.random } = {}) {
  const result = { delivered: 0, superseded: 0, retried: 0, dead: 0, blocked: 0, pending: 0 };
  if (running.has(lib)) return { ...result, skipped: 'busy' };
  running.add(lib);
  try {
    const now = lib.now(), t = Date.parse(now);
    const due = lib.rows("SELECT id, tenant, record_id, revision, target, op, payload_hash, idempotency_key, attempts FROM outbox WHERE status = 'pending' AND next_at <= ? ORDER BY next_at, id LIMIT ?", now, clampBatch(limit));
    for (const row of due) {
      if (!current(lib, row)) { lib.housekeeping('outbox', () => lib.exec(SQL.done, 'superseded', now, row.id)); result.superseded++; continue; }
      const target = lib.outboxTargets.find(x => x.name === row.target);
      let outcome;
      if (typeof target?.deliver !== 'function') outcome = { kind: 'blocked', code: 'unknown_target' };
      else {
        try { outcome = settle(await target.deliver({ ...row, attempt: row.attempts + 1 }, { now })); }
        catch { outcome = { kind: 'retry', code: 'target_error' }; }
      }
      if (outcome.kind === 'ok') { lib.housekeeping('outbox', () => lib.exec(SQL.done, '', now, row.id)); result.delivered++; }
      else if (outcome.kind === 'blocked') { lib.housekeeping('outbox', () => lib.exec(SQL.wait, iso(t + BLOCKED_MS), outcome.code, row.id)); result.blocked++; }
      else {
        const attempts = row.attempts + 1, dead = attempts >= MAX_ATTEMPTS;
        const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_MS * 2 ** (attempts - 1)) * (0.8 + 0.4 * Math.min(1, Math.max(0, random())));
        lib.housekeeping('outbox', () => lib.exec(SQL.retry, attempts, iso(t + Math.round(delay)), outcome.code, dead ? 'dead_letter' : 'pending', row.id));
        result.retried++; if (dead) result.dead++;
      }
    }
    result.pending = Number(lib.rows("SELECT COUNT(*) AS n FROM outbox WHERE status = 'pending'")[0].n);
    result.due = Number(lib.rows("SELECT COUNT(*) AS n FROM outbox WHERE status = 'pending' AND next_at <= ?", lib.now())[0].n);
    result.nextAt = lib.rows("SELECT MIN(next_at) AS at FROM outbox WHERE status = 'pending'")[0].at || null;
    // Quiet when all is well; one numbers-only line when something failed or was dead-lettered.
    if (result.dead || result.retried) note(lib, 'outbox_drain', { delivered: result.delivered, retried: result.retried, dead: result.dead });
    return result;
  } finally { running.delete(lib); }
}

// ---- admin: counts and replay (numbers, ids and codes only; never a payload) ----
export function status(lib) {
  const targets = [];
  for (const r of lib.rows('SELECT target, status, COUNT(*) AS n FROM outbox GROUP BY target, status ORDER BY target')) {
    let t = targets.find(x => x.target === r.target);
    if (!t) targets.push(t = { target: r.target, pending: 0, delivered: 0, dead_letter: 0 });
    t[r.status] = Number(r.n);
  }
  const deadLetters = lib.rows("SELECT id, target, op, revision, record_id AS recordId, attempts, last_error AS lastError, created_at AS createdAt FROM outbox WHERE status = 'dead_letter' ORDER BY id LIMIT 50")
    .map(r => ({ ...r, revision: Number(r.revision), attempts: Number(r.attempts) }));
  return { targets, deadLetters };
}
// A dead letter goes back to pending with attempts 0. A row that is delivered (or still pending) is refused: replaying a delivered row would
// send it twice. Runs in `recorded`, so the audit line (an outbox id, no content) and the change are one transaction.
export function replay(lib, user, id) {
  const n = Number(id);
  if (!Number.isSafeInteger(n) || n < 1) throw Object.assign(new Error('Not found.'), { status: 404 });
  const row = lib.rows('SELECT id, tenant, status FROM outbox WHERE id = ?', n)[0];
  const mine = String(user?.tenant || '').toLowerCase();
  if (!row || (user?.tenantEnforced === true && row.tenant && row.tenant !== mine)) throw Object.assign(new Error('Not found.'), { status: 404 });
  if (row.status !== 'dead_letter') throw Object.assign(new Error('Only a dead-lettered row can be replayed.'), { status: 409 });
  lib.recorded(() => {
    lib.exec(SQL.replay, lib.now(), n);
    if (Number(lib.rows('SELECT changes() AS n')[0]?.n || 0) !== 1) throw Object.assign(new Error('This row changed. Look again.'), { status: 409 });
    lib.log('library', user.email, 'outbox replay', 'outbox ' + n);
  });
  return { id: n, status: 'pending' };
}
