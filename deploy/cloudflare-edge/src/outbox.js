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
  'CREATE INDEX IF NOT EXISTS outbox_admin ON outbox(status, tenant, target)', // the admin counts: a bounded read of this index
]);
export const TABLES = Object.freeze(['outbox']);
export const INDEXES = Object.freeze(['outbox_due', 'outbox_record', 'outbox_admin']);

const parseState = text => { try { return JSON.parse(text || '{}') || {}; } catch { return {}; } };

// ---- write path ----
// Call inside `recorded` (or the erasure transaction), AFTER the refs row changed. It compares what the outbox last told each target about this story
// (the newest row for the story and target, across revisions) with the live row, and queues what is missing:
//   live (published, not merged) and the target was never told, or was last told a withdraw, or was told an older revision: `publish`
//   live and `force` (the text changed in place at the same revision, an erasure scrub) and the last publish was delivered: `publish` again
//   not live and the last row says publish: `withdraw` (an edit that reset the approvals, a withdrawal, a merge, an erasure all land here)
// `was` is a hint for a story published before the outbox existed (no row at all): it was published a moment ago, so a withdraw is queued.
// A repeat of the same fact adds nothing. Each row has its own random key tail, so a receiver that dedupes by key never drops a legitimate repeat.
export function sync(lib, id, { force = false, was = false } = {}) {
  const targets = lib.outboxTargets;
  if (!targets?.length) return 0;
  const story = lib.rows('SELECT id, status, revision, merged_into, content_hash, tenant, state FROM refs WHERE id = ?', String(id))[0];
  if (!story) return 0;
  const live = story.status === 'published' && !story.merged_into, current = Number(story.revision);
  const tenant = String(story.tenant || parseState(story.state).tenant || '').trim().toLowerCase(), at = lib.now();
  let added = 0;
  for (const t of targets) {
    const latest = lib.rows('SELECT op, revision, status FROM outbox WHERE record_id = ? AND target = ? ORDER BY id DESC LIMIT 1', story.id, t.name)[0];
    let op = null, revision = current;
    if (live) {
      if (!latest || latest.op === 'withdraw' || Number(latest.revision) !== current || (force && latest.status === 'delivered')) op = 'publish';
    } else if (latest?.op === 'publish') { op = 'withdraw'; revision = Number(latest.revision); }
    else if (!latest && was) op = 'withdraw';
    if (!op) continue;
    const hash = sha256Hex(['atlas-outbox', story.id, revision, op, story.content_hash || ''].join('|'));
    // The tail is random, not a count of local rows: a count repeats after a migration, a restore or pruning, and a receiver that dedupes by key would drop the repeat.
    lib.exec(SQL.put, tenant, story.id, revision, t.name, op, hash, `${t.name}:${story.id}:${revision}:${op}:${lib.newId()}`, at, at);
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
      if (typeof target?.deliver !== 'function') outcome = { kind: 'dead', code: 'unknown_target' }; // the code no longer knows this target: waiting would never end, so an admin sees it and decides
      else {
        try { outcome = settle(await target.deliver({ ...row, attempt: row.attempts + 1 }, { now })); }
        catch { outcome = { kind: 'retry', code: 'target_error' }; }
      }
      if (outcome.kind === 'dead') { lib.housekeeping('outbox', () => lib.exec(SQL.retry, row.attempts, now, outcome.code, 'dead_letter', row.id)); result.dead++; }
      else if (outcome.kind === 'ok') { lib.housekeeping('outbox', () => lib.exec(SQL.done, '', now, row.id)); result.delivered++; }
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
// Under tenant enforcement an admin sees only the rows of their own tenant (a global object holds every tenant); a row with no tenant is never shown.
// Without enforcement (the local sandbox) and without a user (internal callers) nothing is filtered.
const scopeOf = user => (user?.tenantEnforced === true ? { sql: ' AND tenant = ?', args: [String(user.tenant || '').trim().toLowerCase() || '\u0000'] } : { sql: '', args: [] });
// The admin counts read at most COUNT_CAP + 1 rows per status from the covering index outbox_admin (status, tenant, target): delivered rows grow with the
// approvals of a tenant and are not pruned, so the count must not scan them all. A status that hit the cap is listed in `capped` and shows COUNT_CAP.
export const COUNT_CAP = 10000;
export const countSql = scoped => `SELECT target, COUNT(*) AS n FROM (SELECT target FROM outbox WHERE status = ?${scoped ? ' AND tenant = ?' : ''} LIMIT ?) GROUP BY target ORDER BY target`;
const DEAD_ALL = "SELECT id, target, op, revision, record_id AS recordId, attempts, last_error AS lastError, created_at AS createdAt FROM outbox WHERE status = 'dead_letter' ORDER BY id LIMIT 50";
const DEAD_SCOPED = "SELECT id, target, op, revision, record_id AS recordId, attempts, last_error AS lastError, created_at AS createdAt FROM outbox WHERE status = 'dead_letter' AND tenant = ? ORDER BY id LIMIT 50";
export function status(lib, user) {
  const scope = scopeOf(user), targets = [], capped = [];
  for (const st of STATUSES) {
    const rows = lib.rows(countSql(!!scope.args.length), st, ...scope.args, COUNT_CAP + 1);
    let seen = 0;
    for (const r of rows) {
      let t = targets.find(x => x.target === r.target);
      if (!t) targets.push(t = { target: r.target, pending: 0, delivered: 0, dead_letter: 0 });
      t[st] = Number(r.n); seen += Number(r.n);
    }
    if (seen > COUNT_CAP) {
      capped.push(st);
      const top = rows.reduce((a, r) => (Number(r.n) > Number(a.n) ? r : a), rows[0]);
      targets.find(x => x.target === top.target)[st] -= seen - COUNT_CAP; // the read stopped at COUNT_CAP + 1 rows: show the cap, not a figure that looks exact
    }
  }
  targets.sort((a, b) => (a.target < b.target ? -1 : 1));
  const deadLetters = (scope.args.length ? lib.rows(DEAD_SCOPED, ...scope.args) : lib.rows(DEAD_ALL))
    .map(r => ({ ...r, revision: Number(r.revision), attempts: Number(r.attempts) }));
  return { targets, deadLetters, ...(capped.length ? { capped } : {}) };
}
// A dead letter goes back to pending with attempts 0. A row that is delivered (or still pending) is refused: replaying a delivered row would
// send it twice. Runs in `recorded`, so the audit line (an outbox id, no content) and the change are one transaction.
export function replay(lib, user, id) {
  const n = Number(id);
  if (!Number.isSafeInteger(n) || n < 1) throw Object.assign(new Error('Not found.'), { status: 404 });
  const row = lib.rows('SELECT id, tenant, status FROM outbox WHERE id = ?', n)[0];
  const mine = String(user?.tenant || '').trim().toLowerCase();
  if (!row || (user?.tenantEnforced === true && (!mine || row.tenant !== mine))) throw Object.assign(new Error('Not found.'), { status: 404 });
  if (row.status !== 'dead_letter') throw Object.assign(new Error('Only a dead-lettered row can be replayed.'), { status: 409 });
  lib.recorded(() => {
    lib.exec(SQL.replay, lib.now(), n);
    if (Number(lib.rows('SELECT changes() AS n')[0]?.n || 0) !== 1) throw Object.assign(new Error('This row changed. Look again.'), { status: 409 });
    lib.log('library', user.email, 'outbox replay', 'outbox ' + n);
  });
  lib.outboxDirty = true; // the route wrapper wakes the drain job, so the replayed row does not wait for the daily cron
  return { id: n, status: 'pending' };
}
