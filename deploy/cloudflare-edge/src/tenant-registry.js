// ATL-107: the tenant registry. A dedicated 'registry' object of the LibraryStore class keeps one row per tenant object that exists
// {tenant, first_seen, last_seen} (day precision). Tenant ids are Entra directory ids, not personal data.
//  - Each tenant object registers itself on first use and then at most once a day (maybeRegister), as a best effort after the response.
//  - The daily cron asks the registry to walk its list (job 'registry-walk', run from the registry object's alarm): per slice of at most
//    ATLAS_REGISTRY_SLICE tenants (default 10, at most 50) it posts the existing maintenance `ensure` (scan-stale, which enqueues the jobs and sets the
//    alarm) to each tenant object, and stores a cursor. Nothing fans out on a request path.
// Cross-tenant platform aggregates: none exist at this commit (the scale panel and the admin metrics are per object), so none are built here.
import { TENANT_ID } from './authz.js';
import { libraryRouting, tenantObjectStub, REGISTRY_NAME, registryStub } from './library-stub.js';
import { readOnly } from './kill-switches.js';

export const DDL = Object.freeze([
  'CREATE TABLE IF NOT EXISTS tenant_registry (tenant TEXT PRIMARY KEY, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL) WITHOUT ROWID',
]);
export const TABLES = Object.freeze(['tenant_registry']);
export const SQL = Object.freeze({
  add: 'INSERT OR IGNORE INTO tenant_registry (tenant, first_seen, last_seen) VALUES (?, ?, ?)',
  seen: 'UPDATE tenant_registry SET last_seen = ? WHERE tenant = ? AND last_seen < ?',
  // ATL-112 restore ledger: one name/value row per library object ('restore:<object name>'), kept in the registry object's vector_state table
  // (a name/value table the registry object does not otherwise use; no new table, so the migration plan is untouched).
  ledger: 'INSERT OR REPLACE INTO vector_state (name, value) VALUES (?, ?)',
});
export const HOUSEKEEPING = Object.freeze(Object.values(SQL));

const SLICE_DEFAULT = 10, SLICE_MAX = 50;
const verified = t => (typeof t === 'string' && TENANT_ID.test(t.trim()) ? t.trim().toLowerCase() : '');
const dayOf = iso => String(iso).slice(0, 10);

// Idempotent. Writes only when the tenant is new or last_seen is older than today. Returns { registered, written }.
export function touch(lib, tenant, now = lib.now()) {
  const tid = verified(tenant);
  if (!tid) return { registered: false, written: false, refused: true };
  const day = dayOf(now), have = lib.rows('SELECT last_seen FROM tenant_registry WHERE tenant = ?', tid)[0];
  if (have && have.last_seen >= day) return { registered: false, written: false };
  lib.housekeeping('tenant-registry', () => { if (!have) lib.exec(SQL.add, tid, day, day); else lib.exec(SQL.seen, day, tid, day); });
  return { registered: !have, written: true };
}
// A keyset page of the list (tenant ids after `after`).
export function page(lib, after = '', limit = SLICE_DEFAULT) {
  return lib.rows('SELECT tenant, first_seen, last_seen FROM tenant_registry WHERE tenant > ? ORDER BY tenant LIMIT ?', String(after || ''), Math.max(1, Math.min(SLICE_MAX, Math.trunc(limit) || SLICE_DEFAULT)));
}
export const count = lib => Number(lib.rows('SELECT COUNT(*) AS n FROM tenant_registry')[0].n);

// ATL-112 restore ledger. A point-in-time restore rewinds the object that is restored, so a record of "this object was armed for a restore"
// cannot live in it. It lives here, in the registry object, which the restore route never rewinds. One record per object name:
//   { state: 'armed' | 'claimed' | 'recorded' | 'void', n, head, bookmark, undo, armedAt }   (n and head: the chain position BEFORE the restore)
// reconcile claims the record (compare and set, synchronous, so atomic in this object): a rewind can be recorded in the chain once per armed restore.
const LEDGER = 'restore:';
const ledgerKey = key => LEDGER + String(key ?? '').slice(0, 200);
export function ledgerGet(lib, key) {
  const row = lib.rows('SELECT value FROM vector_state WHERE name = ?', ledgerKey(key))[0];
  try { return row ? JSON.parse(row.value) : null; } catch { return null; }
}
export function ledgerPut(lib, key, record) { lib.housekeeping('tenant-registry', () => lib.exec(SQL.ledger, ledgerKey(key), JSON.stringify(record))); return { ok: true }; }
// The registry, which no PITR of the restored object rewinds, is the single-use authority (swarm/once round 2). States of one armed restore:
//   armed -> claimed (reconcile is about to write its rewind row) -> recorded (the row is written: terminal; every later claim is refused).
// A matching claim of a 'claimed' record is answered ok again: a claim whose answer was lost, or whose object died before the row, must not
// strand the restore, and the object writes the row only after checking, in the same synchronous step, that its chain does not have it.
// Once 'recorded', a replay is refused here, so rolling the object back out of band to before its row cannot reuse the consumed arm.
const matches = (rec, { n, head, undo }) => !!rec.undo && rec.undo === String(undo ?? '') && rec.n === n && rec.head === String(head ?? '').toLowerCase();
// Claim: the record must exist, be 'armed' or 'claimed', and name exactly this position and undo bookmark. Returns { ok, record } or { ok: false, code }.
export function ledgerClaim(lib, key, sent) {
  const rec = ledgerGet(lib, key);
  if (!rec || rec.state === 'void') return { ok: false, code: 'NO_RESTORE_ARMED' };
  if (!matches(rec, sent) || !['armed', 'claimed', 'recorded'].includes(rec.state)) return { ok: false, code: 'RESTORE_MISMATCH' };
  if (rec.state === 'recorded') return { ok: false, code: 'ALREADY_RECORDED' };
  if (rec.state === 'armed') ledgerPut(lib, key, { ...rec, state: 'claimed' });
  return { ok: true, record: rec };
}
// Record: the object has its rewind row for exactly this restore; the record becomes terminal. Idempotent for the same restore.
export function ledgerRecord(lib, key, sent) {
  const rec = ledgerGet(lib, key);
  if (!rec || rec.state === 'void') return { ok: false, code: 'NO_RESTORE_ARMED' };
  if (!matches(rec, sent) || !['armed', 'claimed', 'recorded'].includes(rec.state)) return { ok: false, code: 'RESTORE_MISMATCH' };
  if (rec.state !== 'recorded') ledgerPut(lib, key, { ...rec, state: 'recorded' });
  return { ok: true };
}
export function ledgerRelease(lib, key) { const rec = ledgerGet(lib, key); if (rec?.state === 'claimed') ledgerPut(lib, key, { ...rec, state: 'armed' }); return { ok: true }; }

const sliceSize = env => { const n = Math.trunc(Number(env?.ATLAS_REGISTRY_SLICE)); return Number.isFinite(n) && n >= 1 && n <= SLICE_MAX ? n : SLICE_DEFAULT; };

// One slice of the 'registry-walk' job. For each tenant of the slice: scan-stale (read-only mode: verify-chain), plus vector-slice when the binding exists.
// A tenant that fails is counted and skipped (tomorrow's walk tries it again); the job ends with the code WALK_PARTIAL, never an error that stops the others.
export async function walkStep({ lib, env, cursor }) {
  const rows = page(lib, cursor?.after || '', sliceSize(env));
  const enforced = env?.ATLAS_TENANT_ISOLATION !== 'local-synthetic';
  const ops = readOnly(env) ? ['/api/library/verify-chain'] : ['/api/library/scan-stale', ...(env?.VECTORS ? ['/api/library/vector-slice'] : [])];
  let failed = 0;
  for (const { tenant } of rows) {
    for (const path of ops) {
      try {
        const res = await tenantObjectStub(env, tenant).fetch(new Request('https://atlas.internal' + path, { method: 'POST', body: '{}',
          headers: { 'Content-Type': 'application/json', 'x-atlas-user': 'atlas-cron', 'x-atlas-role': 'system', 'x-atlas-email': '', 'x-atlas-tenant': tenant, 'x-atlas-tenant-enforced': enforced ? '1' : '0' } }));
        if (!res.ok) failed++;
      } catch { failed++; }
    }
  }
  const done = rows.length < sliceSize(env);
  return { done, rows: Math.max(1, rows.length), cursor: done ? {} : { after: rows[rows.length - 1].tenant }, error: failed ? 'WALK_PARTIAL' : '', out: { walked: rows.length, failed } };
}

// Tells the registry about a tenant now (the migration calls it when a tenant object is complete). Never throws; true when the registry answered.
export async function touchRegistry(env, tenant) {
  const tid = verified(tenant);
  if (!tid) return false;
  try {
    const res = await registryStub(env).fetch(new Request('https://atlas.internal/api/library/registry/touch', { method: 'POST', body: JSON.stringify({ tenant: tid }),
      headers: { 'Content-Type': 'application/json', 'x-atlas-user': 'atlas-registry', 'x-atlas-role': 'system', 'x-atlas-email': '', 'x-atlas-tenant': tid, 'x-atlas-tenant-enforced': '1' } }));
    return !!res?.ok;
  } catch { return false; }
}

// The LibraryStore object calls this for each request it serves. In tenant routing, a tenant object registers itself: once per object lifetime
// per UTC day (memo.day), after the response (waitUntil), best effort and never throwing. The registry object and non-tenant requests do nothing.
export function maybeRegister(env, request, memo, waitUntil, now = new Date().toISOString()) {
  try {
    if (libraryRouting(env) !== 'tenant') return;
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/library/registry')) return;
    const tenant = verified(request.headers.get('x-atlas-tenant') || '');
    if (!tenant) return;
    const day = dayOf(now);
    if (memo.day === day) return;
    memo.day = day;
    const work = registryStub(env).fetch(new Request('https://atlas.internal/api/library/registry/touch', { method: 'POST', body: JSON.stringify({ tenant }),
      headers: { 'Content-Type': 'application/json', 'x-atlas-user': 'atlas-registry', 'x-atlas-role': 'system', 'x-atlas-email': '', 'x-atlas-tenant': tenant, 'x-atlas-tenant-enforced': '1' } }))
      .catch(() => { memo.day = ''; }); // a failed call is tried again with the next request
    waitUntil(work);
  } catch { memo.day = ''; }
}
export { REGISTRY_NAME };
