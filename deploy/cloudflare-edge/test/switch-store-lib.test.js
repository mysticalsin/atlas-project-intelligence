// ATL-46 step 2: the LibraryStore side of the stored kill switches: system word `kill-switches`, one row in the operator tenant's store, written inside
// lib.recorded with a hash-chained audit row (names and on/off only; the actor is the pseudonymous subject key, never an email).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library, sqlOf } from './hold.js';
import { libraryRoutes } from '../src/library-routes.js';
import { memorySql } from './sqlite.js';
import * as features from '../src/features.js';
import * as switches from '../src/switches.js';

const OP = 'aaaaaaaa-0000-4000-8000-000000000001', OTHER = 'dddddddd-0000-4000-8000-000000000004';
const BY = 'abcdef0123456789abcdef0123456789';
const env = { DATA_MODE: 'test', ORIGIN: 'https://atlas.test', CSRF_SECRET: 's', ATLAS_SYSTEM_TENANT: OP };
const SYS = (tenant = OP, role = 'system') => ({ 'x-atlas-user': 'kill-switches', 'x-atlas-role': role, 'x-atlas-email': '', 'x-atlas-tenant': tenant, 'x-atlas-tenant-enforced': '1', 'content-type': 'application/json' });
const mkLib = () => new Library(memorySql(), { auditKey: 'synthetic-log-salt', now: () => '2026-12-16T10:00:00.000Z' });
const call = (lib, sub, { method = 'GET', body, headers = SYS() } = {}) =>
  libraryRoutes(new Request('https://atlas.internal/api/library/kill-switches' + sub, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), lib, { env });
const audit = lib => sqlOf(lib).exec('SELECT actor, action, detail FROM audit ORDER BY seq').toArray().filter(a => a.action === 'kill switch changed');

test('the word is a system word only, registered next to ai-keys and never a person\'s word', () => {
  assert.equal(features.SYSTEM_WORDS['kill-switches'], switches.store);
  assert.equal(Object.hasOwn(features.WORDS, 'kill-switches'), false);
  assert.equal(switches.READY, true);
});

test('a fresh store answers all off; a set writes the row, then GET returns it (normalised)', async () => {
  const lib = mkLib();
  const first = await (await call(lib, '')).json();
  assert.deepEqual(first.switches, switches.EMPTY_SWITCHES); assert.equal(first.updated_at, null);
  const res = await call(lib, '/set', { method: 'POST', body: { by: BY, patch: { read_only: true, egress_off: ['CRM', 'graph'] } } });
  assert.equal(res.status, 200); const out = await res.json();
  assert.deepEqual(out.changed.sort(), ['egress_off', 'read_only']);
  const got = await (await call(lib, '')).json();
  assert.equal(got.switches.read_only, true); assert.deepEqual(got.switches.egress_off, ['crm', 'graph']); assert.equal(typeof got.updated_at, 'number');
  // a patch changes only the keys it names
  await call(lib, '/set', { method: 'POST', body: { by: BY, patch: { ai_off: true } } });
  const again = (await (await call(lib, '')).json()).switches;
  assert.deepEqual([again.read_only, again.ai_off, again.egress_off], [true, true, ['crm', 'graph']]);
});

test('every change is one hash-chained audit row naming the switch, old and new value; a no-op writes nothing; no email, no key material', async () => {
  const lib = mkLib();
  await call(lib, '/set', { method: 'POST', body: { by: BY, patch: { read_only: true, blocked_subs: ['0123456789abcdef'] } } });
  await call(lib, '/set', { method: 'POST', body: { by: BY, patch: { read_only: true } } }); // same value
  await call(lib, '/set', { method: 'POST', body: { by: BY, patch: { read_only: false, egress_off: ['teams'] } } });
  const rows = audit(lib);
  assert.equal(rows.length, 2, 'the repeat changed nothing and logged nothing');
  assert.ok(rows.every(r => r.actor === BY));
  assert.match(rows[0].detail, /read_only off->on/); assert.match(rows[0].detail, /blocked_subs 0->1/);
  assert.match(rows[1].detail, /read_only on->off/); assert.match(rows[1].detail, /egress_off 0->1/);
  assert.ok(!rows.some(r => /@/.test(r.detail)), 'no address');
  const walk = await (await libraryRoutes(new Request('https://atlas.internal/api/library/verify-chain', { method: 'POST', headers: SYS(), body: '{}' }), lib, { env })).json();
  assert.ok(walk.ok !== false, 'the chain still verifies');
});

test('refusals: not the system role (404), not the operator tenant (403), a missing or malformed actor (400), bad patch values (400); nothing is written', async () => {
  const lib = mkLib();
  for (const role of ['admin', 'user', 'external']) assert.equal((await call(lib, '/set', { method: 'POST', body: { by: BY, patch: { ai_off: true } }, headers: SYS(OP, role) })).status, 404, role);
  assert.equal((await call(lib, '', { headers: SYS(OP, 'admin') })).status, 404);
  assert.equal((await call(lib, '', { headers: SYS(OTHER) })).status, 403);
  assert.equal((await call(lib, '/set', { method: 'POST', body: { by: BY, patch: { ai_off: true } }, headers: SYS(OTHER) })).status, 403);
  for (const body of [{ patch: { ai_off: true } }, { by: 'someone@example.com', patch: { ai_off: true } }, { by: BY }, { by: BY, patch: {} },
    { by: BY, patch: { ai_off: 'yes' } }, { by: BY, patch: { blocked_subs: ['nothex'] } }, { by: BY, patch: { egress_off: ['not a name!'] } }, { by: BY, patch: { nope: true } }]) {
    assert.equal((await call(lib, '/set', { method: 'POST', body })).status, 400, JSON.stringify(body));
  }
  assert.equal((await call(lib, '/other', { method: 'POST', body: {} })).status, 404);
  assert.deepEqual((await (await call(lib, '')).json()).switches, switches.EMPTY_SWITCHES);
  assert.equal(audit(lib).length, 0);
});

test('the sandbox with no Entra tenant keeps one blank tenant and may use the word', async () => {
  const lib = mkLib(), local = { ...env, ATLAS_TENANT_ISOLATION: 'local-synthetic' };
  const h = { ...SYS(''), 'x-atlas-tenant-enforced': '0' };
  const r = await libraryRoutes(new Request('https://atlas.internal/api/library/kill-switches/set', { method: 'POST', headers: h, body: JSON.stringify({ by: BY, patch: { ai_off: true } }) }), lib, { env: local });
  assert.equal(r.status, 200);
});
