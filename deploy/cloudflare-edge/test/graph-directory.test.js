// ATL-125b: Graph fills the same directory rows DNA fills (source 'graph'), off the request path, once per subject per refresh window.
// Fake Graph and token endpoint only; the Library runs on in-memory SQLite.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as profile from '../src/profile.js';
import { Library, sqlOf } from './hold.js';
import { memorySql } from './sqlite.js';
import { fakeFetch, jsonRes, assertNoLeak } from './connectors-fake.js';

const NOW = '2026-12-10T10:00:00.000Z', HOUR = 36e5, DAY = 864e5;
const TID = 'aaaaaaaa-0000-0000-0000-000000000001', OID = 'bbbbbbbb-0000-0000-0000-000000000002';
const GRAPH = { DATA_MODE: 'production', DIRECTORY_SOURCE: 'graph', GRAPH_TENANT: TID, GRAPH_CLIENT_ID: 'client-id-1', GRAPH_CLIENT_SECRET: 'GRAPH-SECRET-VALUE', ENTRA_TENANTS: TID };
const ALEX = { email: `${TID}:${OID}`, mail: 'alex.martin@example.com', role: 'user', tenant: TID, idp: {} };
const USER = { id: OID, displayName: 'Alex Martin', givenName: 'Alex', jobTitle: 'Data engineer', mail: 'alex.martin@example.com', userPrincipalName: 'alex.martin@example.com' };
const MANAGER = { displayName: 'Bea Boss', mail: 'bea.boss@example.com', userPrincipalName: 'bea.boss@example.com' };

function world(handler) {
  const t = { clock: Date.parse(NOW), pending: [], logs: [] };
  t.l = new Library(memorySql(), { now: () => new Date(t.clock).toISOString() });
  t.fetch = fakeFetch(handler || (c => {
    if (c.url.startsWith('https://login.microsoftonline.com/')) return { access_token: 'TOKEN-VALUE-1', expires_in: 3600 };
    return c.url.includes('/manager') ? MANAGER : USER;
  }));
  t.graphCalls = () => t.fetch.calls.filter(c => c.url.startsWith('https://graph.microsoft.com/')).length;
  t.resolve = async (env = GRAPH, user = ALEX) => {
    const prev = console.log; console.log = (...a) => t.logs.push(a.join(' '));
    try { return await profile.resolveProfile(t.l, env, user, {}, { fetcher: t.fetch, waitUntil: p => t.pending.push(p), graphDeps: { fetch: t.fetch, tokens: new Map(), sleep: async () => {} } }); }
    finally { console.log = prev; }
  };
  t.settle = async () => { const p = t.pending.splice(0), prev = console.log; console.log = (...a) => t.logs.push(a.join(' ')); try { await Promise.all(p); } finally { console.log = prev; } };
  return t;
}
const SCAN = { tenantEnforced: true, tenant: TID };
const stored = t => t.l.rows("SELECT * FROM directory WHERE source = 'graph'");

test('first read: the lookup is off the request path (waitUntil); afterwards the row is stored with source graph, the key is the address, the tenant is set', async () => {
  const t = world();
  const first = await t.resolve();
  assert.equal(t.graphCalls(), 0, 'nothing was fetched on the request path'); assert.equal(t.pending.length, 1);
  assert.equal(first.fields.title, null); assert.deepEqual(first.sources.find(s => s.id === 'graph'), { id: 'graph', state: 'not_found' });
  await t.settle();
  assert.equal(t.graphCalls(), 2, 'user and manager, one lookup');
  const [row] = stored(t);
  assert.deepEqual({ key: row.key, source: row.source, name: row.name, given_name: row.given_name, title: row.title, manager_name: row.manager_name, manager_email: row.manager_email, batch: row.batch, tenant: row.tenant, fetched_at: row.fetched_at },
    { key: 'alex.martin@example.com', source: 'graph', name: 'Alex Martin', given_name: 'Alex', title: 'Data engineer', manager_name: 'Bea Boss', manager_email: 'bea.boss@example.com', batch: 'pull', tenant: TID, fetched_at: NOW });
  const second = await t.resolve();
  assert.deepEqual([second.fields.title.value, second.fields.title.from, second.fields.managerEmail.value, second.fields.managerEmail.from], ['Data engineer', 'graph', 'bea.boss@example.com', 'graph']);
  assert.equal(second.firstName, 'Alex'); assert.deepEqual(second.sources.find(s => s.id === 'graph'), { id: 'graph', state: 'ok' });
});

test('the existing directory consumers work unchanged on a graph row (people lookup and the N+1 for the claim confirmer)', async () => {
  const t = world(); await t.resolve(); await t.settle();
  assert.deepEqual(profile.lookupPerson(t.l, 'alex.martin@example.com', TID), { email: 'alex.martin@example.com', name: 'Alex Martin', title: 'Data engineer', from: 'graph' });
  assert.deepEqual(profile.directoryManager(t.l, 'alex.martin@example.com', TID), { email: 'bea.boss@example.com', name: 'Bea Boss', from: 'graph' });
  assert.equal(profile.directoryManager(t.l, 'alex.martin@example.com', 'dddddddd-0000-0000-0000-000000000004'), null, 'another tenant sees nothing');
});

test('refresh window: no lookup inside 24 h; one after; GRAPH_REFRESH_HOURS is honoured; one lookup per subject per window even while it is in flight', async () => {
  const t = world(); await t.resolve(); await t.settle();
  const base = t.graphCalls();
  t.clock += 23 * HOUR; await t.resolve(); assert.equal(t.pending.length, 0, 'fresh for 24 h'); assert.equal(t.graphCalls(), base);
  t.clock += 2 * HOUR; await t.resolve(); await t.resolve(); await t.resolve();
  assert.equal(t.pending.length, 1, 'three reads while stale schedule one lookup'); await t.settle(); assert.equal(t.graphCalls(), base + 2);
  const short = world(); const env = { ...GRAPH, GRAPH_REFRESH_HOURS: '2' };
  await short.resolve(env); await short.settle(); short.clock += HOUR; await short.resolve(env); assert.equal(short.pending.length, 0);
  short.clock += 2 * HOUR; await short.resolve(env); assert.equal(short.pending.length, 1);
});

test('a failed lookup is not retried inside the window and stores nothing; the state reads error; no secret or token is logged', async () => {
  const t = world(c => (c.url.startsWith('https://login.microsoftonline.com/') ? jsonRes({ error: 'invalid_client', error_description: 'GRAPH-SECRET-VALUE' }, 401) : USER));
  await t.resolve(); await t.settle();
  const calls = t.fetch.calls.length; assert.equal(stored(t).length, 0);
  const again = await t.resolve(); assert.equal(t.pending.length, 0, 'no second attempt inside the window'); assert.equal(t.fetch.calls.length, calls);
  assert.deepEqual(again.sources.find(s => s.id === 'graph'), { id: 'graph', state: 'error' });
  assertNoLeak(assert, [t.logs], ['GRAPH-SECRET-VALUE', 'TOKEN-VALUE-1', 'client-id-1']);
  t.clock += 25 * HOUR; await t.resolve(); assert.equal(t.pending.length, 1, 'tried again after the window');
});

// Review fix: a not-found answer cannot confirm the address the row is keyed by, so it writes nothing (an empty row keyed by an unchecked
// sign-in address would blank whoever owns that address). It is still a miss for the window: no second lookup.
test('a person Graph does not know is a miss for the window: nothing is stored, the state reads not_found', async () => {
  const t = world(c => (c.url.startsWith('https://login.microsoftonline.com/') ? { access_token: 'T', expires_in: 3600 } : jsonRes({}, 404)));
  await t.resolve(); await t.settle();
  assert.equal(stored(t).length, 0);
  const calls = t.fetch.calls.length, again = await t.resolve(); assert.equal(t.fetch.calls.length, calls); assert.equal(t.pending.length, 0);
  assert.deepEqual(again.sources.find(s => s.id === 'graph'), { id: 'graph', state: 'not_found' });
});

// Review fix (ATL-125b): the lookup is by the verified oid, but the row is keyed by the sign-in email claim, which is not verified for a
// B2B guest. A row is written only when Graph's own mail or userPrincipalName for that oid is the key; otherwise nothing is written.
const VICTIM = 'victim@example.com';
const seedVictim = (t, at) => { profile.ensure(t.l); sqlOf(t.l).exec(`INSERT OR REPLACE INTO directory (key, source, name, given_name, title, manager_name, manager_email, batch, fetched_at, tenant)
  VALUES (?, 'graph', 'Vic Tim', 'Vic', 'Chief Financial Officer', 'Real Boss', 'real.boss@example.com', 'pull', ?, ?)`, VICTIM, at, TID); };
test('a guest whose email claim names someone else cannot overwrite that person\'s row: Graph says guest@, nothing is written, a mismatch reason is logged', async () => {
  const GUEST = { ...USER, displayName: 'Gus Guest', jobTitle: 'Intruder', mail: 'guest@partner.example', userPrincipalName: 'guest_partner.example#EXT#@tenant.onmicrosoft.com' };
  const t = world(c => (c.url.startsWith('https://login.microsoftonline.com/') ? { access_token: 'T', expires_in: 3600 } : c.url.includes('/manager') ? MANAGER : GUEST));
  const old = new Date(Date.parse(NOW) - 2 * DAY).toISOString();
  seedVictim(t, old);
  const guest = { ...ALEX, mail: VICTIM };
  await t.resolve(GRAPH, guest); assert.equal(t.pending.length, 1, 'the stale row schedules one lookup'); await t.settle();
  const [row] = stored(t);
  assert.deepEqual([row.key, row.name, row.title, row.manager_email, row.fetched_at], [VICTIM, 'Vic Tim', 'Chief Financial Officer', 'real.boss@example.com', old], 'the victim row is untouched');
  assert.equal(stored(t).length, 1, 'no row for any other key either');
  const metric = t.logs.map(l => { try { return JSON.parse(l); } catch { return null; } }).find(x => x?.atlas_metric === 'graph_lookup');
  assert.equal(metric.reason, 'GRAPH:IDENTITY_MISMATCH');
  assertNoLeak(assert, [t.logs], [VICTIM, 'guest@partner.example', 'Gus Guest', 'Vic Tim', 'Intruder', OID]);
  const calls = t.fetch.calls.length; await t.resolve(GRAPH, guest);
  assert.equal(t.pending.length, 0, 'the mismatch counts as this subject\'s lookup for the window'); assert.equal(t.fetch.calls.length, calls);
});

test('the address check is case-insensitive and trimmed, and the userPrincipalName counts when mail is another address', async () => {
  for (const u of [{ mail: '  Alex.Martin@EXAMPLE.com ', userPrincipalName: 'x@tenant.onmicrosoft.com' }, { mail: 'alias@example.com', userPrincipalName: 'ALEX.MARTIN@example.com' }]) {
    const t = world(c => (c.url.startsWith('https://login.microsoftonline.com/') ? { access_token: 'T', expires_in: 3600 } : c.url.includes('/manager') ? MANAGER : { ...USER, ...u }));
    await t.resolve(); await t.settle();
    const [row] = stored(t); assert.equal(row?.key, 'alex.martin@example.com', JSON.stringify(u)); assert.equal(row.name, 'Alex Martin');
  }
});

test('a Graph not-found for a guest claiming another address does not blank that person\'s row', async () => {
  const t = world(c => (c.url.startsWith('https://login.microsoftonline.com/') ? { access_token: 'T', expires_in: 3600 } : jsonRes({}, 404)));
  const old = new Date(Date.parse(NOW) - 2 * DAY).toISOString();
  seedVictim(t, old);
  await t.resolve(GRAPH, { ...ALEX, mail: VICTIM }); await t.settle();
  const [row] = stored(t); assert.deepEqual([row.name, row.title, row.fetched_at], ['Vic Tim', 'Chief Financial Officer', old]);
});

test('no lookup unless: production data mode, the person is in the Graph tenant, the oid is a GUID, config complete', async () => {
  const other = world(); await other.resolve(GRAPH, { ...ALEX, tenant: 'dddddddd-0000-0000-0000-000000000004', email: `dddddddd-0000-0000-0000-000000000004:${OID}` });
  const test_ = world(); await test_.resolve({ ...GRAPH, DATA_MODE: undefined });
  const pin = world(); await pin.resolve(GRAPH, { email: 'alex.martin@example.com', mail: 'alex.martin@example.com', role: 'user', tenant: '', idp: {} });
  const half = world(); await half.resolve({ ...GRAPH, GRAPH_CLIENT_SECRET: '' });
  for (const [name, w] of [['other tenant', other], ['test mode', test_], ['no oid', pin], ['config incomplete', half]]) { assert.equal(w.pending.length, 0, name); assert.equal(w.fetch.calls.length, 0, name); }
});

test('DNA is unchanged when DIRECTORY_SOURCE is unset: no graph source, no Graph call, the DNA pull still runs', async () => {
  const t = world(), env = { DATA_MODE: 'production', DNA_PROFILE_URL: 'https://dna.example/people/{email}', DNA_FIELD_MAP: '{"name":"displayName","title":"job.title"}', DNA_API_KEY: 'k', GRAPH_TENANT: TID, GRAPH_CLIENT_ID: 'x', GRAPH_CLIENT_SECRET: 'y', ENTRA_TENANTS: TID };
  const dna = async url => (String(url).startsWith('https://dna.example/') ? new Response(JSON.stringify({ displayName: 'Alex Martin', job: { title: 'From DNA' } }), { status: 200, headers: { 'content-type': 'application/json' } }) : jsonRes({}, 500));
  const p = await profile.resolveProfile(t.l, env, ALEX, {}, { fetcher: dna, waitUntil: x => t.pending.push(x) });
  assert.deepEqual(p.sources.map(s => s.id), ['dna', 'dna_export', 'signin', 'guess']); assert.equal(p.fields.title.value, 'From DNA'); assert.equal(t.pending.length, 0);
});

test('DIRECTORY_SOURCE=graph: the DNA pull is not called even when its variables are set; DNA and export rows still win per field', async () => {
  const t = world(), env = { ...GRAPH, DNA_PROFILE_URL: 'https://dna.example/people/{email}', DNA_FIELD_MAP: '{"name":"displayName"}', DNA_API_KEY: 'k' };
  await t.resolve(env); await t.settle();
  assert.equal(t.fetch.calls.some(c => c.url.startsWith('https://dna.example/')), false);
  t.l.housekeeping('dna-cache', () => t.l.exec(`INSERT OR REPLACE INTO directory (key, source, name, given_name, title, manager_name, manager_email, batch, fetched_at, tenant)
      VALUES (?, 'dna', ?, ?, ?, ?, ?, 'pull', ?, ?)`, 'alex.martin@example.com', '', '', 'Pushed title', '', '', NOW, TID));
  const p = await t.resolve(env);
  assert.equal(p.fields.title.value, 'Pushed title'); assert.equal(p.fields.title.from, 'dna'); assert.equal(p.fields.managerEmail.from, 'graph', 'a field DNA leaves empty comes from Graph');
});

test('the manager cannot be the person; values are bounded', async () => {
  const t = world(c => (c.url.startsWith('https://login.microsoftonline.com/') ? { access_token: 'T', expires_in: 3600 } : c.url.includes('/manager') ? { displayName: 'Alex', mail: 'ALEX.MARTIN@example.com' } : { ...USER, jobTitle: 'x'.repeat(500) }));
  await t.resolve(); await t.settle();
  const [row] = stored(t); assert.equal(row.manager_email, ''); assert.equal(row.title.length, 100);
});

test('daily housekeeping drops graph rows not refreshed for 30 days', async () => {
  const t = world(); await t.resolve(); await t.settle();
  t.clock += 29 * DAY; assert.equal(profile.daily(t.l, t.l.now(), SCAN).graphCachePurged, undefined); assert.equal(stored(t).length, 1);
  t.clock += 2 * DAY; assert.equal(profile.daily(t.l, t.l.now(), SCAN).graphCachePurged, 1); assert.equal(stored(t).length, 0);
});

// Review fix (directory reads): the reader's own profile reads directory rows by the sign-in address, which Entra does not verify for a
// B2B guest. A row that carries an oid is served only to the reader whose verified oid (x-atlas-user tid:oid) is that oid; a row with
// another oid is absent for that reader (the next source wins, or nothing), with reason DIRECTORY:OID_MISMATCH and no address or name.
const VICTIM_OID = 'cccccccc-0000-0000-0000-000000000003';
const metrics = t => t.logs.map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const seedRow = (t, source, key, oid, name, title, mgr) => { profile.ensure(t.l); sqlOf(t.l).exec(`INSERT OR REPLACE INTO directory (key, source, name, given_name, title, manager_name, manager_email, batch, fetched_at, tenant, entra_oid)
  VALUES (?, ?, ?, '', ?, 'Real Boss', ?, ?, ?, ?, ?)`, key, source, name, title, mgr, source === 'dna_export' ? 'b' : 'pull', NOW, TID, oid); };

test('a Graph row stores the oid it was fetched for', async () => {
  const t = world(); await t.resolve(); await t.settle();
  const [row] = stored(t); assert.equal(row.entra_oid, OID);
});

test('a guest whose email claim names someone else does not read that person\'s Graph row: another oid is absent, DIRECTORY:OID_MISMATCH, nothing leaks', async () => {
  const t = world();
  seedRow(t, 'graph', VICTIM, VICTIM_OID, 'Vic Tim', 'Chief Financial Officer', 'real.boss@example.com');
  const guest = { ...ALEX, mail: VICTIM }; // ALEX's verified oid, the victim's address in the email claim
  const p = await t.resolve(GRAPH, guest);
  assert.equal(p.fields.title, null); assert.equal(p.fields.managerEmail, null); assert.equal(p.fields.managerName, null);
  assert.notEqual(p.fields.name?.value, 'Vic Tim'); assert.equal(p.firstName, '');
  assert.deepEqual(p.sources.find(s => s.id === 'graph'), { id: 'graph', state: 'not_found' });
  const m = metrics(t).find(x => x.reason === 'DIRECTORY:OID_MISMATCH');
  assert.deepEqual(m, { atlas_metric: 'directory_read', source: 'graph', reason: 'DIRECTORY:OID_MISMATCH' });
  assertNoLeak(assert, [t.logs], [VICTIM, 'Vic Tim', 'Chief Financial Officer', 'real.boss@example.com', OID, VICTIM_OID]);
  const owner = await t.resolve(GRAPH, { ...ALEX, email: `${TID}:${VICTIM_OID}`, mail: VICTIM });
  assert.deepEqual([owner.fields.title.value, owner.fields.title.from, owner.fields.managerEmail.value], ['Chief Financial Officer', 'graph', 'real.boss@example.com'], 'the owner still reads it');
});

test('the oid binding applies to every own-profile source: dna and dna_export rows that carry another oid are absent; the next source wins', async () => {
  const t = world();
  seedRow(t, 'dna', VICTIM, VICTIM_OID, 'Vic Dna', 'Dna title', 'dna.boss@example.com');
  seedRow(t, 'dna_export', VICTIM, VICTIM_OID, 'Vic Export', 'Export title', 'export.boss@example.com');
  seedRow(t, 'graph', VICTIM, OID, 'Guest Self', 'Guest title', '');
  const p = await t.resolve(GRAPH, { ...ALEX, mail: VICTIM });
  assert.deepEqual([p.fields.name.value, p.fields.name.from, p.fields.title.value, p.fields.title.from, p.fields.managerEmail], ['Guest Self', 'graph', 'Guest title', 'graph', null]);
  assert.deepEqual(p.sources.filter(s => s.id !== 'signin' && s.id !== 'guess'), [{ id: 'dna', state: 'off' }, { id: 'dna_export', state: 'not_found' }, { id: 'graph', state: 'ok' }]);
  assert.deepEqual(metrics(t).filter(x => x.reason === 'DIRECTORY:OID_MISMATCH').map(x => x.source).sort(), ['dna', 'dna_export']);
});

test('residual: a row without any oid (DNA push or export by email, a legacy row) is still served by address, as before', async () => {
  const t = world();
  seedRow(t, 'dna_export', VICTIM, '', 'Vic Export', 'Export title', 'export.boss@example.com');
  const p = await t.resolve(GRAPH, { ...ALEX, mail: VICTIM });
  assert.deepEqual([p.fields.title.value, p.fields.title.from], ['Export title', 'dna_export']);
  assert.equal(metrics(t).some(x => x.reason === 'DIRECTORY:OID_MISMATCH'), false);
});

test('lookups of other people are unchanged: people lookup and the N+1 read a row whatever oid it carries (no reader binding)', async () => {
  const t = world();
  seedRow(t, 'graph', VICTIM, VICTIM_OID, 'Vic Tim', 'Chief Financial Officer', 'real.boss@example.com');
  assert.deepEqual(profile.lookupPerson(t.l, VICTIM, TID), { email: VICTIM, name: 'Vic Tim', title: 'Chief Financial Officer', from: 'graph' });
  assert.deepEqual(profile.directoryManager(t.l, VICTIM, TID), { email: 'real.boss@example.com', name: 'Real Boss', from: 'graph' });
});

test('ensure adds the entra_oid column to an existing directory table without touching its rows (additive, safe twice)', () => {
  const sql = memorySql(), l0 = new Library(sql, {});
  sqlOf(l0).exec(`CREATE TABLE directory (key TEXT NOT NULL, source TEXT NOT NULL, name TEXT, given_name TEXT, title TEXT, manager_name TEXT,
    manager_email TEXT, batch TEXT, fetched_at TEXT, tenant TEXT NOT NULL DEFAULT '', PRIMARY KEY (key, source, tenant))`);
  sqlOf(l0).exec("INSERT INTO directory (key, source, name, batch, fetched_at, tenant) VALUES ('a@example.com', 'dna', 'Old Row', 'pull', 'n', '')");
  const l = new Library(sql, {});
  profile.ensure(l); profile.ensure(new Library(sql, {}));
  assert.ok(l.rows("SELECT name FROM pragma_table_info('directory')").some(x => x.name === 'entra_oid'));
  assert.deepEqual(l.rows('SELECT key, name, entra_oid FROM directory').map(r => [r.key, r.name, r.entra_oid || '']), [['a@example.com', 'Old Row', '']]);
});
