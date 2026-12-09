// ATL-104: story embeddings in Cloudflare Vectorize (handoff/decisions/ATL-104-vectorize.md).
// Vectorize is a CANDIDATE GENERATOR ONLY. It returns story ids. Every id is re-read from SQLite and must pass Library.access()
// before it is used or shown, so a Vectorize result can never widen access. Nothing sensitive is stored there: the vector, the
// status, a published flag. No title, client name, text or email. The embedding stays in SQLite (fallback and backfill source).
//
// Write path: a story write puts one row in `vector_outbox` inside the SAME transaction as the write (touchVector). The call to
// Vectorize is made later by `drain`, never inside a transaction. The latest op per story wins (one row per story).
// Read path: `candidateIds` asks Vectorize in the tenant's namespace; the caller reads those rows plus the stories written in
// the last RECENT_MS (Vectorize writes are eventually consistent) and applies access().
// Backfill: `backfillSlice` queues the stories of one tenant, newest first, a bounded slice at a time, with a stored cursor.
// A tenant is `ready` (read by Vectorize) only when its whole backfill is queued AND its outbox is empty (all pushed).
import { sha256Hex } from './audit-chain.js';
import { TENANT_ID } from './authz.js';

export const MAX_ATTEMPTS = 8;          // after this many failed pushes a story is dead-lettered (kept, visible in vectorStatus, not retried)
export const DRAIN_DEFAULT = 500;       // stories pushed per drain call; the hard cap is Vectorize's 1000 per Worker upsert
export const DRAIN_MAX = 1000;
export const BACKFILL_DEFAULT = 500;    // stories queued per backfill slice
export const RECENT_MS = 2 * 60 * 1000; // p99 time for a write to become queryable (Cloudflare docs, 2026-12-09)
export const TOP_K = 100;               // the most Vectorize returns without values or metadata
export const NEIGHBOURS = 20;           // duplicate check: nearest neighbours asked for
export const RECENT_CAP = 200;          // most recently written stories added to the candidate set
const BACKOFF_MS = 30 * 1000, BACKOFF_MAX_MS = 60 * 60 * 1000;
const DONE = 'DONE';
const ID_OK = /^[A-Za-z0-9_-]{1,64}$/;

// The namespace is a hash of the tenant id: at most 64 bytes, never the raw tenant, same for a tenant every time.
export function namespaceFor(tenant) {
  return 't' + sha256Hex('atlas-vector-namespace|' + String(tenant || '').trim().toLowerCase()).slice(0, 40);
}
// A story id up to 64 bytes of URL-safe characters is its own vector id. Anything else gets a stable hash, and the mapping is stored.
export function vectorIdFor(id) {
  const text = String(id);
  return ID_OK.test(text) ? { vid: text, mapped: false } : { vid: 'h' + sha256Hex('atlas-vector-id|' + text).slice(0, 48), mapped: true };
}

// The statements this module runs under the 'vector-outbox' housekeeping door, and the ones the story writes run inside `recorded`.
export const SQL = Object.freeze({
  put: 'INSERT OR REPLACE INTO vector_outbox (id, tenant, op, attempts, next_at, dead, enqueued_at) VALUES (?, ?, ?, 0, ?, 0, ?)',
  map: 'INSERT OR REPLACE INTO vector_ids (vid, id) VALUES (?, ?)',
  tenant: "INSERT OR IGNORE INTO vector_backfill (tenant, cursor, ready) VALUES (?, '', 0)",
  done: 'DELETE FROM vector_outbox WHERE seq IN (SELECT value FROM json_each(?))',
  retry: 'UPDATE vector_outbox SET attempts = ?, next_at = ?, dead = ? WHERE seq = ?',
  cursor: 'UPDATE vector_backfill SET cursor = ? WHERE tenant = ?',
  ready: 'UPDATE vector_backfill SET ready = 1, ready_at = ? WHERE tenant = ?',
  state: 'INSERT OR REPLACE INTO vector_state (name, value) VALUES (?, ?)',
});
export const HOUSEKEEPING = Object.freeze(Object.values(SQL));
export const DDL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS vector_outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, tenant TEXT NOT NULL, op TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT NOT NULL, dead INTEGER NOT NULL DEFAULT 0, enqueued_at TEXT)`,
  'CREATE INDEX IF NOT EXISTS vector_outbox_due ON vector_outbox(dead, next_at, seq)',
  'CREATE INDEX IF NOT EXISTS vector_outbox_tenant ON vector_outbox(tenant)',
  'CREATE TABLE IF NOT EXISTS vector_ids (vid TEXT PRIMARY KEY, id TEXT NOT NULL)',
  "CREATE TABLE IF NOT EXISTS vector_backfill (tenant TEXT PRIMARY KEY, cursor TEXT NOT NULL DEFAULT '', ready INTEGER NOT NULL DEFAULT 0, ready_at TEXT)",
  'CREATE TABLE IF NOT EXISTS vector_state (name TEXT PRIMARY KEY, value TEXT)',
  // The duplicate check finds "same project id" by this index instead of reading every story of the tenant.
  "CREATE INDEX IF NOT EXISTS refs_t_project ON refs(lower(COALESCE(tenant, '')), lower(json_extract(data, '$.details.projectId'))) WHERE merged_into IS NULL AND json_extract(data, '$.details.projectId') != ''",
]);
export const TABLES = Object.freeze(['vector_outbox', 'vector_ids', 'vector_backfill', 'vector_state']);
export const INDEXES = Object.freeze(['vector_outbox_due', 'vector_outbox_tenant', 'refs_t_project']);

const verified = tenant => TENANT_ID.test(String(tenant || '').toLowerCase());
const iso = ms => new Date(ms).toISOString();
const plus = (at, ms) => iso(Date.parse(at) + ms);
const json = v => JSON.stringify(v);
const note = (lib, name, values) => { try { lib.metric?.(name, values); } catch { /* a metric never breaks a write or a read */ } };

// ---- write path ----
// Call inside `recorded` (or a housekeeping door that lists SQL.put). op: 'upsert' | 'delete'. No Vectorize call here.
export function touch(lib, id, op = 'upsert') {
  if (!lib.vectors) return false;
  const row = lib.rows('SELECT lower(COALESCE(tenant, \'\')) AS tenant FROM refs WHERE id = ?', String(id))[0];
  if (!row || !verified(row.tenant)) return false; // a story with no verified tenant is never read through Vectorize
  const { vid, mapped } = vectorIdFor(id);
  if (mapped) lib.exec(SQL.map, vid, String(id));
  lib.exec(SQL.tenant, row.tenant);
  lib.exec(SQL.put, String(id), row.tenant, op === 'delete' ? 'delete' : 'upsert', lib.now(), lib.now());
  return true;
}

// ---- drain ----
const clampBatch = n => Math.max(1, Math.min(DRAIN_MAX, Math.floor(Number(n)) || DRAIN_DEFAULT));
const emptyResult = (extra = {}) => ({ pushed: 0, deleted: 0, failed: 0, dead: 0, pending: 0, ...extra });
// Pushes up to `limit` due outbox rows. A failed call keeps its rows with attempts + 1 and a later next_at (30 s, 60 s, 120 s ... up to
// an hour); after MAX_ATTEMPTS the row is dead-lettered. A story whose embedding is unusable is dead-lettered at once.
export async function drain(lib, { limit = DRAIN_DEFAULT } = {}) {
  if (!lib.vectors) return emptyResult({ skipped: 'no binding' });
  const now = lib.now();
  const due = lib.rows('SELECT seq, id, tenant, op, attempts FROM vector_outbox WHERE dead = 0 AND next_at <= ? ORDER BY next_at, seq LIMIT ?', now, clampBatch(limit));
  const result = emptyResult();
  if (due.length) {
    const wantRows = due.filter(d => d.op === 'upsert').map(d => d.id);
    const rows = new Map(wantRows.length ? lib.rows("SELECT id, status, embedding, merged_into, lower(COALESCE(tenant, '')) AS tenant FROM refs WHERE id IN (SELECT value FROM json_each(?))", json(wantRows)).map(r => [r.id, r]) : []);
    const dims = lib.vectorDimensions;
    const puts = [], gone = [], skip = [], bad = [];
    for (const d of due) {
      if (d.op === 'delete') { gone.push(d); continue; }
      const r = rows.get(d.id);
      if (!r || r.merged_into) { gone.push(d); continue; }       // the story left the library: it leaves the index
      if (!r.embedding) { skip.push(d); continue; }                // nothing to push yet; index() queues it again when it embeds
      let values = null;
      try { values = JSON.parse(r.embedding); } catch { values = null; }
      if (!Array.isArray(values) || values.length !== dims || !values.every(Number.isFinite)) { bad.push(d); continue; }
      puts.push({ d, vector: { id: vectorIdFor(d.id).vid, namespace: namespaceFor(r.tenant), values, metadata: { status: String(r.status || ''), published: r.status === 'published' } } });
    }
    const finished = [...skip.map(d => d.seq)], failed = [];
    if (puts.length) {
      try { await lib.vectors.upsert(puts.map(p => p.vector)); finished.push(...puts.map(p => p.d.seq)); result.pushed += puts.length; }
      catch { failed.push(...puts.map(p => p.d)); }
    }
    if (gone.length) {
      try { await lib.vectors.deleteByIds(gone.map(d => vectorIdFor(d.id).vid)); finished.push(...gone.map(d => d.seq)); result.deleted += gone.length; }
      catch { failed.push(...gone.map(d => d)); }
    }
    lib.housekeeping('vector-outbox', () => {
      if (finished.length) lib.exec(SQL.done, json(finished));
      for (const d of bad) { lib.exec(SQL.retry, MAX_ATTEMPTS, now, 1, d.seq); result.dead++; }
      for (const d of failed) {
        const attempts = d.attempts + 1, dead = attempts >= MAX_ATTEMPTS ? 1 : 0;
        lib.exec(SQL.retry, attempts, plus(now, Math.min(BACKOFF_MAX_MS, BACKOFF_MS * 2 ** (attempts - 1))), dead, d.seq);
        result.failed++; if (dead) result.dead++;
      }
    });
    // Quiet when all is well (a drain follows every write); one numbers-only line when a call failed or a story was dead-lettered.
    if (result.failed || result.dead) note(lib, 'vector_drain', { pushed: result.pushed, deleted: result.deleted, failed: result.failed, dead: result.dead });
  }
  result.pending = Number(lib.rows('SELECT COUNT(*) AS n FROM vector_outbox WHERE dead = 0')[0].n);
  return result;
}

// ---- backfill ----
// Queues one bounded slice of one tenant. The stories of a tenant are walked newest first by the (updated_at, id) index; the cursor
// is the last (updated_at, id) queued. A story written after the cursor passed is queued by its own write. Resumable: the cursor is stored.
export function backfillSlice(lib, limit = BACKFILL_DEFAULT) {
  if (!lib.vectors) return { queued: 0, complete: false, skipped: 'no binding' };
  const n = Math.max(1, Math.min(BACKFILL_DEFAULT * 2, Math.floor(Number(limit)) || BACKFILL_DEFAULT));
  if (lib.rows("SELECT value FROM vector_state WHERE name = 'discovered'")[0]?.value !== '1') {
    const tenants = lib.rows("SELECT DISTINCT lower(COALESCE(tenant, '')) AS tenant FROM refs").map(r => r.tenant).filter(verified);
    lib.housekeeping('vector-outbox', () => { for (const t of tenants) lib.exec(SQL.tenant, t); lib.exec(SQL.state, 'discovered', '1'); });
  }
  const todo = lib.rows("SELECT tenant, cursor FROM vector_backfill WHERE ready = 0 AND cursor != ? ORDER BY tenant LIMIT 1", DONE)[0];
  if (!todo) return { queued: 0, complete: true };
  const at = todo.cursor ? todo.cursor.indexOf('|') : -1;
  const after = at < 0 ? null : [todo.cursor.slice(0, at), todo.cursor.slice(at + 1)];
  const rows = after
    ? lib.rows("SELECT id, updated_at, embedding IS NOT NULL AS has FROM refs INDEXED BY refs_t_upd_id WHERE lower(COALESCE(tenant, '')) = ? AND merged_into IS NULL AND (updated_at, id) < (?, ?) ORDER BY updated_at DESC, id DESC LIMIT ?", todo.tenant, after[0], after[1], n)
    : lib.rows("SELECT id, updated_at, embedding IS NOT NULL AS has FROM refs INDEXED BY refs_t_upd_id WHERE lower(COALESCE(tenant, '')) = ? AND merged_into IS NULL ORDER BY updated_at DESC, id DESC LIMIT ?", todo.tenant, n);
  const work = () => lib.housekeeping('vector-outbox', () => {
    let queued = 0;
    for (const r of rows) {
      if (!Number(r.has)) continue; // no embedding yet: nothing to push (index() queues it when it embeds)
      const { vid, mapped } = vectorIdFor(r.id);
      if (mapped) lib.exec(SQL.map, vid, r.id);
      lib.exec(SQL.put, r.id, todo.tenant, 'upsert', lib.now(), lib.now());
      queued++;
    }
    const last = rows[rows.length - 1];
    lib.exec(SQL.cursor, rows.length < n ? DONE : last.updated_at + '|' + last.id, todo.tenant);
    return queued;
  });
  const queued = typeof lib._atomic === 'function' ? lib._atomic(work) : work();
  const complete = !lib.rows("SELECT 1 AS x FROM vector_backfill WHERE ready = 0 AND cursor != ? LIMIT 1", DONE)[0];
  return { queued, complete };
}
// A tenant whose backfill is fully queued and whose outbox is empty (nothing waiting, nothing dead) is ready.
export function markReady(lib) {
  const marked = [];
  for (const t of lib.rows('SELECT tenant FROM vector_backfill WHERE ready = 0 AND cursor = ?', DONE)) {
    if (lib.rows('SELECT 1 AS x FROM vector_outbox WHERE tenant = ? LIMIT 1', t.tenant)[0]) continue;
    lib.housekeeping('vector-outbox', () => lib.exec(SQL.ready, lib.now(), t.tenant));
    marked.push(namespaceFor(t.tenant));
  }
  return marked;
}
// One bounded unit of work for the cron or an alarm: queue a backfill slice, push a batch, flip tenants to ready.
export async function slice(lib, { limit } = {}) {
  if (!lib.vectors) return emptyResult({ skipped: 'no binding' });
  const back = backfillSlice(lib, limit);
  const pushed = await drain(lib, { limit });
  const ready = markReady(lib).length;
  return { ...pushed, queued: back.queued, backfillComplete: back.complete, tenantsReady: ready };
}
export function status(lib) {
  const tenants = lib.rows('SELECT tenant, cursor, ready FROM vector_backfill ORDER BY tenant').map(t => ({ tenant: namespaceFor(t.tenant), ready: !!t.ready, queued: t.cursor === DONE ? 'all' : t.cursor ? 'partial' : 'none' }));
  const pending = Number(lib.rows('SELECT COUNT(*) AS n FROM vector_outbox WHERE dead = 0')[0].n), dead = Number(lib.rows('SELECT COUNT(*) AS n FROM vector_outbox WHERE dead = 1')[0].n);
  return { binding: !!lib.vectors, tenants, pending, dead };
}

// ---- read path ----
export function tenantReady(lib, tenant) {
  return !!lib.vectors && verified(tenant) && lib.rows('SELECT ready FROM vector_backfill WHERE tenant = ?', String(tenant).toLowerCase())[0]?.ready === 1;
}
// Ids Vectorize proposes for a query vector, in its namespace, mapped back to story ids. null when the query failed (the caller scans).
export async function candidateIds(lib, tenant, qv, { topK = TOP_K, publishedOnly = false } = {}) {
  let res;
  try {
    res = await lib.vectors.query(qv, { topK: Math.min(TOP_K, topK), namespace: namespaceFor(tenant), returnMetadata: 'none', ...(publishedOnly ? { filter: { published: true } } : {}) });
  } catch { note(lib, 'vector_query_failed', { n: 1 }); return null; }
  const vids = [...new Set((res?.matches || []).map(m => String(m?.id ?? '')).filter(Boolean))];
  const mapped = new Map();
  const hashed = vids.filter(v => !ID_OK.test(v) || v.startsWith('h') && v.length === 49);
  if (hashed.length) for (const r of lib.rows('SELECT vid, id FROM vector_ids WHERE vid IN (SELECT value FROM json_each(?))', json(hashed))) mapped.set(r.vid, r.id);
  const ids = vids.map(v => mapped.get(v) ?? v);
  return { ids, count: vids.length, full: vids.length >= Math.min(TOP_K, topK) };
}

// Slices back to back until there is nothing left to do, no progress (all remaining rows are backing off), or the budget is spent.
// This is what a post-write wake and the cron run, so a backfill moves without an alarm; ATL-105 may call `slice` from its alarm instead.
export async function run(lib, { maxSlices = 10, budgetMs = 10000, limit } = {}) {
  const t0 = Date.now(), total = { pushed: 0, deleted: 0, failed: 0, dead: 0, queued: 0, slices: 0 };
  for (; total.slices < maxSlices && Date.now() - t0 < budgetMs;) {
    const r = await slice(lib, { limit });
    total.slices++;
    for (const k of ['pushed', 'deleted', 'failed', 'dead', 'queued']) total[k] += r[k] || 0;
    if (r.skipped) break;
    const progress = (r.pushed || 0) + (r.deleted || 0) + (r.queued || 0) > 0;
    if (!progress || (r.backfillComplete && !r.pending)) { total.pending = r.pending; total.backfillComplete = r.backfillComplete; break; }
    total.pending = r.pending; total.backfillComplete = r.backfillComplete;
  }
  return total;
}
