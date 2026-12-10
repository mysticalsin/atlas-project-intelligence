// ATL-108 review fixes F4, F5, F6, F10: the subject's rights reach BOTH objects while a tenant copy and the sealed global object coexist.
// Real Worker handle(), real Library objects, no Cloudflare resource.
//   F4  global routing, tenant copy already made: erase also reaches the tenant object.
//   F5  held references in the sealed object are reported faithfully and the DPO can list and resolve them in tenant routing.
//   F6  privacy delete and profile delete reach both objects; retention can age out sealed rows without opening it for writes.
//   F10 a bad LIBRARY_ROUTING on /api/me/export is the JSON 503, not a thrown error.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library, sqlOf } from './hold.js';
import { libraryRoutes } from '../src/library-routes.js';
import { auditKey } from '../src/audit-chain.js';
import * as maintenance from '../src/maintenance.js';
import { frozen } from '../src/migration-plan.js';
import { ensureTables } from '../src/tenant-migration.js';
import { scheduled } from '../src/app.js';
import { memorySql } from './sqlite.js';
import { ENV, ORIGIN, session } from './security-harness.js';

const A = 'abcdefab-cdef-4abc-8def-0123456789ab', B = 'bbbbbbbb-cccc-4ddd-8eee-ffff00001111', OID1 = '66666666-7777-4888-8999-000000000001', OID2 = '66666666-7777-4888-8999-000000000002';
const key = auditKey({ LOG_SALT: 'synthetic-log-salt' });
const json = { 'content-type': 'application/json' };
const story = title => ({ localId: 'l-' + title.toLowerCase().replace(/\W+/g, '-'), reference: { title, stage: 'Pilot', sector: 'Insurance', consultant: { name: 'Ada Example', role: 'Consultant' },
  client: { name: 'Northwind Mutual', location: 'Example City', contact: 'Operations' }, details: { projectId: 'SYN-' + title.length, country: 'Exampleland', consultants: [] },
  answers: ['A fictional insurer had a slow queue.', 'Ada rebuilt one routing step.', 'The team kept a manual fallback.', 'The queue was shorter on a sample dashboard.', 'Sample dashboard export.', 'Similar fictional service desks.'],
  validation: { manager: { name: 'Sam Example', email: 'manager@example.test' }, managerStaff: false } } });

function world(libs = new Map()) {
  const opened = [];
  const libFor = name => { if (!libs.has(name)) libs.set(name, new Library(memorySql(), { auditKey: key })); return libs.get(name); };
  const make = routing => {
    const env = { ...ENV, IDENTITY_SOURCE: 'entra', ENTRA_TENANTS: A + ',' + B, ATLAS_ADMIN_ROLES: 'ATLAS.Admin', ATLAS_PRESALES_ROLES: 'ATLAS.Presales', ATLAS_REVIEWER_ROLES: 'ATLAS.Reviewer', ...(routing ? { LIBRARY_ROUTING: routing } : {}) };
    env.LIBRARY = { idFromName: n => n, get: name => ({ fetch: r => { opened.push(name); return libraryRoutes(r, libFor(name), { env }); } }) };
    env.INTERVIEW = { idFromName: n => n, get: () => ({ fetch: async () => new Response('{"ok":true}', { headers: json }) }) };
    return env;
  };
  return { libs, libFor, opened, make };
}
const as = (env, tid, oid, email, roles = []) => session(env, { email, custom: { tid, oid, roles } });
const save = async (s, title) => { const r = await s.go('/api/library', { method: 'POST', body: JSON.stringify(story(title)), headers: json }); assert.equal(r.status, 201, await r.clone().text()); return (await r.json()).id; };
const erase = s => s.go('/api/me/erase', { method: 'POST', body: JSON.stringify({ confirmed: true }), headers: json });
const titlesOf = (lib, owner) => lib.rows('SELECT title FROM refs WHERE owner = ?', owner).map(r => r.title);
const ADA = A + ':' + OID1, BOB = A + ':' + OID2;
const adminSystem = { email: 'a', role: 'admin', tenant: A, tenantEnforced: true };

// Moves tenant A to a verified copy (global stays the routing, as in the window the review describes).
async function migrate(w, base) {
  // Since review fix F2 only an admin of the operator tenant, with ATLAS_MIGRATION_ENABLED=1, may start a migration: A is the operator here.
  const env = { ...base, ATLAS_SYSTEM_TENANT: A, ATLAS_MIGRATION_ENABLED: '1' };
  const g = w.libFor('global');
  const r = await libraryRoutes(new Request('https://atlas.internal/api/library/admin/migration/start', { method: 'POST', body: JSON.stringify({ tenant: A }),
    headers: { ...json, 'x-atlas-user': 'admin@x.test', 'x-atlas-role': 'admin', 'x-atlas-tenant': A, 'x-atlas-tenant-enforced': '1' } }), g, { env });
  assert.equal(r.status, 200, await r.clone().text());
  await maintenance.drain(g, adminSystem, { env, names: ['tenant-migration'] });
  const rep = await (await libraryRoutes(new Request('https://atlas.internal/api/library/admin/migration/' + A, { headers: { 'x-atlas-user': 'admin@x.test', 'x-atlas-role': 'admin', 'x-atlas-tenant': A, 'x-atlas-tenant-enforced': '1' } }), g, { env })).json();
  assert.equal(rep.phase, 'verified', JSON.stringify(rep).slice(0, 300));
}
// Seeds Ada and Bob (tenant A) through the real Worker in global routing, then copies tenant A.
async function copied() {
  const w = world(), g = w.make('global');
  const ada = await as(g, A, OID1, 'ada@example.test'), bob = await as(g, A, OID2, 'bob@example.test');
  const adaId = await save(ada, 'Ada pilot one'); await save(ada, 'Ada pilot two'); await save(bob, 'Bob pilot');
  ensureTables(w.libFor('global'));
  sqlOf(w.libFor('global')).exec("INSERT INTO profiles (subject, tenant, email, edits, signin, consents, created_at, updated_at, seen_at) VALUES (?, ?, ?, '{}', '{}', '{}', ?, ?, ?)", ADA, A, 'ada@example.test', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
  w.otherId = await save(await as(g, B, OID2, 'bob@other.test'), 'Other tenant draft');
  await migrate(w, g);
  assert.equal(titlesOf(w.libFor('tenant:' + A), ADA).length, 2, 'the copy holds Ada');
  return { w, g, ada, bob, adaId };
}

test('F4: global routing with a tenant copy: erase reaches the tenant object too and reports it separately', async () => {
  const { w, g, ada } = await copied();
  const out = await (await erase(ada)).json();
  assert.equal(out.libraryErased, true);
  assert.equal(out.tenantStoreErased, true, JSON.stringify(out));
  assert.equal(out.tenantStore.erased, true);
  assert.equal(out.erased, false); assert.equal(out.complete, false);
  assert.ok(!titlesOf(w.libFor('tenant:' + A), ADA).some(t => /Ada/.test(t)), 'no Ada title is left in the tenant copy');
  assert.ok(!titlesOf(w.libFor('global'), ADA).some(t => /Ada/.test(t)), 'nor in global');
  assert.deepEqual(titlesOf(w.libFor('tenant:' + A), BOB), ['Bob pilot'], "Bob's copy is untouched");
  void g;
});

test('F4: no tenant copy: global routing never opens a tenant object and the answer has no tenantStore field', async () => {
  const w = world(), g = w.make('global');
  const ada = await as(g, A, OID1, 'ada@example.test'); await save(ada, 'Ada solo');
  const out = await (await erase(ada)).json();
  assert.equal(out.libraryErased, true);
  assert.equal(out.tenantStore, undefined); assert.equal(out.tenantStoreErased, undefined);
  assert.ok(!w.opened.some(n => n.startsWith('tenant:')), 'opened: ' + w.opened);
});

test('F5: a published story held in the sealed object: sealedStoreErased is false, the hold is visible and the DPO can resolve it', async () => {
  const { w, adaId } = await copied();
  const global = w.libFor('global');
  sqlOf(global).exec("UPDATE refs SET status = 'published' WHERE id = ?", adaId);
  const t = w.make('tenant');
  const ada = await as(t, A, OID1, 'ada@example.test'), dpo = await as(t, A, '66666666-7777-4888-8999-0000000000ff', 'dpo@example.test', ['ATLAS.Admin']);
  const out = await (await erase(ada)).json();
  assert.equal(out.sealedStoreErased, false, 'something is held in the sealed object');
  assert.equal(out.sealedStore.erased, true);
  assert.equal(out.sealedStore.pendingReview.length, 1);
  assert.equal(out.sealedStore.pendingReview[0].kind, 'reference');
  const list = await (await dpo.go('/api/library/erasure-holds')).json();
  assert.ok(Array.isArray(list.items));
  assert.equal(list.sealedStore.source, 'sealedStore');
  const held = list.sealedStore.items.filter(h => h.status === 'pending_dpo');
  assert.equal(held.length, 1, JSON.stringify(list));
  // frozen sealed object: the DPO's decision is still accepted (it removes content only)
  assert.equal(frozen(global), true);
  const res = await dpo.go('/api/library/erasure-holds/' + held[0].id + '/resolve', { method: 'POST', body: JSON.stringify({ action: 'erase' }), headers: json });
  assert.equal(res.status, 200, await res.clone().text());
  const after = await (await dpo.go('/api/library/erasure-holds')).json();
  assert.equal(after.sealedStore.items.filter(h => h.status === 'pending_dpo').length, 0);
  // the same checks as the tenant object: a plain user is refused, another tenant's admin sees nothing of A
  assert.equal((await ada.go('/api/library/erasure-holds')).status, 403);
  const other = await as(t, B, OID2, 'bob@other.test', ['ATLAS.Admin']);
  const theirs = await (await other.go('/api/library/erasure-holds')).json();
  assert.deepEqual(theirs.sealedStore?.items ?? [], []);
});

test('F5: nothing held: sealedStoreErased is true', async () => {
  const { w } = await copied();
  const t = w.make('tenant');
  const ada = await as(t, A, OID1, 'ada@example.test');
  const out = await (await erase(ada)).json();
  assert.equal(out.sealedStoreErased, true, JSON.stringify(out.sealedStore));
  assert.deepEqual(out.sealedStore.pendingReview, []);
});

for (const [label, routing, expectKey, objects] of [['tenant routing', 'tenant', 'sealedStore', ['tenant:' + A, 'global']], ['global routing with a copy', 'global', 'tenantStore', ['global', 'tenant:' + A]]]) {
  test(`F6: privacy delete and profile delete reach both objects (${label})`, async () => {
    const { w } = await copied();
    const env = w.make(routing), ada = await as(env, A, OID1, 'ada@example.test');
    const has = name => w.libFor(name).rows('SELECT COUNT(*) AS n FROM profiles WHERE subject = ?', ADA)[0].n;
    assert.deepEqual(objects.map(has), [1, 1]);
    const out = await (await ada.go('/api/library/privacy/delete', { method: 'POST', body: '{}', headers: json })).json();
    assert.ok(out.outcomes.find(o => o.store === 'profile').removed === 1, JSON.stringify(out));
    assert.ok(out[expectKey], 'reported separately: ' + Object.keys(out));
    assert.equal(out[expectKey].ok, true);
    assert.ok(out[expectKey].outcomes.find(o => o.store === 'profile').removed === 1);
    assert.deepEqual(objects.map(has), [0, 0]);
    // profile delete
    for (const name of objects) sqlOf(w.libFor(name)).exec("INSERT INTO profiles (subject, tenant, email, edits, signin, consents, created_at, updated_at, seen_at) VALUES (?, ?, ?, '{}', '{}', '{}', 'x', 'x', 'x')", ADA, A, 'ada@example.test');
    const p = await (await ada.go('/api/library/profile/delete', { method: 'POST', body: '{}', headers: json })).json();
    assert.equal(p.deleted, true);
    assert.equal(p[expectKey].ok, true); assert.equal(p[expectKey].deleted, true);
    assert.deepEqual(objects.map(has), [0, 0]);
  });
}

test('F6: global routing with no copy: delete stays on global only', async () => {
  const w = world(), g = w.make('global'), ada = await as(g, A, OID1, 'ada@example.test');
  const out = await (await ada.go('/api/library/privacy/delete', { method: 'POST', body: '{}', headers: json })).json();
  assert.equal(out.tenantStore, undefined);
  assert.ok(!w.opened.some(n => n.startsWith('tenant:')));
});

test('F6: a failing sealed delete is reported, never hidden', async () => {
  const { w } = await copied();
  const env = w.make('tenant'), orig = env.LIBRARY.get;
  env.LIBRARY.get = name => name === 'global' ? { fetch: async () => { throw new Error('boom'); } } : orig(name);
  const ada = await as(env, A, OID1, 'ada@example.test');
  const out = await (await ada.go('/api/library/privacy/delete', { method: 'POST', body: '{}', headers: json })).json();
  assert.equal(out.sealedStore.ok, false);
  assert.match(out.sealedStore.reason, /^[A-Z_]+$/);
});

test('F6 retention: the cron in tenant routing ages out expired rows of the sealed object and changes nothing else', async () => {
  const { w } = await copied();
  const global = w.libFor('global');
  assert.equal(frozen(global), true);
  const old = '2025-01-01T00:00:00.000Z';
  sqlOf(global).exec("INSERT INTO outreach (id, kind, created_at, tenant) VALUES ('o-old', 'x', ?, ?)", old, A);
  // an old draft (private, never submitted) and an old finished story
  const refs = global.rows('SELECT id, state FROM refs WHERE owner = ? ORDER BY id', ADA);
  const draftId = refs[0].id;
  sqlOf(global).exec('UPDATE refs SET state = ?, updated_at = ? WHERE id = ?', JSON.stringify({ ...JSON.parse(refs[0].state || '{}'), draft: true }), old, draftId);
  const keepId = refs[1].id;
  // another tenant's old draft in the same object is swept too (the object holds every tenant it once served)
  const otherId = w.otherId;
  sqlOf(global).exec('UPDATE refs SET state = ?, updated_at = ? WHERE id = ?', JSON.stringify({ draft: true }), old, otherId);
  const env = { ...w.make('tenant'), ATLAS_SYSTEM_TENANT: A };
  const waits = [];
  await scheduled({}, env, { waitUntil: p => waits.push(p) });
  await Promise.all(waits);
  assert.equal(global.rows('SELECT title FROM refs WHERE id = ?', otherId)[0].title, '[erased]', 'tenant B draft aged out as well');
  assert.equal(global.rows("SELECT COUNT(*) AS n FROM outreach WHERE id = 'o-old'")[0].n, 0, 'the expired outreach row is gone');
  assert.equal(global.rows('SELECT title FROM refs WHERE id = ?', draftId)[0].title, '[erased]', 'the expired draft lost its content');
  assert.ok(global.rows('SELECT title FROM refs WHERE id = ?', keepId)[0].title.length > 0, 'a story that is not expired stays');
  assert.equal(titlesOf(global, BOB).length, 1, "Bob's story stays");
  assert.equal(global.rows('SELECT COUNT(*) AS n FROM profiles')[0].n, 1, 'profiles are not retention-swept');
  // still read-only for every write
  assert.equal(frozen(global), true);
  const r = await libraryRoutes(new Request('https://atlas.internal/api/library', { method: 'POST', body: JSON.stringify(story('Late write')), headers: { ...json, 'x-atlas-user': ADA, 'x-atlas-role': 'user', 'x-atlas-tenant': A, 'x-atlas-tenant-enforced': '1' } }), global, { env: w.make('tenant') });
  assert.equal(r.status, 503);
});

test('F6 retention: the sealed job does not run other jobs on the frozen object (no invitations, no stale scan)', async () => {
  const { w } = await copied();
  const global = w.libFor('global'), before = global.rows('SELECT COUNT(*) AS n FROM invitations')[0].n;
  const env = { ...w.make('tenant'), ATLAS_SYSTEM_TENANT: A };
  const waits = [];
  await scheduled({}, env, { waitUntil: p => waits.push(p) });
  await Promise.all(waits);
  assert.equal(global.rows('SELECT COUNT(*) AS n FROM invitations')[0].n, before);
  const names = new Set(global.rows("SELECT name FROM maintenance_jobs WHERE runs > 0").map(r => r.name));
  for (const n of names) assert.ok(['tenant-migration', 'sealed-retention', 'chain-verify'].includes(n), 'unexpected job ran: ' + n);
});

test('F10: a bad LIBRARY_ROUTING on /api/me/export is the JSON 503', async () => {
  const w = world(), env = w.make('bogus');
  const ada = await as({ ...env, LIBRARY_ROUTING: 'global' }, A, OID1, 'ada@example.test');
  const res = await ada.go('/api/me/export', { headers: { Origin: ORIGIN, 'X-Atlas-CSRF': ada.csrf } }, env);
  assert.equal(res.status, 503);
  assert.equal((await res.json()).code, 'LIBRARY_ROUTING');
});
