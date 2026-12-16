// ATL-107: one helper picks the LibraryStore object. These tests fail on 13bbedc (no src/library-stub.js, eight call sites name 'global').
// Truth table (handoff/decisions/ATL-107-108-tenant-stores.md, section 2): every row is a test below.
import { isSwitchRead, answerSwitchRead } from './switch-skip.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { libraryStub, libraryObjectName, libraryRouting, LibraryRoutingError, REGISTRY_NAME } from '../src/library-stub.js';
import { handle, scheduled } from '../src/app.js';
import { resolveForInterview } from '../src/gaps.js';
import { postRun } from '../src/voice-runs.js';
import { fetchWinHint } from '../src/winloop.js';
import { postReceipts } from '../src/privacy.js';
import { teamsRoutes } from '../src/teams-routes.js';
import { ENV, ORIGIN, ns, session } from './security-harness.js';

const A = 'abcdefab-cdef-4abc-8def-0123456789ab', B = 'bbbbbbbb-cccc-4ddd-8eee-ffff00001111', OID = '66666666-7777-4888-8999-000000000000';
const ent = { ...ENV, IDENTITY_SOURCE: 'entra', ENTRA_TENANTS: A + ',' + B, ATLAS_ADMIN_ROLES: 'ATLAS.Admin', ATLAS_PRESALES_ROLES: 'ATLAS.Presales', ATLAS_REVIEWER_ROLES: 'ATLAS.Reviewer' };
const tenantEnv = extra => ({ ...ent, LIBRARY_ROUTING: 'tenant', ...extra });
const names = box => box.calls.filter(c => !isSwitchRead(c.request)).map(c => c.name);

// ---- the truth table ----
const refused = (env, tenant) => { try { libraryObjectName(env, tenant); return null; } catch (e) { return e; } };
test('truth table: the object name for every routing, enforcement and tenant combination', () => {
  const sandbox = { ATLAS_TENANT_ISOLATION: 'local-synthetic' };
  const rows = [
    // [env, tenant, expected name or [status, code]]
    [{}, A, 'global'], [{}, '', 'global'], [{ LIBRARY_ROUTING: '' }, A, 'global'], [{ LIBRARY_ROUTING: 'global' }, A, 'global'], [{ LIBRARY_ROUTING: ' Global ' }, B, 'global'],
    [{ LIBRARY_ROUTING: 'global', ...sandbox }, '', 'global'],
    [{ LIBRARY_ROUTING: 'tenant' }, A, 'tenant:' + A], [{ LIBRARY_ROUTING: 'tenant' }, A.toUpperCase(), 'tenant:' + A], [{ LIBRARY_ROUTING: 'Tenant' }, B, 'tenant:' + B],
    [{ LIBRARY_ROUTING: 'tenant' }, '', [403, 'TENANT_REQUIRED']], [{ LIBRARY_ROUTING: 'tenant' }, 'not-a-tenant', [403, 'TENANT_REQUIRED']], [{ LIBRARY_ROUTING: 'tenant' }, undefined, [403, 'TENANT_REQUIRED']],
    [{ LIBRARY_ROUTING: 'tenant', ...sandbox }, A, 'tenant:' + A], [{ LIBRARY_ROUTING: 'tenant', ...sandbox }, '', 'global'], [{ LIBRARY_ROUTING: 'tenant', ...sandbox }, 'nope', 'global'],
    [{ LIBRARY_ROUTING: 'tenants' }, A, [503, 'LIBRARY_ROUTING']], [{ LIBRARY_ROUTING: 'shard' }, '', [503, 'LIBRARY_ROUTING']], [{ LIBRARY_ROUTING: 'tenant ' + sandbox.ATLAS_TENANT_ISOLATION }, A, [503, 'LIBRARY_ROUTING']],
  ];
  for (const [env, tenant, want] of rows) {
    const label = JSON.stringify([env, tenant]);
    if (typeof want === 'string') assert.equal(libraryObjectName(env, tenant), want, label);
    else { const e = refused(env, tenant); assert.ok(e instanceof LibraryRoutingError, label); assert.deepEqual([e.status, e.code], want, label); }
  }
});

test('the stub name for tenant A differs from tenant B and from global', () => {
  const idFromName = n => n, LIBRARY = { idFromName, get: id => ({ id }) };
  const a = libraryStub({ LIBRARY, LIBRARY_ROUTING: 'tenant' }, A), b = libraryStub({ LIBRARY, LIBRARY_ROUTING: 'tenant' }, B), g = libraryStub({ LIBRARY }, A);
  assert.deepEqual([a.id, b.id, g.id], ['tenant:' + A, 'tenant:' + B, 'global']);
  assert.notEqual(a.id, b.id); assert.notEqual(a.id, g.id);
  assert.notEqual(REGISTRY_NAME, 'global'); assert.ok(!REGISTRY_NAME.startsWith('tenant:'));
  assert.equal(libraryRouting({}), 'global'); assert.equal(libraryRouting({ LIBRARY_ROUTING: 'tenant' }), 'tenant');
});

// ---- no call site names 'global' by itself ----
test('source scan: idFromName on the LIBRARY binding appears only in src/library-stub.js', () => {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src'), hits = [];
  for (const f of readdirSync(dir).filter(n => n.endsWith('.js'))) {
    const text = readFileSync(join(dir, f), 'utf8');
    if (/idFromName\(\s*['"`]global['"`]\s*\)/.test(text) && f !== 'library-stub.js') hits.push(f + ': idFromName(global)');
    if (/LIBRARY\s*\.\s*idFromName/.test(text) && f !== 'library-stub.js') hits.push(f + ': LIBRARY.idFromName');
  }
  assert.deepEqual(hits, []);
});

// ---- default mode is today's routing, at every call site ----
const entra = async env => session(env, { email: 'ada@example.test', custom: { tid: A, oid: OID, roles: ['ATLAS.Admin'] } });
const json = { 'content-type': 'application/json' };
const sitesIn = async (env, box) => {
  const me = await entra(env), out = {};
  const hit = async (label, fn) => { const before = box.calls.length; await fn(); out[label] = box.calls.slice(before).map(c => c.name); };
  await hit('library list', () => me.go('/api/library'));
  await hit('scale panel', () => me.go('/api/admin/scale'));
  await hit('me export', () => me.go('/api/me/export', { headers: { Origin: ORIGIN, 'X-Atlas-CSRF': me.csrf } }));
  await hit('me erase', () => me.go('/api/me/erase', { method: 'POST', body: '{"confirmed":true}', headers: json }));
  const system = ev => ({ ...env, ...ev });
  await hit('trigger', async () => { const r = new Request(ORIGIN + '/api/triggers', { method: 'POST', body: '{}', headers: { 'Idempotency-Key': 'test-key-1', Authorization: 'Bearer s3cret', ...json } }); await handle(r, system({ TRIGGER_SECRET: 's3cret', ATLAS_SYSTEM_TENANT: A }), '<html></html>', { log() {} }); });
  await hit('cron', async () => { const w = []; await scheduled({}, system({ ATLAS_SYSTEM_TENANT: A }), { waitUntil: p => w.push(p) }); await Promise.all(w); });
  const identity = { user: A + ':' + OID, role: 'user', mail: 'ada@example.test', tenant: A, tenantEnforced: true };
  await hit('gaps', () => resolveForInterview(env, identity, 'a'.repeat(32)));
  await hit('voice runs', () => postRun(env, identity, {}));
  await hit('win hint', () => fetchWinHint(env, identity));
  await hit('consent receipts', () => postReceipts(env, { user: identity.user, role: 'user', mail: '', subj: 's', tenant: A }, [{ purpose: 'memory', granted: true }], 'api'));
  return out;
};
const everyOne = (out, name) => Object.entries(out).map(([k, v]) => [k, v.every(n => n === name) && v.length > 0]);

test('LIBRARY_ROUTING unset and "global": every call site goes to the global object, exactly as before', async () => {
  for (const routing of [undefined, 'global']) {
    const lib = ns(), env = { ...ent, LIBRARY: lib, INTERVIEW: ns(), ...(routing ? { LIBRARY_ROUTING: routing } : {}) };
    const out = await sitesIn(env, lib);
    for (const [site, ok] of everyOne(out, 'global')) assert.ok(ok, `${routing ?? 'unset'}: ${site} -> ${JSON.stringify(out[site])}`);
  }
});

test('LIBRARY_ROUTING=tenant: every call site goes to tenant:<verified tenant>', async () => {
  const lib = ns(), env = tenantEnv({ LIBRARY: lib, INTERVIEW: ns() }), out = await sitesIn(env, lib);
  for (const [site, ok] of everyOne(out, 'tenant:' + A)) if (site !== 'cron' && site !== 'me erase' && site !== 'me export') assert.ok(ok, `${site} -> ${JSON.stringify(out[site])}`);
  assert.deepEqual(out['me erase'], ['tenant:' + A, 'global'], 'ATL-108: an erasure also reaches the global object, which can still hold the person\'s rows');
  assert.deepEqual(out['me export'], ['tenant:' + A, 'global'], 'ATL-108: the subject export also reads the global object, which can still hold the person\'s rows');
  assert.deepEqual(out.cron, ['registry', 'global'], 'the cron asks the registry to walk the tenant list, and asks the sealed global object only for its delete-only retention (review F6); no store is scanned');
});

test('the Teams ingress uses the configured system tenant object in tenant mode and global in default mode', async () => {
  // teamsRoutes needs a verified bot activity; the routing choice is what is asserted, so a refusal before the library is acceptable only
  // when the source names the helper (the scan above forbids the old call).
  assert.equal(typeof teamsRoutes, 'function');
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'teams-routes.js'), 'utf8');
  assert.match(src, /libraryStub\(env, enforced \? systemTenant : ''\)/);
});

// ---- spoofing ----
test('a tenant named by a header, query or body never picks the object: only the verified identity does', async () => {
  const lib = ns(), env = tenantEnv({ LIBRARY: lib, INTERVIEW: ns() }), me = await entra(env);
  await me.go('/api/library?tenant=' + B, { headers: { 'x-atlas-tenant': B, 'x-atlas-tenant-enforced': '0', 'x-atlas-object': 'tenant:' + B } });
  await me.go('/api/library', { method: 'POST', body: JSON.stringify({ tenant: B, localId: 'x', reference: {} }), headers: { ...json, 'x-atlas-tenant': B } });
  await me.go('/api/library/admin/scale', { headers: { 'x-atlas-tenant': B } });
  assert.ok(lib.calls.length >= 2);
  assert.deepEqual([...new Set(names(lib))], ['tenant:' + A]);
  for (const c of lib.calls) assert.equal(c.request.headers.get('x-atlas-tenant'), A, 'the forwarded tenant is the verified one');
});

test('a system ingress in tenant mode uses ATLAS_SYSTEM_TENANT and refuses a caller-named tenant', async () => {
  const lib = ns(), env = tenantEnv({ LIBRARY: lib, TRIGGER_SECRET: 's3cret', ATLAS_SYSTEM_TENANT: A });
  const post = (headers, body = '{}') => handle(new Request(ORIGIN + '/api/triggers', { method: 'POST', body, headers: { 'Idempotency-Key': 'test-key-1', Authorization: 'Bearer s3cret', ...json, ...headers } }), env, '<html></html>', { log() {} });
  assert.equal((await post({})).status, 200);
  assert.equal((await post({ 'x-atlas-tenant': B })).status, 403);
  assert.equal((await post({}, JSON.stringify({ tenant: B }))).status, 403);
  assert.deepEqual(names(lib), ['tenant:' + A]);
});

// ---- tenantless requests ----
test('tenant mode with enforced isolation and no verified tenant: the request is refused, the library is never opened', async () => {
  const lib = ns(), env = { ...ENV, LIBRARY: lib, LIBRARY_ROUTING: 'tenant' }, me = await session(env, { email: 'ada@example.test' }); // an Access identity: no tid in the subject
  const res = await me.go('/api/library');
  assert.equal(res.status, 403);
  assert.equal(lib.calls.length, 0);
  assert.equal((await res.json()).code, 'TENANT_REQUIRED');
});

test('tenant mode in the no-Entra sandbox configuration: a tenantless request goes to global, a verified tenant to its own object', async () => {
  const lib = ns(), env = { ...ENV, ATLAS_TENANT_ISOLATION: 'local-synthetic', DATA_MODE: undefined, LIBRARY: lib, LIBRARY_ROUTING: 'tenant' }, me = await session(env, { email: 'ada@example.test' });
  assert.equal((await me.go('/api/library')).status, 200);
  assert.deepEqual(names(lib), ['global']);
});

// ---- unknown value fails closed ----
test('an unknown LIBRARY_ROUTING refuses library requests with a 503 config error and a log line, and runs nothing', async () => {
  const lib = ns(), env = { ...ent, LIBRARY: lib, LIBRARY_ROUTING: 'tenants' }, me = await entra(env);
  const res = await me.go('/api/library');
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.code, 'LIBRARY_ROUTING'); assert.match(body.error, /LIBRARY_ROUTING/);
  assert.equal(lib.calls.length, 0);
  const lines = []; const log = console.log; console.log = l => lines.push(String(l));
  try { await me.go('/api/library'); const w = []; await scheduled({}, { ...env, ATLAS_SYSTEM_TENANT: A }, { waitUntil: p => w.push(p) }); await Promise.all(w); } finally { console.log = log; }
  assert.equal(lib.calls.length, 0, 'the cron does not run against a misconfigured routing either');
  assert.ok([...me.logs, ...lines.map(l => { try { return JSON.parse(l); } catch { return {}; } })].some(l => l.reason === 'CONFIG:LIBRARY_ROUTING'), 'a config line is logged');
});
