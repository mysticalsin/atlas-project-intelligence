// ATL-107 registry: a small table of known tenants in a dedicated 'registry' object of the same LibraryStore class, the daily walk that posts the
// maintenance `ensure` to each tenant object in bounded slices, and the one-write-per-day self registration.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library } from '../src/library.js';
import { libraryRoutes } from '../src/library-routes.js';
import * as maintenance from '../src/maintenance.js';
import { maybeRegister } from '../src/tenant-registry.js';
import { auditKey } from '../src/audit-chain.js';
import { memorySql } from './sqlite.js';

const T = n => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SYS = A => ({ 'x-atlas-user': 'atlas-cron', 'x-atlas-role': 'system', 'x-atlas-email': '', 'x-atlas-tenant': A, 'x-atlas-tenant-enforced': '1', 'content-type': 'application/json' });
const key = auditKey({ LOG_SALT: 'synthetic-log-salt' });
let clock = Date.parse('2026-12-09T06:17:00Z');
const registry = () => new Library(memorySql(), { auditKey: key, now: () => new Date(clock).toISOString() });
const call = (lib, path, { method = 'POST', body = {}, headers = SYS(T(1)), storage = null, env = { DATA_MODE: 'test', ORIGIN: 'https://atlas.test', CSRF_SECRET: 's', ATLAS_SYSTEM_TENANT: T(1) } } = {}) =>
  libraryRoutes(new Request('https://atlas.internal' + path, { method, headers, body: method === 'GET' ? undefined : JSON.stringify(body) }), lib, { env, storage });
const fakeStorage = () => { const s = { alarm: null, sets: 0, getAlarm: async () => s.alarm, setAlarm: async t => { s.alarm = t; s.sets += 1; } }; return s; };
const rows = lib => lib.rows('SELECT tenant, first_seen, last_seen FROM tenant_registry ORDER BY tenant');

test('registry touch: a tenant is added once, last_seen moves at most once a day, a second call the same day writes nothing', async () => {
  const lib = registry();
  const r1 = await (await call(lib, '/api/library/registry/touch', { body: { tenant: T(1) } })).json();
  assert.deepEqual([r1.registered, r1.written], [true, true]);
  const r2 = await (await call(lib, '/api/library/registry/touch', { body: { tenant: T(1) } })).json();
  assert.deepEqual([r2.registered, r2.written], [false, false], 'same day: no write');
  assert.deepEqual(rows(lib), [{ tenant: T(1), first_seen: '2026-12-09', last_seen: '2026-12-09' }]);
  clock += 86400000;
  const r3 = await (await call(lib, '/api/library/registry/touch', { body: { tenant: T(1) } })).json();
  assert.deepEqual([r3.registered, r3.written], [false, true], 'next day: last_seen moves');
  assert.deepEqual(rows(lib), [{ tenant: T(1), first_seen: '2026-12-09', last_seen: '2026-12-10' }]);
});

test('registry touch refuses a body tenant that is not the verified one, a malformed id, and any role but system', async () => {
  const lib = registry();
  assert.equal((await call(lib, '/api/library/registry/touch', { body: { tenant: T(2) } })).status, 403, 'the body names another tenant than the forwarded one');
  assert.equal((await call(lib, '/api/library/registry/touch', { body: { tenant: 'nope' }, headers: SYS('nope') })).status, 403);
  const user = { ...SYS(T(1)), 'x-atlas-role': 'admin', 'x-atlas-user': 'ada@example.test' };
  const res = await call(lib, '/api/library/registry/touch', { body: { tenant: T(1) }, headers: user });
  assert.ok(res.status >= 400); assert.deepEqual(rows(lib), []);
});

// ---- the walk ----
const walkEnv = (calls, extra = {}) => ({ ATLAS_REGISTRY_SLICE: '3', ...extra, LIBRARY: { idFromName: n => n, get: name => ({ fetch: async r => { calls.push({ name, path: new URL(r.url).pathname, tenant: r.headers.get('x-atlas-tenant'), role: r.headers.get('x-atlas-role') }); return new Response('{"queued":true}', { status: 200 }); } }) } });
async function seeded(n) {
  const lib = registry();
  for (let i = 1; i <= n; i++) await call(lib, '/api/library/registry/touch', { body: { tenant: T(i) }, headers: SYS(T(i)) });
  return lib;
}
const user = { tenant: T(1), enforced: true };

test('the registry walk posts scan-stale to every tenant object, in slices of at most ATLAS_REGISTRY_SLICE, with a stored cursor', async () => {
  const lib = await seeded(7), calls = [], env = walkEnv(calls);
  maintenance.kick(lib, 'registry-walk', user);
  const sizes = [];
  for (let i = 0; i < 10; i++) {
    const before = calls.length;
    const row = lib.rows("SELECT * FROM maintenance_jobs WHERE name = 'registry-walk'")[0];
    const r = await maintenance.runJob(lib, { ...row, next_at: '1970-01-01T00:00:00.000Z' }, { env });
    sizes.push(calls.length - before);
    if (r.done) break;
    assert.notEqual(lib.rows("SELECT cursor FROM maintenance_jobs WHERE name = 'registry-walk'")[0].cursor, '', 'the cursor is stored between slices');
  }
  assert.deepEqual(sizes, [3, 3, 1], 'bounded: 3, 3, 1 for seven tenants');
  assert.deepEqual(calls.map(c => c.name), [1, 2, 3, 4, 5, 6, 7].map(i => 'tenant:' + T(i)), 'one call per tenant object, in order, none twice');
  for (const c of calls) { assert.equal(c.path, '/api/library/scan-stale'); assert.equal(c.role, 'system'); assert.equal(c.tenant, c.name.slice('tenant:'.length), 'each object is asked with its own tenant'); }
});

test('an interrupted walk resumes from the stored cursor and ensures each tenant exactly once', async () => {
  const lib = await seeded(5), calls = [], env = walkEnv(calls);
  maintenance.kick(lib, 'registry-walk', user);
  const run = () => maintenance.runJob(lib, { ...lib.rows("SELECT * FROM maintenance_jobs WHERE name = 'registry-walk'")[0], next_at: '1970-01-01T00:00:00.000Z' }, { env });
  await run();                                   // slice 1 (3 tenants), then the process dies
  const resumed = { ...env, LIBRARY: walkEnv(calls).LIBRARY };
  const r = await maintenance.runJob(lib, { ...lib.rows("SELECT * FROM maintenance_jobs WHERE name = 'registry-walk'")[0], next_at: '1970-01-01T00:00:00.000Z' }, { env: resumed });
  assert.equal(r.done, true);
  assert.deepEqual(calls.map(c => c.name), [1, 2, 3, 4, 5].map(i => 'tenant:' + T(i)));
});

test('a tenant object that fails does not stop the walk: the code is recorded, the others are still ensured', async () => {
  const lib = await seeded(4), calls = [];
  const env = { ATLAS_REGISTRY_SLICE: '10', LIBRARY: { idFromName: n => n, get: name => ({ fetch: async () => { calls.push(name); if (name === 'tenant:' + T(2)) throw new Error('boom'); return new Response('{}'); } }) } };
  maintenance.kick(lib, 'registry-walk', user);
  const r = await maintenance.runJob(lib, { ...lib.rows("SELECT * FROM maintenance_jobs WHERE name = 'registry-walk'")[0], next_at: '1970-01-01T00:00:00.000Z' }, { env });
  assert.equal(calls.length, 4); assert.equal(r.done, true); assert.equal(r.error, 'WALK_PARTIAL');
});

test('read-only mode walks verify-chain instead of scan-stale; a vector binding adds one vector-slice per tenant', async () => {
  const ro = await seeded(2), c1 = [];
  maintenance.kick(ro, 'registry-walk', user);
  await maintenance.runJob(ro, { ...ro.rows("SELECT * FROM maintenance_jobs WHERE name = 'registry-walk'")[0], next_at: '1970-01-01T00:00:00.000Z' }, { env: walkEnv(c1, { ATLAS_READ_ONLY: '1' }) });
  assert.deepEqual(c1.map(c => c.path), ['/api/library/verify-chain', '/api/library/verify-chain']);
  const vec = await seeded(2), c2 = [];
  maintenance.kick(vec, 'registry-walk', user);
  await maintenance.runJob(vec, { ...vec.rows("SELECT * FROM maintenance_jobs WHERE name = 'registry-walk'")[0], next_at: '1970-01-01T00:00:00.000Z' }, { env: walkEnv(c2, { VECTORS: {} }) });
  assert.deepEqual(c2.map(c => c.path), ['/api/library/scan-stale', '/api/library/vector-slice', '/api/library/scan-stale', '/api/library/vector-slice']);
});

test('the walk route queues the job and sets the registry alarm; alarm() then runs one slice and arms itself again', async () => {
  const lib = await seeded(5), storage = fakeStorage(), calls = [];
  const res = await call(lib, '/api/library/registry/walk', { storage });
  assert.equal(res.status, 200); assert.equal((await res.json()).queued, true);
  assert.ok(storage.alarm !== null);
  assert.equal(lib.rows("SELECT COUNT(*) AS n FROM maintenance_jobs WHERE name = 'registry-walk'")[0].n, 1);
  assert.equal(lib.rows("SELECT COUNT(*) AS n FROM maintenance_jobs WHERE name != 'registry-walk'")[0].n, 0, 'the registry object runs no story jobs');
  clock += 5000;
  await maintenance.alarm({ lib, storage, env: walkEnv(calls), clock: () => clock });
  assert.equal(calls.length, 3, 'one alarm, one bounded slice');
  assert.ok(storage.alarm > clock, 'armed again for the rest');
});

test('a tenant object never runs the registry job: ensureAll skips it', () => {
  const lib = registry();
  maintenance.ensureAll(lib, user);
  assert.equal(lib.rows("SELECT COUNT(*) AS n FROM maintenance_jobs WHERE name = 'registry-walk'")[0].n, 0);
});

// ---- self registration ----
test('maybeRegister: one registry call per object per day, never in global routing, never for the registry itself, never for a bad tenant', async () => {
  const calls = [], waits = [], env = { LIBRARY_ROUTING: 'tenant', LIBRARY: { idFromName: n => n, get: n => ({ fetch: async r => { calls.push([n, new URL(r.url).pathname, await r.text()]); return new Response('{}'); } }) } };
  const req = (tenant, path = '/api/library') => new Request('https://atlas.internal' + path, { headers: { 'x-atlas-tenant': tenant } });
  const memo = { day: '' };
  const go = (request, e = env, m = memo, now = '2026-12-09T10:00:00.000Z') => maybeRegister(e, request, m, p => waits.push(p), now);
  await go(req(T(1))); await Promise.all(waits);
  assert.equal(calls.length, 1); assert.deepEqual([calls[0][0], calls[0][1]], ['registry', '/api/library/registry/touch']); assert.equal(JSON.parse(calls[0][2]).tenant, T(1));
  await go(req(T(1))); await go(req(T(1)), env, memo, '2026-12-09T23:59:00.000Z'); await Promise.all(waits);
  assert.equal(calls.length, 1, 'the same day: no second call');
  await go(req(T(1)), env, memo, '2026-12-10T00:01:00.000Z'); await Promise.all(waits);
  assert.equal(calls.length, 2, 'next day: one more');
  await go(req(T(1), '/api/library/registry/walk'), env, { day: '' }); await go(req('not-a-tenant'), env, { day: '' }); await go(req(''), env, { day: '' });
  await go(req(T(1)), { ...env, LIBRARY_ROUTING: 'global' }, { day: '' }); await go(req(T(1)), { ...env, LIBRARY_ROUTING: 'bogus' }, { day: '' });
  await Promise.all(waits);
  assert.equal(calls.length, 2);
  await maybeRegister({ ...env, LIBRARY: { idFromName: () => { throw new Error('down'); }, get: () => ({}) } }, req(T(1)), { day: '' }, p => waits.push(p), '2026-12-09T10:00:00.000Z'); // never throws
});
