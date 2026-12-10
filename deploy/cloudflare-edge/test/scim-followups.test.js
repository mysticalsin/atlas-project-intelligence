// ATL-125b follow-ups (handoff/decisions/ATL-125b-scim.md): (1) the daily jobs do not re-invite a deprovisioned person, (2) the SCIM record is in
// the subject-rights export and erasure reduces it to the lockout tombstone, (3) repeated bad SCIM bearers from one client get 429 (a valid bearer
// is never throttled), (4) a running interview of a person deprovisioned meanwhile is stopped on a later message. The review fixes are at the end.
// Synthetic only: no network, no secrets; every token is a test value.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { TID, TID2, OID, ORIGIN, PAGE, directEnv, network, mkDeps, hexLibrary, libraryNamespace, NOW } from './wire-helpers.js';
import { KEY as APIKEY, OID2 } from './api-helpers.js';
import { sqlOf } from './hold.js';
import { FakeStorage } from './reconnect-harness.js';
import { handle } from '../src/app.js';
import { drain } from '../src/maintenance.js';
import * as outreach from '../src/outreach.js';
import { exportMine, eraseMine } from '../src/subject-rights.js';
import { libraryRoutes } from '../src/library-routes.js';
import { limitRoute, limitOf, LIMITS } from '../src/ratelimit.js';
import * as scimModule from '../src/scim.js';
const { resetLockoutCache, LOCKOUT_TTL_MS } = scimModule;
const lockoutWatch = (...a) => scimModule.lockoutWatch(...a);
import { END_REASONS } from '../src/voice-runs.js';

const TOKEN = 'scim-test-token-0123456789-abcdefghijklmnop-not-real';
const SUB = `${TID}:${OID}`;
const USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
const PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
const deps = () => mkDeps(network({ keys: [APIKEY] }));
const envOf = (lib, over = {}) => { const env = directEnv({ SCIM_ENABLED: '1', SCIM_TOKEN: TOKEN, SCIM_TENANT: TID, ...over }); env.LIBRARY = over.LIBRARY || libraryNamespace(lib, env); return env; };
const call = (env, request, { log } = {}) => handle(request, env, PAGE, { entra: deps(), ...(log ? { log } : {}) });
const scim = (path, { method = 'GET', token = TOKEN, body, ip } = {}) => new Request(ORIGIN + '/scim/v2' + path, {
  method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body !== undefined ? { 'content-type': 'application/scim+json' } : {}), ...(ip ? { 'cf-connecting-ip': ip } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const fresh = async (over = {}) => { resetLockoutCache(); const lib = await hexLibrary(); return { lib, env: envOf(lib, over) }; };
const create = async (env, over = {}) => (await call(env, scim('/Users', { method: 'POST', body: { schemas: [USER], userName: 'ada@example.test', displayName: 'Ada Example', externalId: OID, active: true, ...over } }))).json();
const deactivate = (env, id) => call(env, scim('/Users/' + id, { method: 'PATCH', body: { schemas: [PATCH], Operations: [{ op: 'replace', path: 'active', value: false }] } }));
const SYSTEM = tenant => ({ email: 'atlas-cron', role: 'system', tenant, tenantEnforced: true });
const invitesTo = (lib, address, tenant = TID) => lib.rows("SELECT reason, status FROM invitations WHERE lower(email) = ? AND lower(COALESCE(tenant, '')) = ?", address, tenant);
// The seeded stories of TID (a1, b2, c3) and TID2 (d4) belong to seed@mantu.com; making them six months stale gives the scan work.
const staleStories = lib => sqlOf(lib).exec("UPDATE refs SET next_review = '2020-01-01T00:00:00Z'");
const signInAddress = (lib, address) => sqlOf(lib).exec("INSERT INTO profiles (subject, tenant, email, created_at, updated_at) VALUES (?, ?, ?, 'x', 'x')", SUB, TID, address);
const dueStaffing = (lib, address, tenant = TID, project = 'PRJ-9') => {
  outreach.ensure(lib);
  sqlOf(lib).exec(`INSERT INTO staffing (project_id, consultant_email, manager_email, manager_name, project_title, end_date, source, updated_at, tenant)
    VALUES (?, ?, '', '', 'Project', ?, 'staffing', ?, ?)`, project, address, lib.now().slice(0, 10), lib.now(), tenant);
};

// ---- 1. the daily jobs do not re-invite a deprovisioned person ----

test('six-month scan: no update invitation for a story owner whose SCIM record is deprovisioned (matched by userName)', async () => {
  const { lib, env } = await fresh();
  const u = await create(env, { userName: 'seed@mantu.com', externalId: OID2 });
  assert.equal((await deactivate(env, u.id)).status, 200);
  staleStories(lib);
  await drain(lib, SYSTEM(TID), { env, names: ['scan-stale'] });
  assert.deepEqual(invitesTo(lib, 'seed@mantu.com'), [], 'the leaver gets no new six-month invitation');
});

test('six-month scan: an active SCIM record, SCIM switched off, or another tenant still invite as before', async () => {
  { const { lib, env } = await fresh(); await create(env, { userName: 'seed@mantu.com', externalId: OID2 }); staleStories(lib);
    await drain(lib, SYSTEM(TID), { env, names: ['scan-stale'] });
    assert.equal(invitesTo(lib, 'seed@mantu.com').length, 3, 'active: invited'); }
  { const { lib, env } = await fresh(); const u = await create(env, { userName: 'seed@mantu.com', externalId: OID2 }); await deactivate(env, u.id); staleStories(lib);
    await drain(lib, SYSTEM(TID), { env: { ...env, SCIM_ENABLED: '0' }, names: ['scan-stale'] });
    assert.equal(invitesTo(lib, 'seed@mantu.com').length, 3, 'SCIM off: nothing is suppressed'); }
  { const { lib, env } = await fresh({ ENTRA_TENANTS: `${TID},${TID2}` }); const u = await create(env, { userName: 'seed@mantu.com', externalId: OID2 }); await deactivate(env, u.id); staleStories(lib);
    await drain(lib, SYSTEM(TID2), { env, names: ['scan-stale'] });
    assert.equal(invitesTo(lib, 'seed@mantu.com', TID2).length, 1, 'another tenant is not governed by this SCIM record'); }
});

test('six-month scan: a dismissed invitation of a leaver is not re-created the next day (the close is not undone)', async () => {
  const { lib, env } = await fresh();
  await create(env, { userName: 'seed@mantu.com', externalId: OID2 });
  staleStories(lib);
  await drain(lib, SYSTEM(TID), { env, names: ['scan-stale'] });
  assert.equal(invitesTo(lib, 'seed@mantu.com').filter(i => i.status === 'open').length, 3);
  const id = lib.rows("SELECT id FROM scim_users WHERE oid = ?", OID2)[0].id;
  await deactivate(env, id);
  assert.ok(invitesTo(lib, 'seed@mantu.com').every(i => i.status === 'dismissed'), 'the close dismissed them');
  await drain(lib, SYSTEM(TID), { env, names: ['scan-stale'] });
  assert.equal(invitesTo(lib, 'seed@mantu.com').filter(i => i.status === 'open').length, 0, 'no fresh invitation replaces the closed ones');
});

test('staffing due dates: no invitation and no outreach for a deprovisioned person (matched by the profile sign-in address); others are invited', async () => {
  const { lib, env } = await fresh();
  const u = await create(env);
  signInAddress(lib, 'ada.work@example.test');
  await deactivate(env, u.id);
  dueStaffing(lib, 'ada.work@example.test');
  dueStaffing(lib, 'ada@example.test', TID, 'PRJ-8');
  dueStaffing(lib, 'bob@example.test');
  const { outs } = await drain(lib, SYSTEM(TID), { env, names: ['outreach-daily'] });
  assert.deepEqual(invitesTo(lib, 'ada.work@example.test'), [], 'profile address');
  assert.deepEqual(invitesTo(lib, 'ada@example.test'), [], 'userName');
  assert.equal(lib.rows("SELECT COUNT(*) AS n FROM outreach WHERE lower(to_email) LIKE 'ada%'")[0].n, 0, 'no outreach queued for the leaver');
  assert.equal(invitesTo(lib, 'bob@example.test').length, 1, 'another person is invited');
  assert.equal(outs['outreach-daily'].scimSuppressed, 2);
});

test('staffing due dates: after DELETE (names erased) the profile address still suppresses; SCIM off does not', async () => {
  const { lib, env } = await fresh();
  const u = await create(env);
  signInAddress(lib, 'ada.work@example.test');
  assert.equal((await call(env, scim('/Users/' + u.id, { method: 'DELETE' }))).status, 204);
  dueStaffing(lib, 'ada.work@example.test');
  await drain(lib, SYSTEM(TID), { env, names: ['outreach-daily'] });
  assert.deepEqual(invitesTo(lib, 'ada.work@example.test'), []);
  await drain(lib, SYSTEM(TID), { env: { ...env, SCIM_ENABLED: undefined }, names: ['outreach-daily'] });
  assert.equal(invitesTo(lib, 'ada.work@example.test').length, 1, 'SCIM off: the daily job behaves as before');
});

// ---- 2. subject rights ----

const subjectUser = (over = {}) => ({ email: SUB, mail: 'ada.work@example.test', role: 'user', tenant: TID, tenantEnforced: true, subj: 'f'.repeat(32), ...over });

test('export: the person\'s SCIM record is in their subject-rights export; another person\'s or another tenant\'s is not', async () => {
  const { lib, env } = await fresh();
  const u = await create(env);
  await create(env, { userName: 'bob@example.test', displayName: 'Bob', externalId: OID2 });
  sqlOf(lib).exec("INSERT INTO scim_users (id, tenant, oid, user_name, display_name, active, deleted, created_at, updated_at) VALUES (?, ?, ?, 'other@example.test', 'Other', 1, 0, 'x', 'x')", 'ef01'.repeat(8), TID2, OID);
  const out = exportMine(lib, subjectUser(), 'f'.repeat(32));
  assert.deepEqual(Object.keys(out.scim).sort(), ['active', 'createdAt', 'deactivatedAt', 'deleted', 'displayName', 'id', 'objectId', 'updatedAt', 'userName']);
  assert.equal(out.scim.deactivatedAt, null, 'active: no deactivation time');
  assert.equal(out.scim.id, u.id); assert.equal(out.scim.objectId, OID); assert.equal(out.scim.userName, 'ada@example.test');
  assert.equal(out.scim.displayName, 'Ada Example'); assert.equal(out.scim.active, true); assert.equal(out.scim.deleted, false);
  assert.ok(!JSON.stringify(out).includes('bob@example.test') && !JSON.stringify(out).includes('other@example.test'));
  assert.equal(exportMine(lib, subjectUser({ email: `${TID}:dddddddd-dddd-4ddd-8ddd-dddddddddddd` }), 'e'.repeat(32)).scim, null, 'no record: null');
  // The library privacy export (operate.js) carries the same section.
  const res = await libraryRoutes(new Request('https://atlas.internal/api/library/privacy/export', { headers: { 'x-atlas-user': SUB, 'x-atlas-role': 'user', 'x-atlas-email': 'ada.work@example.test', 'x-atlas-tenant': TID, 'x-atlas-tenant-enforced': '1' } }), lib, { env });
  assert.equal((await res.json()).scim.objectId, OID);
});

test('erasure of an active person erases the displayName and keeps the userName Entra matches on, so a later deactivation by Entra still locks them out', async () => {
  const { lib, env } = await fresh();
  const u = await create(env);
  const out = eraseMine(lib, subjectUser(), 'f'.repeat(32));
  assert.equal(out.counts.scimRecord, 1);
  const row = lib.rows('SELECT * FROM scim_users WHERE id = ?', u.id)[0];
  assert.deepEqual([row.oid, row.user_name, row.display_name, Number(row.active), Number(row.deleted)], [OID, 'ada@example.test', '', 1, 0]);
  assert.ok(!JSON.stringify(lib.rows('SELECT * FROM scim_users')).includes('Ada Example'), 'no display name left');
  assert.equal((await deactivate(env, u.id)).status, 200, 'the id Entra holds still answers');
  resetLockoutCache();
  const check = await libraryRoutes(new Request('https://atlas.internal/api/library/scim/check?oid=' + OID, { headers: { 'x-atlas-user': 'scim', 'x-atlas-role': 'system', 'x-atlas-tenant': TID, 'x-atlas-tenant-enforced': '1' } }), lib, { env });
  assert.deepEqual(await check.json(), { deprovisioned: true });
  assert.equal(eraseMine(lib, subjectUser(), 'f'.repeat(32)).counts.scimRecord, 1, 'now deprovisioned: a second erasure erases the userName');
  assert.equal(lib.rows('SELECT user_name FROM scim_users WHERE id = ?', u.id)[0].user_name, '');
  assert.equal(eraseMine(lib, subjectUser(), 'f'.repeat(32)).counts.scimRecord, undefined, 'a third erasure has nothing left to erase');
});

test('erasure of a deprovisioned person keeps the tombstone: the lockout still holds', async () => {
  const { lib, env } = await fresh();
  const u = await create(env);
  await deactivate(env, u.id);
  eraseMine(lib, subjectUser(), 'f'.repeat(32));
  const row = lib.rows('SELECT * FROM scim_users WHERE id = ?', u.id)[0];
  assert.deepEqual([row.oid, row.user_name, row.display_name, Number(row.active)], [OID, '', '', 0]);
  const check = await libraryRoutes(new Request('https://atlas.internal/api/library/scim/check?oid=' + OID, { headers: { 'x-atlas-user': 'scim', 'x-atlas-role': 'system', 'x-atlas-tenant': TID, 'x-atlas-tenant-enforced': '1' } }), lib, { env });
  assert.deepEqual(await check.json(), { deprovisioned: true });
});

test('library privacy delete (operate.js) scrubs the SCIM record the same way and reports it', async () => {
  const { lib, env } = await fresh();
  const u = await create(env);
  const res = await libraryRoutes(new Request('https://atlas.internal/api/library/privacy/delete', { method: 'POST', body: '{}', headers: { 'x-atlas-user': SUB, 'x-atlas-role': 'user', 'x-atlas-email': 'ada.work@example.test', 'x-atlas-tenant': TID, 'x-atlas-tenant-enforced': '1' } }), lib, { env });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.deepEqual(body.outcomes.find(o => o.store === 'scim'), { store: 'scim', removed: 0, scrubbed: 1, error: null });
  const row = lib.rows('SELECT * FROM scim_users WHERE id = ?', u.id)[0];
  assert.deepEqual([row.oid, row.user_name, row.display_name], [OID, 'ada@example.test', ''], 'active: the userName stays for Entra matching');
});

// ---- 3. failed bearer throttle ----

function limiter() {
  const stores = new Map(), calls = [];
  const st = n => stores.get(n) || stores.set(n, new FakeStorage()).get(n);
  return { stores, calls, idFromName: n => n, get: name => ({ fetch: async r => { calls.push({ name, body: JSON.parse(await r.clone().text()) }); return limitRoute(r, st(name)); } }) };
}

test('SCIM_BEARER_FAIL_HOUR: default 20, RL_ override', () => {
  assert.equal(LIMITS.SCIM_BEARER_FAIL_HOUR, 20);
  assert.equal(limitOf({ RL_SCIM_BEARER_FAIL_HOUR: '3' }, 'SCIM_BEARER_FAIL_HOUR'), 3);
});

test('after RL_SCIM_BEARER_FAIL_HOUR bad bearers from one client, that client\'s bad bearers get 429; the right token from it still works; other clients are not affected', async () => {
  const itv = limiter();
  const { env } = await fresh({ INTERVIEW: itv, RL_SCIM_BEARER_FAIL_HOUR: '3' });
  const lines = [];
  for (let i = 0; i < 3; i++) assert.equal((await call(env, scim('/Users', { token: 'wrong-' + i, ip: '203.0.113.7' }))).status, 401, 'failure ' + (i + 1));
  const r = await call(env, scim('/Users', { token: 'wrong-again', ip: '203.0.113.7' }), { log: l => lines.push(String(l)) });
  assert.equal(r.status, 429);
  assert.match(r.headers.get('content-type'), /^application\/scim\+json/);
  assert.ok(Number(r.headers.get('retry-after')) >= 1);
  assert.match(lines.join('\n'), /RATE:SCIM_BEARER/);
  // Review fix: the bearer is compared first. A valid bearer is never throttled (Entra shares egress addresses), and it makes no limiter call.
  const before = itv.calls.length;
  assert.equal((await call(env, scim('/Users', { ip: '203.0.113.7' }))).status, 200, 'the right token from a throttled address is served');
  assert.equal(itv.calls.length, before, 'a valid bearer does not consult the limiter');
  assert.equal((await call(env, scim('/Users', { token: 'wrong-later', ip: '203.0.113.7' }))).status, 429, 'a success does not reset the failures');
  assert.equal((await call(env, scim('/Users', { ip: '198.51.100.9' }))).status, 200, 'another client is not throttled');
  assert.equal((await call(env, scim('/Users', { token: 'wrong', ip: '198.51.100.9' }))).status, 401);
  // The limiter is keyed by a salted hash of the address, never the address.
  assert.ok(itv.calls.length > 0 && itv.calls.every(c => /^scim:[0-9a-f]{16}$/.test(c.name) && !c.name.includes('203.0.113.7')), itv.calls.map(c => c.name).join());
});

test('a valid token is never throttled by its own success: successes are not counted', async () => {
  const itv = limiter();
  const { env } = await fresh({ INTERVIEW: itv, RL_SCIM_BEARER_FAIL_HOUR: '1' });
  for (let i = 0; i < 25; i++) assert.equal((await call(env, scim('/Users', { ip: '203.0.113.7' }))).status, 200, 'success ' + (i + 1));
  assert.equal(itv.calls.length, 0, 'a valid bearer never reaches the limiter');
});

test('limiter unavailable (no binding, an error, a bad answer): valid provisioning still works, bad bearers are 401, and an alert is logged', async () => {
  const broken = [
    undefined,
    { idFromName: n => n, get: () => ({ fetch: async () => { throw new Error('do down'); } }) },
    { idFromName: n => n, get: () => ({ fetch: async () => new Response('nope', { status: 500 }) }) },
  ];
  for (const INTERVIEW of broken) {
    const { env } = await fresh();
    env.INTERVIEW = INTERVIEW;
    const lines = [];
    assert.equal((await call(env, scim('/Users', { ip: '203.0.113.7' }), { log: l => lines.push(String(l)) })).status, 200, 'valid provisioning is never blocked by the throttle');
    for (let i = 0; i < 4; i++) assert.equal((await call(env, scim('/Users', { token: 'wrong', ip: '203.0.113.7' }), { log: l => lines.push(String(l)) })).status, 401);
    assert.match(lines.join('\n'), /SCIM:LIMIT_UNAVAILABLE/);
  }
});

// ---- 4. a running interview ----

test('lockoutWatch: checks at most once per LOCKOUT_TTL_MS on client messages and stops the session once when the person is deprovisioned', async () => {
  let t = NOW; const answers = [false, true, true]; const checks = []; let stopped = 0;
  const env = { SCIM_ENABLED: '1', SCIM_TENANT: TID, IDENTITY_SOURCE: 'entra', ENTRA_TENANTS: TID };
  const w = lockoutWatch({ env, sub: SUB, now: () => t, onBlocked: () => { stopped++; }, check: async (e, s) => { checks.push(s); return answers.shift(); } });
  assert.equal(w.poke(), null, 'the connect was just checked by the Worker: no check right away');
  t += LOCKOUT_TTL_MS; await w.poke();
  assert.equal(stopped, 0); assert.equal(checks.length, 1);
  t += 1000; assert.equal(w.poke(), null, 'throttled');
  t += LOCKOUT_TTL_MS; await w.poke();
  assert.equal(stopped, 1, 'deprovisioned: stopped');
  t += LOCKOUT_TTL_MS; assert.equal(w.poke(), null, 'once stopped, no further checks'); assert.equal(stopped, 1);
  assert.deepEqual(checks, [SUB, SUB]);
});

test('lockoutWatch: SCIM off is a no-op; a failing check blocks nobody (same fail mode as the page)', async () => {
  let t = NOW, stopped = 0;
  const off = lockoutWatch({ env: {}, sub: SUB, now: () => t, onBlocked: () => { stopped++; }, check: async () => true });
  t += 10 * LOCKOUT_TTL_MS; assert.equal(off.poke(), null);
  const env = { SCIM_ENABLED: '1', SCIM_TENANT: TID, IDENTITY_SOURCE: 'entra', ENTRA_TENANTS: TID };
  const w = lockoutWatch({ env, sub: SUB, now: () => t, onBlocked: () => { stopped++; }, check: async () => { throw new Error('down'); } });
  t += LOCKOUT_TTL_MS; await w.poke();
  assert.equal(stopped, 0);
});

test('lockoutWatch through the real lockout check: a person deactivated after connecting is stopped', async () => {
  const { lib, env } = await fresh();
  const u = await create(env);
  let t = Date.now(), stopped = 0;
  const w = lockoutWatch({ env, sub: SUB, now: () => t, onBlocked: () => { stopped++; } });
  t += LOCKOUT_TTL_MS; await w.poke();
  assert.equal(stopped, 0, 'active');
  await deactivate(env, u.id);
  t += LOCKOUT_TTL_MS; await w.poke();
  assert.equal(stopped, 1, 'deactivated');
  assert.ok(lib.rows('SELECT 1 FROM scim_users').length === 1);
});

test('wiring: the Interview object pokes the watch on every client message and ends the session with the BLOCKED message (source check; workerd is not in the unit tests)', () => {
  const src = fs.readFileSync(new URL('../src/worker.js', import.meta.url), 'utf8');
  assert.match(src, /lockoutWatch\(\{[^}]*sub: identity\.user/);
  const listener = src.slice(src.indexOf("server.addEventListener('message'"));
  assert.ok(listener.indexOf('watch.poke()') > 0 && listener.indexOf('watch.poke()') < listener.indexOf('session.onText'), 'poked before the message is handled');
  assert.match(src, /session\.fail\(BLOCKED_MESSAGE, 'voice-contract', 'subject_blocked'\)/);
  assert.ok(END_REASONS.includes('subject_blocked'));
});

// ---- review fixes (2026-12-10) ----

const { invitationSuppressor } = scimModule;
// Records every statement the Library runs through rows(), so a test can count them and EXPLAIN them.
const meter = lib => { const log = [], orig = lib.rows; lib.rows = (q, ...p) => { log.push([q, p]); return orig.call(lib, q, ...p); }; return { log, stop: () => { delete lib.rows; } }; };
const scansOf = (lib, log) => {
  const raw = sqlOf(lib), out = [];
  for (const [q, p] of log) {
    if (!/^\s*SELECT/i.test(q) || /sqlite_master/.test(q)) continue;
    for (const d of raw.exec('EXPLAIN QUERY PLAN ' + q, ...p).toArray().map(r => r.detail)) if (/^SCAN /.test(d)) out.push(d + '  <=  ' + q.replace(/\s+/g, ' ').slice(0, 160));
  }
  return out;
};

test('review 1: the suppressor reads a fixed number of statements per run whatever the number of candidates, and none scans profiles or scim_users', async () => {
  const { lib, env } = await fresh();
  const u = await create(env);
  signInAddress(lib, 'ada.work@example.test');
  for (let i = 0; i < 40; i++) sqlOf(lib).exec("INSERT INTO profiles (subject, tenant, email, created_at, updated_at) VALUES (?, ?, ?, 'x', 'x')", `${TID}:0000${String(i).padStart(4, '0')}-0000-4000-8000-000000000000`, TID, `p${i}@example.test`);
  await deactivate(env, u.id);
  const run = n => {
    const m = meter(lib);
    const skip = invitationSuppressor(lib, env, TID), hits = [];
    for (let i = 0; i < n; i++) hits.push(skip(`person${i}@example.test`));
    hits.push(skip('ada.work@example.test'), skip(' ADA@example.test '), skip('p3@example.test'));
    m.stop();
    return { statements: m.log.length, log: m.log, hits };
  };
  run(1); // the first run creates the profile indexes once per Library (a sqlite_master read)
  const small = run(3), large = run(200);
  assert.equal(large.statements, small.statements, `statements grow with candidates: ${small.statements} -> ${large.statements}`);
  assert.deepEqual(large.hits.slice(-3), [true, true, false], 'profile address and userName suppressed; an active person\'s address is not');
  assert.ok(large.hits.slice(0, -3).every(h => h === false));
  assert.deepEqual(scansOf(lib, large.log), []);
});

test('review 1: past the in-memory bound the suppressor answers each candidate with an indexed lookup, with the same answers', async () => {
  const { lib, env } = await fresh();
  const u = await create(env);
  signInAddress(lib, 'ada.work@example.test');
  const v = await create(env, { userName: 'bob@example.test', displayName: 'Bob', externalId: OID2 });
  await deactivate(env, u.id); await deactivate(env, v.id);
  const m = meter(lib);
  const skip = invitationSuppressor(lib, env, TID, { max: 1 });
  assert.deepEqual(['ada.work@example.test', 'ada@example.test', 'bob@example.test', 'carol@example.test'].map(skip), [true, true, true, false]);
  m.stop();
  assert.deepEqual(scansOf(lib, m.log), []);
});

test('review 7: a key also held by an active record (a rehire, a recycled UPN) is not suppressed; the leaver\'s other keys still are', async () => {
  for (const max of [undefined, 0]) {
    const { lib, env } = await fresh();
    // A leaver deactivated in Entra: userName ada@example.test, signed in as jane@example.test.
    const u = await create(env);
    signInAddress(lib, 'jane@example.test');
    await deactivate(env, u.id);
    // A new hire is given the recycled address as their UPN.
    await create(env, { userName: 'jane@example.test', displayName: 'Jane', externalId: OID2 });
    const skip = invitationSuppressor(lib, env, TID, max === undefined ? {} : { max });
    assert.equal(skip('jane@example.test'), false, 'held by an active record: the new hire is invited (max ' + max + ')');
    assert.equal(skip('ada@example.test'), true, 'the leaver\'s own userName is still suppressed (max ' + max + ')');
  }
});

test('review 2: an active person who erases stays findable by Entra (GET by userName) and a later PATCH active=false locks them out; the page and the privacy delete alike', async () => {
  const erasures = {
    'me/erase': async lib => eraseMine(lib, subjectUser(), 'f'.repeat(32)),
    'privacy delete': async (lib, env) => (await libraryRoutes(new Request('https://atlas.internal/api/library/privacy/delete', { method: 'POST', body: '{}', headers: { 'x-atlas-user': SUB, 'x-atlas-role': 'user', 'x-atlas-email': 'ada.work@example.test', 'x-atlas-tenant': TID, 'x-atlas-tenant-enforced': '1' } }), lib, { env })).status,
  };
  for (const [name, erase] of Object.entries(erasures)) {
    const { lib, env } = await fresh();
    const u = await create(env);
    await erase(lib, env);
    // Entra's matching: GET /Users?filter=userName eq "<UPN>". Zero results would make it POST a create, which is a 409 on the existing objectId.
    const found = await (await call(env, scim('/Users?filter=' + encodeURIComponent('userName eq "ada@example.test"')))).json();
    assert.equal(found.totalResults, 1, name + ': Entra still finds the record');
    assert.equal(found.Resources[0].id, u.id);
    assert.equal(found.Resources[0].displayName, '', name + ': the display name is erased');
    assert.equal((await deactivate(env, found.Resources[0].id)).status, 200);
    resetLockoutCache();
    assert.equal(await scimModule.deprovisionedSubject(env, SUB), true, name + ': locked out');
  }
});

test('review 2: once deprovisioned, an erasure blanks the userName (the objectId tombstone keeps the lockout), and an empty userName filter matches nothing', async () => {
  const { lib, env } = await fresh();
  const u = await create(env);
  await deactivate(env, u.id);
  assert.equal(eraseMine(lib, subjectUser(), 'f'.repeat(32)).counts.scimRecord, 1);
  const row = lib.rows('SELECT * FROM scim_users WHERE id = ?', u.id)[0];
  assert.deepEqual([row.user_name, row.display_name, Number(row.active)], ['', '', 0]);
  const empty = await (await call(env, scim('/Users?filter=' + encodeURIComponent('userName eq ""')))).json();
  assert.equal(empty.totalResults, 0, 'an erased userName is not a match for ""');
  const gone = await (await call(env, scim('/Users?filter=' + encodeURIComponent('userName eq "ada@example.test"')))).json();
  assert.equal(gone.totalResults, 0, 'no match is invented');
  resetLockoutCache();
  assert.equal(await scimModule.deprovisionedSubject(env, SUB), true);
});

const reviewerHeaders = { 'x-atlas-user': 'rev@example.test', 'x-atlas-role': 'reviewer', 'x-atlas-email': 'rev@example.test', 'x-atlas-tenant': TID, 'x-atlas-tenant-enforced': '1', 'content-type': 'application/json' };
const systemHeaders = { 'x-atlas-user': 'pm-system', 'x-atlas-role': 'system', 'x-atlas-email': '', 'x-atlas-tenant': TID, 'x-atlas-tenant-enforced': '1', 'content-type': 'application/json' };

test('review 4: the staffing CSV import does not invite a deprovisioned person and counts it as scimSuppressed; others are invited', async () => {
  const { lib, env } = await fresh();
  const u = await create(env);
  signInAddress(lib, 'ada.work@example.test');
  await deactivate(env, u.id);
  const today = lib.now().slice(0, 10);
  const csv = ['project_id,consultant_email,manager_email,manager_name,project_title,end_date',
    `PRJ-1,ada@example.test,,,One,${today}`, `PRJ-2,ada.work@example.test,,,Two,${today}`, `PRJ-3,bob@example.test,,,Three,${today}`].join('\n');
  const res = await libraryRoutes(new Request('https://atlas.internal/api/library/staffing/import', { method: 'POST', body: JSON.stringify({ csv }), headers: reviewerHeaders }), lib, { env });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.staffed, 3, 'the staffing rows are still recorded');
  assert.equal(body.invited, 1);
  assert.equal(body.scimSuppressed, 2);
  assert.deepEqual(invitesTo(lib, 'ada@example.test'), []);
  assert.deepEqual(invitesTo(lib, 'ada.work@example.test'), []);
  assert.equal(lib.rows("SELECT COUNT(*) AS n FROM outreach WHERE lower(to_email) LIKE 'ada%'")[0].n, 0);
  assert.equal(invitesTo(lib, 'bob@example.test').length, 1);
});

test('review 4: the webhook trigger does not invite a deprovisioned person (200, scimSuppressed) but still records staffing; others get their invitation (201)', async () => {
  const { lib, env } = await fresh();
  const u = await create(env);
  await deactivate(env, u.id);
  const trigger = body => libraryRoutes(new Request('https://atlas.internal/api/library/trigger', { method: 'POST', body: JSON.stringify(body), headers: systemHeaders }), lib, { env });
  const r1 = await trigger({ email: 'ada@example.test', reason: 'milestone', projectId: 'PRJ-3' });
  assert.equal(r1.status, 200);
  assert.deepEqual(await r1.json(), { invited: false, scimSuppressed: 1 });
  const r2 = await trigger({ email: 'ada@example.test', reason: 'project_end', projectId: 'PRJ-4', managerEmail: 'sam@example.test', title: 'Four', endDate: lib.now().slice(0, 10) });
  assert.equal(r2.status, 200);
  assert.equal(lib.rows("SELECT COUNT(*) AS n FROM staffing WHERE project_id = 'PRJ-4'")[0].n, 1, 'staffing is still recorded');
  assert.deepEqual(invitesTo(lib, 'ada@example.test'), []);
  assert.equal(lib.rows("SELECT COUNT(*) AS n FROM outreach WHERE lower(to_email) = 'ada@example.test'")[0].n, 0);
  const r3 = await trigger({ email: 'bob@example.test', reason: 'milestone', projectId: 'PRJ-3' });
  assert.equal(r3.status, 201);
  assert.equal((await r3.json()).email, 'bob@example.test');
});

test('review 6: lockoutWatch cuts off a check that never answers: busy is reset, nobody is blocked, the alert is logged, and the next interval checks again', async () => {
  let t = NOW, calls = 0, stopped = 0;
  const lines = [];
  const env = { SCIM_ENABLED: '1', SCIM_TENANT: TID, IDENTITY_SOURCE: 'entra', ENTRA_TENANTS: TID };
  const w = lockoutWatch({ env, sub: SUB, now: () => t, timeoutMs: 20, onBlocked: () => { stopped++; }, slog: { log: (event, reason) => lines.push(reason) },
    check: () => { calls++; return calls === 1 ? new Promise(() => {}) : Promise.resolve(true); } });
  t += LOCKOUT_TTL_MS;
  const first = w.poke();
  let timer;
  const outcome = await Promise.race([first.then(() => 'settled'), new Promise(r => { timer = setTimeout(() => r('hung'), 1000); })]);
  clearTimeout(timer);
  assert.equal(outcome, 'settled', 'a hung check is bounded');
  assert.equal(stopped, 0, 'fail open: nobody is blocked by a check that did not answer');
  assert.deepEqual(lines, ['SCIM:CHECK_UNAVAILABLE']);
  t += LOCKOUT_TTL_MS; await w.poke();
  assert.equal(calls, 2, 'busy was reset: the next interval checks again');
  assert.equal(stopped, 1);
});

// Review fix: a page-path lockout check whose store call never answers must not hang the page or leave a stuck in-flight entry.
test('page lockout check: a hung store call times out, blocks nobody, logs, and the next request checks again', async () => {
  resetLockoutCache();
  const env = directEnv({ SCIM_ENABLED: '1', SCIM_TOKEN: TOKEN, SCIM_TENANT: TID });
  const logs = []; const slog = { log: (...a) => logs.push(a) };
  let calls = 0;
  const hang = () => { calls++; return new Promise(() => {}); };
  const t0 = Date.now();
  const first = await scimModule.subjectDeprovisioned({ env, sub: SUB, check: hang, slog, timeoutMs: 50 });
  assert.equal(first, false, 'a check that cannot answer blocks nobody');
  assert.ok(Date.now() - t0 < 2000, 'the page is not held by a hung store call');
  assert.ok(logs.some(l => l[1] === 'SCIM:CHECK_UNAVAILABLE'));
  const answer = async () => { calls++; return { deprovisioned: true }; };
  assert.equal(await scimModule.subjectDeprovisioned({ env, sub: SUB, check: answer, slog, timeoutMs: 50 }), true, 'the next request runs a fresh check instead of waiting on the hung one');
  assert.equal(calls, 2);
  resetLockoutCache();
});
