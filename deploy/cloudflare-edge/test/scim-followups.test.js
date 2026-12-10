// ATL-125b follow-ups (handoff/decisions/ATL-125b-scim.md): (1) the daily jobs do not re-invite a deprovisioned person, (2) the SCIM record is in
// the subject-rights export and erasure reduces it to the lockout tombstone, (3) repeated bad SCIM bearers from one client get 429 before the
// token is compared, (4) a running interview of a person deprovisioned meanwhile is stopped on a later message.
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
import { limitRoute, consume, limitOf, LIMITS, HOUR } from '../src/ratelimit.js';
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
  assert.deepEqual(Object.keys(out.scim).sort(), ['active', 'createdAt', 'deleted', 'displayName', 'id', 'objectId', 'updatedAt', 'userName']);
  assert.equal(out.scim.id, u.id); assert.equal(out.scim.objectId, OID); assert.equal(out.scim.userName, 'ada@example.test');
  assert.equal(out.scim.displayName, 'Ada Example'); assert.equal(out.scim.active, true); assert.equal(out.scim.deleted, false);
  assert.ok(!JSON.stringify(out).includes('bob@example.test') && !JSON.stringify(out).includes('other@example.test'));
  assert.equal(exportMine(lib, subjectUser({ email: `${TID}:dddddddd-dddd-4ddd-8ddd-dddddddddddd` }), 'e'.repeat(32)).scim, null, 'no record: null');
  // The library privacy export (operate.js) carries the same section.
  const res = await libraryRoutes(new Request('https://atlas.internal/api/library/privacy/export', { headers: { 'x-atlas-user': SUB, 'x-atlas-role': 'user', 'x-atlas-email': 'ada.work@example.test', 'x-atlas-tenant': TID, 'x-atlas-tenant-enforced': '1' } }), lib, { env });
  assert.equal((await res.json()).scim.objectId, OID);
});

test('erasure of an active person erases the names and keeps the objectId tombstone, so a later deactivation by Entra still locks them out', async () => {
  const { lib, env } = await fresh();
  const u = await create(env);
  const out = eraseMine(lib, subjectUser(), 'f'.repeat(32));
  assert.equal(out.counts.scimRecord, 1);
  const row = lib.rows('SELECT * FROM scim_users WHERE id = ?', u.id)[0];
  assert.deepEqual([row.oid, row.user_name, row.display_name, Number(row.active), Number(row.deleted)], [OID, '', '', 1, 0]);
  assert.ok(!JSON.stringify(lib.rows('SELECT * FROM scim_users')).includes('Ada'), 'no name left');
  assert.equal((await deactivate(env, u.id)).status, 200, 'the id Entra holds still answers');
  resetLockoutCache();
  const check = await libraryRoutes(new Request('https://atlas.internal/api/library/scim/check?oid=' + OID, { headers: { 'x-atlas-user': 'scim', 'x-atlas-role': 'system', 'x-atlas-tenant': TID, 'x-atlas-tenant-enforced': '1' } }), lib, { env });
  assert.deepEqual(await check.json(), { deprovisioned: true });
  assert.equal(eraseMine(lib, subjectUser(), 'f'.repeat(32)).counts.scimRecord, undefined, 'a second erasure has nothing left to erase');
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
  assert.deepEqual([row.oid, row.user_name, row.display_name], [OID, '', '']);
});

// ---- 3. failed bearer throttle ----

function limiter() {
  const stores = new Map(), calls = [];
  const st = n => stores.get(n) || stores.set(n, new FakeStorage()).get(n);
  return { stores, calls, idFromName: n => n, get: name => ({ fetch: async r => { calls.push({ name, body: JSON.parse(await r.clone().text()) }); return limitRoute(r, st(name)); } }) };
}

test('consume with peek: answers like consume but never counts', async () => {
  const st = new FakeStorage(), spec = [{ bucket: 'scim-bearer', max: 2, windowMs: HOUR }];
  for (let i = 0; i < 5; i++) assert.equal((await consume(st, spec, { peek: true })).ok, true);
  assert.equal(st.keys().length, 0, 'a peek writes nothing');
  await consume(st, spec); await consume(st, spec);
  const r = await consume(st, spec, { peek: true });
  assert.equal(r.ok, false); assert.ok(r.retryAfter >= 1);
});

test('SCIM_BEARER_FAIL_HOUR: default 20, RL_ override', () => {
  assert.equal(LIMITS.SCIM_BEARER_FAIL_HOUR, 20);
  assert.equal(limitOf({ RL_SCIM_BEARER_FAIL_HOUR: '3' }, 'SCIM_BEARER_FAIL_HOUR'), 3);
});

test('after RL_SCIM_BEARER_FAIL_HOUR bad bearers from one client, that client gets 429 before the token is compared; other clients are not affected', async () => {
  const itv = limiter();
  const { env } = await fresh({ INTERVIEW: itv, RL_SCIM_BEARER_FAIL_HOUR: '3' });
  const lines = [];
  for (let i = 0; i < 3; i++) assert.equal((await call(env, scim('/Users', { token: 'wrong-' + i, ip: '203.0.113.7' }))).status, 401, 'failure ' + (i + 1));
  const r = await call(env, scim('/Users', { token: 'wrong-again', ip: '203.0.113.7' }), { log: l => lines.push(String(l)) });
  assert.equal(r.status, 429);
  assert.match(r.headers.get('content-type'), /^application\/scim\+json/);
  assert.ok(Number(r.headers.get('retry-after')) >= 1);
  assert.match(lines.join('\n'), /RATE:SCIM_BEARER/);
  assert.equal((await call(env, scim('/Users', { ip: '203.0.113.7' }))).status, 429, 'the right token from that client is refused too: the token is not compared');
  assert.equal((await call(env, scim('/Users', { ip: '198.51.100.9' }))).status, 200, 'another client is not throttled');
  assert.equal((await call(env, scim('/Users', { token: 'wrong', ip: '198.51.100.9' }))).status, 401);
  // The limiter is keyed by a salted hash of the address, never the address.
  assert.ok(itv.calls.length > 0 && itv.calls.every(c => /^scim:[0-9a-f]{16}$/.test(c.name) && !c.name.includes('203.0.113.7')), itv.calls.map(c => c.name).join());
});

test('a valid token is never throttled by its own success: successes are not counted', async () => {
  const itv = limiter();
  const { env } = await fresh({ INTERVIEW: itv, RL_SCIM_BEARER_FAIL_HOUR: '1' });
  for (let i = 0; i < 25; i++) assert.equal((await call(env, scim('/Users', { ip: '203.0.113.7' }))).status, 200, 'success ' + (i + 1));
  assert.ok(itv.calls.every(c => c.body.peek === true), 'only peeks: nothing was counted');
  for (const st of itv.stores.values()) assert.equal(st.keys().length, 0);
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
