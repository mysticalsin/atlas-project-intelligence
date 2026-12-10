// ATL-125b follow-up 5 (handoff/decisions/ATL-125b-scim.md): an admin runs the export or erasure of a LEAVER, a person the SCIM tenant store holds
// as deprovisioned or deleted. POST /api/admin/subject-rights/export and /erase. Synthetic only: no network, no secrets; every token is a test value.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TID, TID2, OID, ORIGIN, PAGE, directEnv, network, mkDeps, hexLibrary, libraryNamespace, sessionCookie, get, post, ID } from './wire-helpers.js';
import { KEY as APIKEY, OID2 } from './api-helpers.js';
import { sqlOf } from './hold.js';
import { FakeStorage } from './reconnect-harness.js';
import { handle } from '../src/app.js';
import { libraryRoutes } from '../src/library-routes.js';
import { limitRoute, limitOf, LIMITS } from '../src/ratelimit.js';
import { resetLockoutCache } from '../src/scim.js';
import { verifyChain } from '../src/audit-chain.js';

const TOKEN = 'scim-test-token-0123456789-abcdefghijklmnop-not-real';
const SUB = `${TID}:${OID}`;
const USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
const PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
const ADDRESS = 'ada.work@example.test';
const EXPORT = '/api/admin/subject-rights/export', ERASE = '/api/admin/subject-rights/erase';

function limiter() {
  const stores = new Map(), st = n => stores.get(n) || stores.set(n, new FakeStorage()).get(n);
  return { idFromName: n => n, get: name => ({ fetch: async r => limitRoute(r, st(name)) }) };
}
// `fail(path)` lets a test make one store path unavailable (the SCIM state read, the audit write).
function namespace(lib, env, fail = () => false) {
  const ns = libraryNamespace(lib, env), inner = ns.get;
  ns.get = name => ({ fetch: async request => (fail(new URL(request.url).pathname) ? new Response('{"error":"down"}', { status: 500 }) : inner(name).fetch(request)) });
  return ns;
}
async function world(over = {}, fail) {
  resetLockoutCache();
  const lib = await hexLibrary();
  const env = directEnv({ SCIM_ENABLED: '1', SCIM_TOKEN: TOKEN, SCIM_TENANT: TID, INTERVIEW: limiter(), ...over });
  env.LIBRARY = namespace(lib, env, fail);
  return { lib, env };
}
const call = (env, request, log) => handle(request, env, PAGE, { entra: mkDeps(network({ keys: [APIKEY] })), ...(log ? { log } : {}) });
const scim = (env, path, method, body) => call(env, new Request(ORIGIN + '/scim/v2' + path, { method, headers: { authorization: 'Bearer ' + TOKEN, ...(body ? { 'content-type': 'application/scim+json' } : {}) }, body: body ? JSON.stringify(body) : undefined }));
const provision = async (env, over = {}) => (await scim(env, '/Users', 'POST', { schemas: [USER], userName: 'ada@example.test', displayName: 'Ada Example', externalId: OID, active: true, ...over })).json();
const deactivate = (env, id) => scim(env, '/Users/' + id, 'PATCH', { schemas: [PATCH], Operations: [{ op: 'replace', path: 'active', value: false }] });

// A signed-in person: their cookie and the CSRF token their bootstrap gives.
async function person(env, { oid = OID2, roles = ['ATLAS.Admin'], tid = TID } = {}) {
  const cookie = await sessionCookie({ sub: `${tid}:${oid}`, tid, oid, email: oid === OID ? ADDRESS : 'admin@example.test', roles });
  const boot = await call(env, get('/api/bootstrap', { cookie }));
  assert.equal(boot.status, 200, 'signed in');
  return { cookie, csrf: (await boot.json()).csrf };
}
const admin = (env, who, path, body, { origin = ORIGIN, csrf = who.csrf, log, method = 'POST' } = {}) => call(env, new Request(ORIGIN + path, {
  method, headers: { cookie: who.cookie, 'content-type': 'application/json', ...(origin ? { origin } : {}), ...(csrf ? { 'x-atlas-csrf': csrf } : {}) },
  body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body ?? {})) : undefined }), log);

// The leaver's data: a profile row with their sign-in address and a draft story they own.
function seedLeaver(lib) {
  sqlOf(lib).exec("INSERT INTO profiles (subject, tenant, email, edits, signin, consents, created_at, updated_at) VALUES (?, ?, ?, '{}', '{}', '{}', 'x', 'x')", SUB, TID, ADDRESS);
  sqlOf(lib).exec('UPDATE refs SET owner = ? WHERE id = ?', SUB, ID.draft1);
}
const leaverWorld = async (over = {}, fail) => {
  const w = await world(over, fail);
  seedLeaver(w.lib);
  const u = await provision(w.env);
  return { ...w, id: u.id };
};
const auditRows = (lib, action) => lib.rows('SELECT actor, action, detail FROM audit WHERE action = ? ORDER BY seq', action);

test('ADMIN_DSAR_HOUR: default 10, RL_ override', () => {
  assert.equal(LIMITS.ADMIN_DSAR_HOUR, 10);
  assert.equal(limitOf({ RL_ADMIN_DSAR_HOUR: '2' }, 'ADMIN_DSAR_HOUR'), 2);
});

test('admin only: a user, a presales person or a reviewer is 403 and nothing is read; GET is 404', async () => {
  const { env, id } = await leaverWorld();
  await deactivate(env, id);
  for (const roles of [[], ['ATLAS.Presales'], ['ATLAS.Reviewer']]) {
    const who = await person(env, { roles });
    for (const path of [EXPORT, ERASE]) assert.equal((await admin(env, who, path, { objectId: OID, confirm: true })).status, 403, path + ' ' + roles);
  }
  assert.equal((await admin(env, await person(env), EXPORT, null, { method: 'GET' })).status, 404);
});

test('origin and CSRF: a foreign Origin, a missing or a wrong CSRF token is 403', async () => {
  const { env, id } = await leaverWorld();
  await deactivate(env, id);
  const who = await person(env);
  for (const path of [EXPORT, ERASE]) {
    assert.equal((await admin(env, who, path, { objectId: OID, confirm: true }, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await admin(env, who, path, { objectId: OID, confirm: true }, { csrf: null })).status, 403);
    assert.equal((await admin(env, who, path, { objectId: OID, confirm: true }, { csrf: 'f'.repeat(64) })).status, 403);
  }
});

test('an active person is 409 SUBJECT_ACTIVE (self-service); an unknown objectId is 404 SUBJECT_UNKNOWN; a bad objectId is 400', async () => {
  const { lib, env } = await leaverWorld();
  const who = await person(env);
  for (const path of [EXPORT, ERASE]) {
    const active = await admin(env, who, path, { objectId: OID, confirm: true });
    assert.equal(active.status, 409); assert.equal((await active.json()).code, 'SUBJECT_ACTIVE');
    const unknown = await admin(env, who, path, { objectId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', confirm: true });
    assert.equal(unknown.status, 404); assert.equal((await unknown.json()).code, 'SUBJECT_UNKNOWN');
    for (const objectId of ['not-a-guid', `${TID}:${OID}`, 42, undefined]) assert.equal((await admin(env, who, path, { objectId, confirm: true })).status, 400, String(objectId));
    assert.equal((await admin(env, who, path, 'not json')).status, 400);
  }
  assert.equal(lib.rows('SELECT COUNT(*) AS n FROM profiles WHERE subject = ?', SUB)[0].n, 1, 'nothing was erased');
});

test('cross-tenant: an admin of another tenant is refused; a SCIM record in another tenant is not a leaver of this one', async () => {
  const { lib, env, id } = await leaverWorld({ ENTRA_TENANTS: `${TID},${TID2}` });
  await deactivate(env, id);
  const other = await person(env, { tid: TID2 });
  for (const path of [EXPORT, ERASE]) {
    const r = await admin(env, other, path, { objectId: OID, confirm: true });
    assert.equal(r.status, 403); assert.equal((await r.json()).code, 'SCIM_TENANT');
  }
  // A deprovisioned record held under TID2 (not SCIM_TENANT) for another objectId: the SCIM tenant's admin finds no such leaver.
  sqlOf(lib).exec("INSERT INTO scim_users (id, tenant, oid, user_name, display_name, active, deleted, created_at, updated_at) VALUES (?, ?, ?, '', '', 0, 1, 'x', 'x')", 'ef01'.repeat(8), TID2, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd');
  const r = await admin(env, await person(env), EXPORT, { objectId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' });
  assert.equal(r.status, 404);
});

test('SCIM off is 404; the SCIM state cannot be read is 503 SCIM_UNAVAILABLE and nothing runs (fail closed)', async () => {
  { const { env, id } = await leaverWorld(); await deactivate(env, id);
    const who = await person(env);
    const r = await admin(env, who, EXPORT, { objectId: OID }, {}); assert.equal(r.status, 200, 'baseline: the leaver can be exported');
    env.SCIM_ENABLED = '0';
    assert.equal((await admin(env, who, EXPORT, { objectId: OID })).status, 404); }
  let down = false;
  const { lib, env, id } = await leaverWorld({}, path => down && path === '/api/library/scim/subject');
  await deactivate(env, id);
  const who = await person(env);
  down = true;
  for (const path of [EXPORT, ERASE]) {
    const r = await admin(env, who, path, { objectId: OID, confirm: true });
    assert.equal(r.status, 503); assert.equal((await r.json()).code, 'SCIM_UNAVAILABLE');
  }
  assert.equal(lib.rows('SELECT COUNT(*) AS n FROM profiles WHERE subject = ?', SUB)[0].n, 1, 'nothing was erased');
  assert.equal(auditRows(lib, 'data export').length, 0, 'nothing was exported');
});

test('export: a seeded leaver\'s admin export is exactly their own export (same sections, same rows), and nothing more', async () => {
  const { env, id } = await leaverWorld();
  const self = await person(env, { oid: OID, roles: [] });
  const mine = await call(env, new Request(ORIGIN + '/api/me/export', { headers: { cookie: self.cookie, origin: ORIGIN, 'x-atlas-csrf': self.csrf } }));
  assert.equal(mine.status, 200);
  const own = await mine.json();
  assert.equal(own.references.length, 1, 'the leaver\'s draft story is in their export');
  assert.equal(own.profile !== null, true);
  assert.equal((await deactivate(env, id)).status, 200);
  assert.equal((await call(env, get('/api/me/export', { cookie: self.cookie, headers: { origin: ORIGIN, 'x-atlas-csrf': self.csrf } }))).status, 403, 'the leaver is refused on self-service');
  const r = await admin(env, await person(env), EXPORT, { objectId: OID });
  assert.equal(r.status, 200);
  const theirs = await r.json();
  assert.deepEqual(Object.keys(theirs).sort(), Object.keys(own).sort(), 'same sections');
  const strip = ({ exportedAt, scim, ...rest }) => rest;
  assert.deepEqual(strip(theirs), strip(own), 'same content apart from the time and the SCIM record');
  assert.equal(theirs.subject, SUB);
  assert.deepEqual({ ...theirs.scim, active: true, updatedAt: own.scim.updatedAt }, own.scim, 'the SCIM record differs only by the deactivation');
  assert.equal(theirs.scim.active, false);
});

test('export: a deleted SCIM record (Entra DELETE) is a leaver too', async () => {
  const { env, id } = await leaverWorld();
  assert.equal((await scim(env, '/Users/' + id, 'DELETE')).status, 204);
  const r = await admin(env, await person(env), EXPORT, { objectId: OID.toUpperCase() });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).references.length, 1);
});

test('erase: removes the leaver\'s data, keeps the SCIM objectId tombstone, and the lockout survives', async () => {
  const { lib, env, id } = await leaverWorld();
  await deactivate(env, id);
  const r = await admin(env, await person(env), ERASE, { objectId: OID, confirm: true });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.libraryErased, true);
  assert.equal(j.counts.profile, 1); assert.equal(j.counts.referencesErased, 1);
  assert.equal(lib.rows('SELECT COUNT(*) AS n FROM profiles WHERE subject = ?', SUB)[0].n, 0, 'profile gone');
  assert.equal(lib.rows("SELECT COUNT(*) AS n FROM profiles WHERE lower(email) = ?", ADDRESS)[0].n, 0);
  assert.match(lib.rows('SELECT title FROM refs WHERE id = ?', ID.draft1)[0].title, /erased/i, 'story content tombstoned');
  const tomb = lib.rows('SELECT oid, user_name, display_name, active, deleted FROM scim_users WHERE oid = ?', OID)[0];
  assert.deepEqual({ ...tomb }, { oid: OID, user_name: '', display_name: '', active: 0, deleted: 0 }, 'objectId tombstone kept, names erased');
  resetLockoutCache();
  const blocked = await call(env, get('/api/bootstrap', { cookie: await sessionCookie({ sub: SUB, tid: TID, oid: OID, email: ADDRESS, roles: [] }) }));
  assert.equal(blocked.status, 403, 'the leaver is still locked out after the erasure');
  assert.equal((await blocked.json()).code, 'BLOCKED');
  const again = await admin(env, await person(env), EXPORT, { objectId: OID });
  assert.equal(again.status, 200, 'still a leaver: the tombstone keeps the record');
});

test('erase without confirm: true is 400 and nothing is erased (confirm: "true" and confirmed: true are not enough)', async () => {
  const { lib, env, id } = await leaverWorld();
  await deactivate(env, id);
  const who = await person(env);
  for (const body of [{ objectId: OID }, { objectId: OID, confirm: 'true' }, { objectId: OID, confirmed: true }]) {
    const r = await admin(env, who, ERASE, body);
    assert.equal(r.status, 400); assert.equal((await r.json()).code, 'CONFIRM_REQUIRED');
  }
  assert.equal(lib.rows('SELECT COUNT(*) AS n FROM profiles WHERE subject = ?', SUB)[0].n, 1);
});

test('audit: each call writes one hash-chained row (actor and target pseudonyms, counts) and a security line; no content, name, address or id', async () => {
  const { lib, env, id } = await leaverWorld();
  await deactivate(env, id);
  const who = await person(env), lines = [];
  assert.equal((await admin(env, who, EXPORT, { objectId: OID }, { log: l => lines.push(String(l)) })).status, 200);
  assert.equal((await admin(env, who, ERASE, { objectId: OID, confirm: true }, { log: l => lines.push(String(l)) })).status, 200);
  const ex = auditRows(lib, 'admin subject export'), er = auditRows(lib, 'admin subject erasure');
  assert.equal(ex.length, 1); assert.equal(er.length, 1);
  for (const row of [...ex, ...er]) {
    assert.match(row.actor, /^admin:[0-9a-f]{16}$/);
    assert.match(row.detail, /^subj=[0-9a-f]{16} n=\d+( held=\d+)?$/);
  }
  assert.ok(Number(/n=(\d+)/.exec(ex[0].detail)[1]) > 0, 'export rows counted');
  assert.match(er[0].detail, / held=0$/);
  const scimSubj = /subj=([0-9a-f]{16})/.exec(lib.rows("SELECT detail FROM audit WHERE action = 'scim create'")[0].detail)[1];
  assert.equal(/subj=([0-9a-f]{16})/.exec(ex[0].detail)[1], scimSubj, 'the target pseudonym is the SCIM audit pseudonym of the same person');
  assert.notEqual(ex[0].actor.slice(6), scimSubj, 'actor is the admin, not the leaver');
  const chain = verifyChain(sqlOf(lib), lib.auditKey, lib.dbId);
  assert.equal(chain.ok, true, 'the chain verifies with the new rows in it');
  for (const action of ['admin subject export', 'admin subject erasure']) assert.match(lib.rows('SELECT hash FROM audit WHERE action = ?', action)[0].hash, /^[0-9a-f]{64}$/, 'sealed: ' + action);
  const blob = JSON.stringify([...ex, ...er]) + lines.join('\n');
  for (const secret of [ADDRESS, 'ada@example.test', 'admin@example.test', 'Ada', 'Gamma', OID, OID2, TID]) assert.equal(blob.includes(secret), false, secret);
  const sec = lines.map(l => JSON.parse(l)).filter(l => l.event === 'admin_subject_rights');
  assert.deepEqual(sec.map(l => l.reason), ['ADMIN_DSAR_EXPORT', 'ADMIN_DSAR_ERASE']);
  for (const l of sec) { assert.equal(l.role, 'admin'); assert.equal('ip' in l, false); }
});

test('export: the audit row cannot be written -> 503 AUDIT_UNAVAILABLE and the export is not released', async () => {
  let down = false;
  const { lib, env, id } = await leaverWorld({}, path => down && path === '/api/library/scim/dsar-audit');
  await deactivate(env, id);
  const who = await person(env);
  down = true;
  const r = await admin(env, who, EXPORT, { objectId: OID });
  assert.equal(r.status, 503);
  const j = await r.json();
  assert.equal(j.code, 'AUDIT_UNAVAILABLE'); assert.equal('references' in j, false);
  assert.equal(auditRows(lib, 'admin subject export').length, 0);
});

test('rate limit: RL_ADMIN_DSAR_HOUR per admin; over it is 429 with Retry-After', async () => {
  const { env, id } = await leaverWorld({ RL_ADMIN_DSAR_HOUR: '2' });
  await deactivate(env, id);
  const who = await person(env), lines = [];
  assert.equal((await admin(env, who, EXPORT, { objectId: OID })).status, 200);
  assert.equal((await admin(env, who, EXPORT, { objectId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' })).status, 404, 'a probe of an unknown id counts');
  const r = await admin(env, who, ERASE, { objectId: OID, confirm: true }, { log: l => lines.push(String(l)) });
  assert.equal(r.status, 429);
  assert.ok(Number(r.headers.get('retry-after')) >= 1);
  assert.match(lines.join('\n'), /RATE:ADMIN_DSAR/);
  assert.equal((await admin(env, await person(env, { oid: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' }), EXPORT, { objectId: OID })).status, 200, 'another admin has their own allowance');
});
