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
