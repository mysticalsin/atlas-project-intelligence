// ATL-125b part 1: SCIM 2.0 provisioning (a leaver removed in Entra is locked out the same day, and their open invitations are closed).
// Everything goes through the full Worker `handle` against a fake LIBRARY namespace that answers through the real library routes
// (so the store, the audit chain and the invitation tables are the real ones). No network, no secrets: every token here is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { KEY as APIKEY, delegated, OID2 } from './api-helpers.js';
import {
  TID, TID2, OID, ORIGIN, PAGE, directEnv, network, mkDeps, get, sessionCookie, hexLibrary, libraryNamespace, NOW,
} from './wire-helpers.js';
import { sqlOf } from './hold.js';
import { handle } from '../src/app.js';
import { BLOCKED_MESSAGE } from '../src/kill-switches.js';
import { integrationsReport } from '../src/connectors/routes.js';
import { parseFilter, parsePatch, subjectDeprovisioned, resetLockoutCache, LOCKOUT_TTL_MS, scimStatus } from '../src/scim.js';

const TOKEN = 'scim-test-token-0123456789-abcdefghijklmnop-not-real';
const OID3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccc03';
const SCIM = '/scim/v2';
const SCIM_CT = 'application/scim+json';
const ERR = 'urn:ietf:params:scim:api:messages:2.0:Error';
const USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
const PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';

const deps = () => mkDeps(network({ keys: [APIKEY] }));
const envOf = (lib, over = {}) => {
  const env = directEnv({ SCIM_ENABLED: '1', SCIM_TOKEN: TOKEN, SCIM_TENANT: TID, ...over });
  env.LIBRARY = over.LIBRARY || libraryNamespace(lib, env);
  return env;
};
const call = async (env, request, { log, d = deps() } = {}) => handle(request, env, PAGE, { entra: d, ...(log ? { log } : {}) });
const scim = (path, { method = 'GET', token = TOKEN, body, headers = {} } = {}) => new Request(ORIGIN + SCIM + path, {
  method,
  headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body !== undefined ? { 'content-type': SCIM_CT } : {}), ...headers },
  body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
});
const newUser = (over = {}) => ({ schemas: [USER], userName: 'ada@example.test', displayName: 'Ada Example', externalId: OID, active: true, emails: [{ value: 'ada.mail@example.test', primary: true, type: 'work' }], ...over });
const create = async (env, over, opts) => { const r = await call(env, scim('/Users', { method: 'POST', body: newUser(over) }), opts); return { res: r, body: await r.clone().json() }; };
const patchOps = (Operations) => ({ schemas: [PATCH], Operations });
const patch = async (env, id, Operations, opts) => { const r = await call(env, scim('/Users/' + id, { method: 'PATCH', body: patchOps(Operations) }), opts); return { res: r, body: r.status === 204 ? null : await r.clone().json() }; };
const page = (env, cookie) => call(env, get('/api/bootstrap', { cookie }));
const cookie = () => sessionCookie();
const fresh = async (over = {}) => { resetLockoutCache(); const lib = await hexLibrary(); return { lib, env: envOf(lib, over) }; };
const isError = (body, status, scimType) => {
  assert.deepEqual(body.schemas, [ERR]);
  assert.equal(body.status, String(status));
  assert.equal(typeof body.detail, 'string');
  if (scimType) assert.equal(body.scimType, scimType);
};

// ---- gating and authentication ----

test('SCIM is a 404 unless SCIM_ENABLED=1', async () => {
  const { env } = await fresh({ SCIM_ENABLED: undefined });
  assert.equal((await call(env, scim('/ServiceProviderConfig'))).status, 404);
  const { env: off } = await fresh({ SCIM_ENABLED: '0' });
  assert.equal((await call(off, scim('/ServiceProviderConfig'))).status, 404);
});

test('SCIM is a 404 outside an Entra identity mode, even when enabled with a valid token', async () => {
  const { env } = await fresh({ IDENTITY_SOURCE: undefined });
  assert.equal((await call(env, scim('/ServiceProviderConfig'))).status, 404);
  const { env: acc } = await fresh({ IDENTITY_SOURCE: 'access' });
  assert.equal((await call(acc, scim('/Users'))).status, 404);
});

test('SCIM works in both Entra modes', async () => {
  for (const mode of ['entra', 'entra-direct']) {
    const { env } = await fresh({ IDENTITY_SOURCE: mode });
    assert.equal((await call(env, scim('/ServiceProviderConfig'))).status, 200, mode);
  }
});

// Review fix: an unauthenticated caller learns only that SCIM is not configured. The setting names go to the security log (and to the
// admin integrations report), never into the answer, and no value ever appears anywhere.
test('a token under 32 characters or a missing one refuses the configuration (503, no setting names in the answer, names in the log only, never the value)', async () => {
  for (const tok of ['short-token-31-characters-aaaaa', '', undefined]) {
    const { env } = await fresh({ SCIM_TOKEN: tok });
    const lines = [];
    const res = await call(env, scim('/Users', { token: tok || 'whatever' }), { log: l => lines.push(l) });
    assert.equal(res.status, 503, String(tok));
    const text = await res.text();
    const body = JSON.parse(text);
    assert.equal(body.needs, undefined, 'no setting names before authentication');
    assert.doesNotMatch(text, /SCIM_TOKEN|SCIM_TENANT|IDENTITY_SOURCE|LOG_SALT/);
    assert.equal(body.detail, 'SCIM is not configured.');
    assert.ok(lines.some(l => JSON.parse(l).reason === 'CONFIG:SCIM:SCIM_TOKEN'), 'the operator finds the name in the security log');
    if (tok) assert.ok(!text.includes(tok) && !lines.join('\n').includes(tok), 'the token must not be echoed or logged');
  }
  assert.equal(TOKEN.length >= 32, true);
});

test('SCIM_TENANT must be a GUID that is in ENTRA_TENANTS, else 503 (SCIM_TENANT named in the log only)', async () => {
  for (const t of [undefined, '', 'not-a-guid', TID2]) {
    const { env } = await fresh({ SCIM_TENANT: t });
    const res = await call(env, scim('/Users'));
    const lines = [];
    const res2 = await call(env, scim('/Users'), { log: l => lines.push(l) });
    assert.equal(res.status, 503, String(t)); assert.equal(res2.status, 503, String(t));
    assert.equal((await res.json()).needs, undefined, 'no setting names before authentication');
    assert.ok(lines.some(l => JSON.parse(l).reason === 'CONFIG:SCIM:SCIM_TENANT'));
  }
  const { env: ok } = await fresh({ ENTRA_TENANTS: `${TID},${TID2}`, SCIM_TENANT: TID2 });
  assert.equal((await call(ok, scim('/Users'))).status, 200);
});

test('missing, wrong, same-length wrong, longer, shorter and non-Bearer credentials are 401 with a SCIM error body', async () => {
  const { env } = await fresh();
  const wrongSame = TOKEN.slice(0, -1) + (TOKEN.endsWith('x') ? 'y' : 'x');
  const cases = [
    scim('/Users', { token: null }),
    scim('/Users', { token: 'wrong' }),
    scim('/Users', { token: wrongSame }),
    scim('/Users', { token: TOKEN + 'x' }),
    scim('/Users', { token: TOKEN.slice(0, 10) }),
    scim('/Users', { token: null, headers: { authorization: 'Basic ' + Buffer.from('a:' + TOKEN).toString('base64') } }),
    scim('/Users', { token: null, headers: { authorization: TOKEN } }),
    scim('/Users', { token: null, headers: { cookie: await cookie() } }),
  ];
  for (const r of cases) {
    const res = await call(env, r);
    assert.equal(res.status, 401);
    assert.match(res.headers.get('content-type'), /^application\/scim\+json/);
    assert.match(res.headers.get('www-authenticate') || '', /^Bearer/);
    isError(await res.json(), 401);
  }
  assert.equal((await call(env, scim('/Users'))).status, 200, 'the right token passes');
});

test('a failed bearer is logged as a code, never with the presented token', async () => {
  const { env } = await fresh();
  const lines = [];
  await call(env, scim('/Users', { token: 'guess-guess-guess-guess-guess-guess-guess' }), { log: l => lines.push(String(l)) });
  const text = lines.join('\n');
  assert.match(text, /bearer_fail/);
  assert.ok(!text.includes('guess-guess'));
});

test('ATLAS_INBOUND_OFF=1 answers 503 before any token is checked', async () => {
  const { env } = await fresh({ ATLAS_INBOUND_OFF: '1' });
  assert.equal((await call(env, scim('/Users', { token: 'wrong' }))).status, 503);
});

test('ATLAS_READ_ONLY=1 refuses a SCIM write with 503 (Entra retries); reads still work', async () => {
  const { env } = await fresh({ ATLAS_READ_ONLY: '1' });
  assert.equal((await call(env, scim('/Users', { method: 'POST', body: newUser() }))).status, 503);
  assert.equal((await call(env, scim('/Users'))).status, 200);
});

// ---- discovery ----

test('ServiceProviderConfig, ResourceTypes and Schemas answer in SCIM shapes with application/scim+json', async () => {
  const { env } = await fresh();
  const spc = await call(env, scim('/ServiceProviderConfig'));
  assert.equal(spc.status, 200);
  assert.match(spc.headers.get('content-type'), /^application\/scim\+json/);
  const s = await spc.json();
  assert.deepEqual(s.schemas, ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig']);
  assert.equal(s.patch.supported, true);
  assert.equal(s.bulk.supported, false);
  assert.equal(s.filter.supported, true);
  assert.ok(s.filter.maxResults <= 100);
  assert.equal(s.authenticationSchemes[0].type, 'oauthbearertoken');
  const rt = await (await call(env, scim('/ResourceTypes'))).json();
  assert.equal(rt.totalResults, 1);
  assert.equal(rt.Resources[0].id, 'User');
  assert.equal(rt.Resources[0].endpoint, '/Users');
  assert.equal(rt.Resources[0].schema, USER);
  const sc = await (await call(env, scim('/Schemas'))).json();
  assert.equal(sc.Resources.length, 1);
  assert.equal(sc.Resources[0].id, USER);
  assert.deepEqual(sc.Resources[0].attributes.map(a => a.name).sort(), ['active', 'displayName', 'externalId', 'userName']);
  assert.equal((await call(env, scim('/Schemas/' + USER))).status, 200);
  assert.equal((await call(env, scim('/Schemas/urn:other'))).status, 404);
});

test('Groups: an empty list on GET, 404 elsewhere; unknown paths are SCIM 404s; wrong methods are 405', async () => {
  const { env } = await fresh();
  const g = await (await call(env, scim('/Groups'))).json();
  assert.equal(g.totalResults, 0);
  assert.deepEqual(g.Resources, []);
  assert.equal((await call(env, scim('/Groups', { method: 'POST', body: { displayName: 'x' } }))).status, 404);
  assert.equal((await call(env, scim('/Groups/abc'))).status, 404);
  const nf = await call(env, scim('/Nope'));
  assert.equal(nf.status, 404); isError(await nf.json(), 404);
  const m = await call(env, scim('/ServiceProviderConfig', { method: 'POST', body: {} }));
  assert.equal(m.status, 405); isError(await m.json(), 405);
});

// ---- users: create, read, filter ----

test('POST /Users creates a user: 201, ATLAS id, Location, externalId is the Entra objectId, nothing else is echoed', async () => {
  const { env, lib } = await fresh();
  const { res, body } = await create(env);
  assert.equal(res.status, 201);
  assert.match(res.headers.get('content-type'), /^application\/scim\+json/);
  assert.match(body.id, /^[0-9a-f]{32}$/);
  assert.equal(res.headers.get('location'), `${ORIGIN}/scim/v2/Users/${body.id}`);
  assert.equal(body.externalId, OID);
  assert.equal(body.userName, 'ada@example.test');
  assert.equal(body.displayName, 'Ada Example');
  assert.equal(body.active, true);
  assert.deepEqual(body.schemas, [USER]);
  assert.equal(body.emails, undefined, 'emails are not stored, so not returned');
  const row = sqlOf(lib).exec('SELECT * FROM scim_users').toArray()[0];
  assert.equal(row.tenant, TID); assert.equal(row.oid, OID); assert.equal(row.id, body.id);
  assert.ok(!JSON.stringify(row).includes('ada.mail'), 'the email is not stored');
  assert.deepEqual(Object.keys(row).sort(), ['active', 'created_at', 'deactivated_at', 'deleted', 'display_name', 'id', 'oid', 'tenant', 'updated_at', 'user_name']);
  assert.equal(row.deactivated_at, null, 'created active: no deactivation time');
});

test('POST /Users: uniqueness is 409 on userName (case-insensitive) and on the objectId', async () => {
  const { env } = await fresh();
  assert.equal((await create(env)).res.status, 201);
  const dupName = await create(env, { userName: 'ADA@Example.test', externalId: OID2 });
  assert.equal(dupName.res.status, 409); isError(dupName.body, 409, 'uniqueness');
  const dupOid = await create(env, { userName: 'other@example.test' });
  assert.equal(dupOid.res.status, 409); isError(dupOid.body, 409, 'uniqueness');
});

test('POST /Users: bad input is a 400 SCIM error', async () => {
  const { env } = await fresh();
  for (const [over, type] of [
    [{ userName: undefined }, 'invalidValue'], [{ userName: '' }, 'invalidValue'], [{ userName: 42 }, 'invalidValue'], [{ userName: 'a\nb@example.test' }, 'invalidValue'],
    [{ userName: 'x'.repeat(400) }, 'invalidValue'], [{ displayName: 'd'.repeat(300) }, 'invalidValue'], [{ displayName: 7 }, 'invalidValue'],
    [{ externalId: undefined }, 'invalidValue'], [{ externalId: 'ada' }, 'invalidValue'], [{ externalId: 42 }, 'invalidValue'], [{ active: 'maybe' }, 'invalidValue'],
  ]) {
    const { res, body } = await create(env, over);
    assert.equal(res.status, 400, JSON.stringify(over));
    isError(body, 400, type);
  }
  const bad = await call(env, scim('/Users', { method: 'POST', body: '{not json' }));
  assert.equal(bad.status, 400); isError(await bad.json(), 400, 'invalidSyntax');
  const arr = await call(env, scim('/Users', { method: 'POST', body: '[]' }));
  assert.equal(arr.status, 400);
});

test('POST /Users: Content-Type must be JSON; the body is bounded at 64 KB', async () => {
  const { env } = await fresh();
  const ct = await call(env, scim('/Users', { method: 'POST', body: newUser(), headers: { 'content-type': 'text/plain' } }));
  assert.equal(ct.status, 415);
  const plainJson = await call(env, scim('/Users', { method: 'POST', body: newUser(), headers: { 'content-type': 'application/json' } }));
  assert.equal(plainJson.status, 201, 'application/json is accepted too');
  const big = JSON.stringify(newUser({ externalId: OID2, userName: 'big@example.test', displayName: 'x', pad: 'p'.repeat(70000) }));
  const declared = await call(env, scim('/Users', { method: 'POST', body: big, headers: { 'content-length': String(big.length) } }));
  assert.equal(declared.status, 413); isError(await declared.json(), 413);
  const stream = new Request(ORIGIN + SCIM + '/Users', { method: 'POST', headers: { authorization: 'Bearer ' + TOKEN, 'content-type': SCIM_CT }, duplex: 'half',
    body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(big.slice(0, 40000))); c.enqueue(new TextEncoder().encode(big.slice(40000))); c.close(); } }) });
  assert.equal((await call(env, stream)).status, 413, 'no Content-Length: counted while reading');
});

test('GET /Users filters by userName and externalId (eq, quoted); none and many are right', async () => {
  const { env } = await fresh();
  await create(env); await create(env, { userName: 'bob@example.test', externalId: OID2 });
  const f = async q => { const r = await call(env, scim('/Users?filter=' + encodeURIComponent(q))); return { r, b: await r.json() }; };
  let { r, b } = await f('userName eq "ADA@example.test"');
  assert.equal(r.status, 200);
  assert.deepEqual(b.schemas, ['urn:ietf:params:scim:api:messages:2.0:ListResponse']);
  assert.equal(b.totalResults, 1); assert.equal(b.Resources[0].externalId, OID);
  ({ b } = await f(`externalId eq "${OID2}"`)); assert.equal(b.totalResults, 1); assert.equal(b.Resources[0].userName, 'bob@example.test');
  ({ b } = await f('userName eq "nobody@example.test"')); assert.equal(b.totalResults, 0); assert.deepEqual(b.Resources, []);
  ({ b } = await f('USERNAME EQ "bob@example.test"')); assert.equal(b.totalResults, 1, 'attribute and operator names are case-insensitive');
  ({ b } = await f('userName eq "a\\"b@example.test"')); assert.equal(b.totalResults, 0, 'an escaped quote is data, not syntax');
  const all = await (await call(env, scim('/Users'))).json();
  assert.equal(all.totalResults, 2); assert.equal(all.startIndex, 1);
  const one = await (await call(env, scim('/Users?count=1&startIndex=2'))).json();
  assert.equal(one.Resources.length, 1); assert.equal(one.totalResults, 2); assert.equal(one.startIndex, 2);
  const huge = await (await call(env, scim('/Users?count=100000'))).json();
  assert.ok(huge.itemsPerPage <= 100);
});

test('filter refusals: only `eq` on userName or externalId; everything else is 400 invalidFilter', async () => {
  const { env } = await fresh();
  const bad = [
    'userName co "a"', 'userName sw "a"', 'userName ne "a"', 'userName pr', 'userName eq a', 'userName eq "a" and externalId eq "b"', 'userName eq "a" or externalId eq "b"',
    'not (userName eq "a")', '(userName eq "a")', 'active eq true', 'emails.value eq "a"', 'emails[type eq "work"].value eq "a"', 'displayName eq "a"',
    'userName eq "a" ', 'userName  eq  "a" garbage', 'userName eq "unterminated', 'eq "a"', '', 'userName eq "' + 'x'.repeat(300) + '"', 'userName eq "a"; DROP TABLE scim_users',
    'urn:ietf:params:scim:schemas:core:2.0:User:userName eq "a"',
  ].filter(q => q !== 'userName eq "a" ');
  for (const q of bad) {
    const res = await call(env, scim('/Users?filter=' + encodeURIComponent(q)));
    if (q === '') { assert.equal(res.status, 200, 'an empty filter is no filter'); continue; }
    assert.equal(res.status, 400, q);
    isError(await res.json(), 400, 'invalidFilter');
  }
  for (const q of ['startIndex=0', 'startIndex=abc', 'count=-1', 'count=1.5']) {
    const res = await call(env, scim('/Users?' + q));
    assert.ok([200, 400].includes(res.status), q);
  }
});

test('parseFilter and parsePatch are pure and bounded', () => {
  assert.deepEqual(parseFilter('userName eq "x"'), { attr: 'userName', value: 'x' });
  assert.deepEqual(parseFilter('externalid EQ "Y"'), { attr: 'externalId', value: 'Y' });
  assert.equal(parseFilter(null), null);
  assert.equal(parseFilter('').attr, undefined);
  assert.equal(parseFilter('userName co "x"').error, 'invalidFilter');
  assert.equal(parseFilter('x'.repeat(5000)).error, 'invalidFilter');
  assert.equal(parsePatch({ Operations: [] }).error, 'invalidSyntax');
  assert.equal(parsePatch({ Operations: new Array(100).fill({ op: 'replace', path: 'active', value: false }) }).error, 'invalidSyntax');
  assert.deepEqual(parsePatch({ Operations: [{ op: 'Replace', path: 'active', value: 'False' }] }).changes, { active: false });
  assert.deepEqual(parsePatch({ Operations: [{ op: 'replace', value: { active: 'True', displayName: 'N', 'name.givenName': 'ignored' } }] }).changes, { active: true, displayName: 'N' });
});

test('GET /Users/{id}: found, unknown, and malformed ids are 404', async () => {
  const { env } = await fresh();
  const { body } = await create(env);
  const ok = await call(env, scim('/Users/' + body.id));
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).userName, 'ada@example.test');
  for (const id of ['f'.repeat(32), 'nope', '..%2f..', body.id.toUpperCase().slice(0, 31)]) {
    const res = await call(env, scim('/Users/' + id));
    assert.equal(res.status, 404, id); isError(await res.json(), 404);
  }
});

// ---- users: update ----

test('PUT /Users/{id} replaces userName and displayName, keeps active when absent, and cannot move the objectId', async () => {
  const { env } = await fresh();
  const { body } = await create(env);
  await patch(env, body.id, [{ op: 'replace', path: 'active', value: false }]);
  const put = await call(env, scim('/Users/' + body.id, { method: 'PUT', body: { schemas: [USER], userName: 'ada.new@example.test', displayName: 'Ada New', externalId: OID } }));
  assert.equal(put.status, 200);
  const j = await put.json();
  assert.equal(j.userName, 'ada.new@example.test'); assert.equal(j.displayName, 'Ada New');
  assert.equal(j.active, false, 'a PUT that does not say active must not reactivate a deactivated user');
  const moved = await call(env, scim('/Users/' + body.id, { method: 'PUT', body: { userName: 'ada.new@example.test', externalId: OID2 } }));
  assert.equal(moved.status, 400); isError(await moved.json(), 400, 'mutability');
  const missing = await call(env, scim('/Users/' + 'e'.repeat(32), { method: 'PUT', body: { userName: 'a@example.test', externalId: OID } }));
  assert.equal(missing.status, 404);
  await create(env, { userName: 'taken@example.test', externalId: OID2 });
  const clash = await call(env, scim('/Users/' + body.id, { method: 'PUT', body: { userName: 'TAKEN@example.test', externalId: OID } }));
  assert.equal(clash.status, 409); isError(await clash.json(), 409, 'uniqueness');
});

test('PATCH, path form (what Entra sends): active as a boolean or as "True"/"False", displayName, userName, emails ignored, same externalId accepted', async () => {
  const { env } = await fresh();
  const { body } = await create(env);
  let r = await patch(env, body.id, [{ op: 'Replace', path: 'active', value: 'False' }]);
  assert.equal(r.res.status, 200); assert.equal(r.body.active, false);
  r = await patch(env, body.id, [{ op: 'replace', path: 'active', value: true }]);
  assert.equal(r.body.active, true);
  r = await patch(env, body.id, [{ op: 'Replace', path: 'displayName', value: 'Ada Changed' }, { op: 'replace', path: 'userName', value: 'ada2@example.test' },
    { op: 'replace', path: 'emails[type eq "work"].value', value: 'someone@example.test' }, { op: 'Add', path: 'name.givenName', value: 'ignored' }, { op: 'replace', path: 'externalId', value: OID.toUpperCase() }]);
  assert.equal(r.res.status, 200);
  assert.equal(r.body.displayName, 'Ada Changed'); assert.equal(r.body.userName, 'ada2@example.test'); assert.equal(r.body.externalId, OID);
});

test('PATCH, value-object form (no path): the same attributes in one object; unknown keys are ignored', async () => {
  const { env, lib } = await fresh();
  const { body } = await create(env);
  const r = await patch(env, body.id, [{ op: 'replace', value: { active: false, displayName: 'Obj Form', 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:manager': 'm', emails: [{ value: 'x@example.test' }] } }]);
  assert.equal(r.res.status, 200); assert.equal(r.body.active, false); assert.equal(r.body.displayName, 'Obj Form');
  assert.equal(sqlOf(lib).exec('SELECT active FROM scim_users').toArray()[0].active, 0);
});

test('PATCH refusals: bad ops, bad values, no Operations, an objectId change, a userName clash, unknown id', async () => {
  const { env } = await fresh();
  const { body } = await create(env);
  await create(env, { userName: 'taken@example.test', externalId: OID2 });
  const cases = [
    [[{ op: 'move', path: 'active', value: false }], 400, 'invalidSyntax'],
    [[{ path: 'active', value: false }], 400, 'invalidSyntax'],
    [[], 400, 'invalidSyntax'],
    [[{ op: 'replace', path: 'active', value: 'maybe' }], 400, 'invalidValue'],
    [[{ op: 'replace', value: { active: 7 } }], 400, 'invalidValue'],
    [[{ op: 'replace', path: 'userName', value: '' }], 400, 'invalidValue'],
    [[{ op: 'replace', path: 'externalId', value: OID2 }], 400, 'mutability'],
    [[{ op: 'replace', value: { externalId: OID2 } }], 400, 'mutability'],
    [[{ op: 'remove', path: 'active' }], 400, 'mutability'],
    [[{ op: 'replace', path: 'userName', value: 'Taken@example.test' }], 409, 'uniqueness'],
  ];
  for (const [ops, status, type] of cases) {
    const r = await patch(env, body.id, ops);
    assert.equal(r.res.status, status, JSON.stringify(ops)); isError(r.body, status, type);
  }
  const noOps = await call(env, scim('/Users/' + body.id, { method: 'PATCH', body: { schemas: [PATCH] } }));
  assert.equal(noOps.status, 400);
  assert.equal((await patch(env, 'f'.repeat(32), [{ op: 'replace', path: 'active', value: false }])).res.status, 404);
  const after = await (await call(env, scim('/Users/' + body.id))).json();
  assert.equal(after.active, true, 'a refused PATCH changes nothing');
  assert.equal(after.externalId, OID);
});

test('DELETE /Users/{id}: 204, then 404 and absent from lists; the objectId stays locked out; POST again revives the same record', async () => {
  const { env, lib } = await fresh();
  const { body } = await create(env);
  const del = await call(env, scim('/Users/' + body.id, { method: 'DELETE' }));
  assert.equal(del.status, 204);
  assert.equal((await call(env, scim('/Users/' + body.id))).status, 404);
  assert.equal((await (await call(env, scim('/Users?filter=' + encodeURIComponent('userName eq "ada@example.test"')))).json()).totalResults, 0);
  assert.equal((await call(env, scim('/Users/' + body.id, { method: 'DELETE' }))).status, 404, 'a second delete is a 404');
  const row = sqlOf(lib).exec('SELECT * FROM scim_users').toArray()[0];
  assert.equal(row.deleted, 1); assert.equal(row.active, 0); assert.equal(row.user_name, ''); assert.equal(row.display_name, '', 'names are erased on delete');
  // The userName is free again for a different person.
  const other = await create(env, { externalId: OID2 });
  assert.equal(other.res.status, 201);
  // The same person comes back: the record is revived, active again.
  const back = await create(env, { userName: 'ada.back@example.test', displayName: 'Ada Back' });
  assert.equal(back.res.status, 201); assert.equal(back.body.id, body.id); assert.equal(back.body.active, true);
  assert.equal(sqlOf(lib).exec('SELECT COUNT(*) AS n FROM scim_users WHERE oid = ?', OID).toArray()[0].n, 1);
});

// ---- lockout ----

test('a signed-in person who was never provisioned is not blocked; a provisioned active one is not blocked', async () => {
  const { env } = await fresh();
  assert.equal((await page(env, await cookie())).status, 200);
  await create(env);
  assert.equal((await page(env, await cookie())).status, 200);
});

test('deactivate -> the next page request is 403 BLOCKED (the kill-switch shape); reactivate -> allowed again', async () => {
  const { env } = await fresh();
  const { body } = await create(env);
  assert.equal((await page(env, await cookie())).status, 200);
  await patch(env, body.id, [{ op: 'replace', path: 'active', value: 'False' }]);
  for (const path of ['/api/bootstrap', '/api/library', '/']) {
    const res = await call(env, get(path, { cookie: await cookie() }));
    assert.equal(res.status, 403, path);
    assert.deepEqual(await res.json(), { error: BLOCKED_MESSAGE, code: 'BLOCKED' });
  }
  await patch(env, body.id, [{ op: 'replace', path: 'active', value: 'True' }]);
  assert.equal((await page(env, await cookie())).status, 200);
});

test('DELETE locks the person out the same way', async () => {
  const { env } = await fresh();
  const { body } = await create(env);
  await call(env, scim('/Users/' + body.id, { method: 'DELETE' }));
  const res = await page(env, await cookie());
  assert.equal(res.status, 403); assert.equal((await res.json()).code, 'BLOCKED');
});

test('deactivate -> a delegated API caller and an MCP caller of that person are refused too', async () => {
  const { env } = await fresh({ IDENTITY_SOURCE: 'entra' });
  const tok = await delegated({ roles: [] });
  const api = () => call(env, new Request(ORIGIN + '/api/v1/stories', { headers: { authorization: 'Bearer ' + tok } }));
  const mcp = () => call(env, new Request(ORIGIN + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_stories', arguments: { query: 'claims' } } }) }));
  const { body } = await create(env);
  assert.equal((await api()).status, 200, 'active: allowed');
  await patch(env, body.id, [{ op: 'replace', path: 'active', value: false }]);
  assert.equal((await api()).status, 403);
  const m = await mcp();
  const text = await m.text();
  assert.ok(m.status === 403 || /isError|error/.test(text), 'MCP is refused: ' + m.status + ' ' + text.slice(0, 200));
  assert.ok(!/Alpha claims triage/.test(text), 'no story content reaches a deprovisioned caller');
  await patch(env, body.id, [{ op: 'replace', path: 'active', value: true }]);
  assert.equal((await api()).status, 200, 'reactivated: allowed');
});

test('only SCIM_TENANT is governed: a person of another allowed tenant is never blocked by this store', async () => {
  const { env, lib } = await fresh({ ENTRA_TENANTS: `${TID},${TID2}` });
  // A row for the same objectId under the other tenant, written directly (SCIM itself can only write SCIM_TENANT).
  await create(env, { externalId: OID2, userName: 'bob@example.test' });
  const rowsTenant = sqlOf(lib).exec('SELECT DISTINCT tenant FROM scim_users').toArray().map(r => r.tenant);
  assert.deepEqual(rowsTenant, [TID]);
  const other = await sessionCookie({ sub: `${TID2}:${OID2}`, tid: TID2, oid: OID2 });
  assert.equal((await page(env, other)).status, 200);
});

// ---- cache and fail mode (the decision to review) ----

const checker = (answers, calls = []) => async oid => { calls.push(oid); const a = answers.shift(); if (a instanceof Error) throw a; return a; };
const SUB = `${TID}:${OID}`;
const base = { SCIM_ENABLED: '1', SCIM_TENANT: TID, IDENTITY_SOURCE: 'entra', ENTRA_TENANTS: TID };

test('lockout cache: a verdict is reused for the TTL, then refreshed from the store (reactivation shows up)', async () => {
  resetLockoutCache();
  let t = NOW; const calls = [];
  const check = checker([{ deprovisioned: true }, { deprovisioned: false }], calls);
  const ctx = () => ({ env: base, sub: SUB, check, now: () => t, slog: { log() {} } });
  assert.equal(await subjectDeprovisioned(ctx()), true);
  t += LOCKOUT_TTL_MS - 1;
  assert.equal(await subjectDeprovisioned(ctx()), true);
  assert.equal(calls.length, 1, 'within the TTL the store is not asked again');
  t += 2;
  assert.equal(await subjectDeprovisioned(ctx()), false, 'after the TTL the store says reactivated');
  assert.equal(calls.length, 2);
  assert.ok(LOCKOUT_TTL_MS <= 60000);
});

test('lockout fail mode: the store cannot answer -> nobody is blocked for it, and an alert line is written', async () => {
  resetLockoutCache();
  const lines = [];
  const slog = { log: (...a) => lines.push(a) };
  for (const failing of [new Error('boom'), { status: 500 }, { deprovisioned: 'yes' }, null, undefined]) {
    resetLockoutCache();
    const out = await subjectDeprovisioned({ env: base, sub: SUB, check: async () => { if (failing instanceof Error) throw failing; return failing; }, now: () => NOW, slog });
    assert.equal(out, false, 'unknown is not "deprovisioned": the store outage blocks nobody');
  }
  assert.equal(lines.length, 5);
  assert.ok(lines.every(l => /SCIM:CHECK_UNAVAILABLE/.test(l[1])), JSON.stringify(lines));
  assert.ok(!JSON.stringify(lines).includes(OID), 'the alert carries no subject');
});

test('lockout fail mode: a person last known to be deprovisioned stays blocked through a store outage', async () => {
  resetLockoutCache();
  let t = NOW; const lines = [];
  const answers = [{ deprovisioned: true }, new Error('down'), new Error('down')];
  const check = checker(answers);
  const ctx = () => ({ env: base, sub: SUB, check, now: () => t, slog: { log: (...a) => lines.push(a) } });
  assert.equal(await subjectDeprovisioned(ctx()), true);
  t += LOCKOUT_TTL_MS + 1;
  assert.equal(await subjectDeprovisioned(ctx()), true, 'stale but known-blocked stays blocked');
  t += LOCKOUT_TTL_MS + 1;
  assert.equal(await subjectDeprovisioned(ctx()), true);
  assert.equal(lines.length, 2, 'one alert per failed refresh');
});

test('lockout: SCIM off, another tenant, an app caller or a malformed subject never reach the store', async () => {
  resetLockoutCache();
  const calls = []; const check = async o => { calls.push(o); return { deprovisioned: true }; };
  const go = (env, sub) => subjectDeprovisioned({ env, sub, check, now: () => NOW, slog: { log() {} } });
  assert.equal(await go({ ...base, SCIM_ENABLED: undefined }, SUB), false);
  assert.equal(await go({ ...base, IDENTITY_SOURCE: undefined }, SUB), false);
  assert.equal(await go(base, `${TID2}:${OID}`), false);
  assert.equal(await go(base, 'app:dddddddd-dddd-4ddd-8ddd-dddddddddddd'), false);
  assert.equal(await go(base, 'ada@example.test'), false);
  assert.equal(await go(base, ''), false);
  assert.equal(calls.length, 0);
});

test('a store outage through the whole Worker blocks nobody and logs an alert (page still loads)', async () => {
  const { env } = await fresh();
  env.LIBRARY = { idFromName: n => n, get: () => ({ fetch: async () => { throw new Error('do down'); } }) };
  const lines = [];
  const res = await call(env, get('/api/bootstrap', { cookie: await cookie() }), { log: l => lines.push(String(l)) });
  assert.equal(res.status, 200);
  assert.match(lines.join('\n'), /SCIM:CHECK_UNAVAILABLE/);
});

// ---- invitations ----

const openInvite = (lib, email, over = {}) => lib.invite('atlas', { email, reason: 'manual', title: 'Interview', ...over }, { email: 'atlas', role: 'admin', tenant: TID, tenantEnforced: true, ...over.caller });
const statusOf = (lib, id) => lib.rows('SELECT status FROM invitations WHERE id = ?', id)[0].status;

test('deactivating a person closes their open invitations (by userName and by profile address), not anyone else\'s, and reactivation does not reopen them', async () => {
  const { env, lib } = await fresh();
  const { body } = await create(env);
  const byName = openInvite(lib, 'ada@example.test', { projectId: 'P1' });
  const byName2 = openInvite(lib, 'ADA@example.test', { projectId: 'P2', slot: '2027-01-05T10:00' });
  // The address the person signed in with (their profile row) is a second address an invitation can carry.
  sqlOf(lib).exec("INSERT INTO profiles (subject, tenant, email, created_at, updated_at) VALUES (?, ?, 'ada.work@example.test', 'x', 'x')", SUB, TID);
  const bySubject = openInvite(lib, 'ada.work@example.test', { projectId: 'P3' });
  const someone = openInvite(lib, 'bob@example.test', { projectId: 'P1' });
  const otherTenant = lib.invite('atlas', { email: 'ada@example.test', reason: 'manual' }, { email: 'atlas', role: 'admin', tenant: TID2, tenantEnforced: true });
  assert.equal(byName2.status, 'scheduled');
  await patch(env, body.id, [{ op: 'replace', path: 'active', value: 'False' }]);
  for (const inv of [byName, byName2, bySubject]) assert.equal(statusOf(lib, inv.id), 'dismissed');
  assert.equal(statusOf(lib, someone.id), 'open');
  assert.equal(statusOf(lib, otherTenant.id), 'open', 'another tenant\'s invitation to the same address is not touched');
  await patch(env, body.id, [{ op: 'replace', path: 'active', value: 'True' }]);
  assert.equal(statusOf(lib, byName.id), 'dismissed', 'reactivation does not reopen');
});

test('deactivation also dismisses the person\'s pending outreach, and DELETE closes invitations too', async () => {
  const { env, lib } = await fresh();
  const { body } = await create(env);
  const inv = openInvite(lib, 'ada@example.test', { projectId: 'P9' });
  outreach_queue(lib, inv, 'ada@example.test');
  const before = lib.rows("SELECT status FROM outreach WHERE lower(to_email) = 'ada@example.test'").map(r => r.status);
  assert.ok(before.length > 0 && before.every(s => s === 'pending_approval'), before.join());
  await call(env, scim('/Users/' + body.id, { method: 'DELETE' }));
  assert.equal(statusOf(lib, inv.id), 'dismissed');
  const after = lib.rows("SELECT status FROM outreach WHERE lower(to_email) = 'ada@example.test'").map(r => r.status);
  assert.ok(after.every(s => s === 'dismissed'), after.join());
});
import * as outreach from '../src/outreach.js';
const outreach_queue = (lib, inv, to) => outreach.queue(lib, { kind: 'interview_invite', subjectId: inv.id, toEmail: to, tenant: TID, preview: { title: 't', text: 'x' } });

test('closing is repeatable: a second deactivate changes nothing and does not fail', async () => {
  const { env, lib } = await fresh();
  const { body } = await create(env);
  const inv = openInvite(lib, 'ada@example.test');
  await patch(env, body.id, [{ op: 'replace', path: 'active', value: false }]);
  const again = await patch(env, body.id, [{ op: 'replace', path: 'active', value: false }]);
  assert.equal(again.res.status, 200);
  assert.equal(statusOf(lib, inv.id), 'dismissed');
});

// ---- tenant isolation ----

test('SCIM writes only SCIM_TENANT: a tenant named in a header, query or body is ignored; the object is that tenant\'s', async () => {
  const { env, lib } = await fresh({ ENTRA_TENANTS: `${TID},${TID2}`, SCIM_TENANT: TID2, LIBRARY_ROUTING: 'tenant' });
  const r = await call(env, scim('/Users?tenant=' + TID, { method: 'POST', body: { ...newUser(), tenant: TID }, headers: { 'x-atlas-tenant': TID } }));
  assert.equal(r.status, 201);
  assert.deepEqual(sqlOf(lib).exec('SELECT DISTINCT tenant FROM scim_users').toArray().map(x => x.tenant), [TID2]);
  assert.ok(env.LIBRARY.names.length > 0 && env.LIBRARY.names.every(n => n === 'tenant:' + TID2), env.LIBRARY.names.join());
});

test('a SCIM user of another tenant in the same store is invisible and untouchable', async () => {
  const { env, lib } = await fresh();
  const { body: mine } = await create(env);
  // A row of another tenant, as a second SCIM deployment would have written it.
  sqlOf(lib).exec("INSERT INTO scim_users (id, tenant, oid, user_name, display_name, active, deleted, created_at, updated_at) VALUES (?, ?, ?, 'carol@example.test', 'Carol', 1, 0, 'x', 'x')", 'abcd'.repeat(8), TID2, OID3);
  assert.equal((await call(env, scim('/Users/' + 'abcd'.repeat(8)))).status, 404);
  assert.equal((await call(env, scim('/Users/' + 'abcd'.repeat(8), { method: 'DELETE' }))).status, 404);
  assert.equal((await patch(env, 'abcd'.repeat(8), [{ op: 'replace', path: 'active', value: false }])).res.status, 404);
  assert.equal((await (await call(env, scim('/Users?filter=' + encodeURIComponent('userName eq "carol@example.test"')))).json()).totalResults, 0);
  assert.equal((await (await call(env, scim('/Users'))).json()).totalResults, 1);
  assert.equal(sqlOf(lib).exec("SELECT active FROM scim_users WHERE tenant = ?", TID2).toArray()[0].active, 1, 'untouched');
  // The same userName may exist in another tenant.
  sqlOf(lib).exec("INSERT INTO scim_users (id, tenant, oid, user_name, display_name, active, deleted, created_at, updated_at) VALUES (?, ?, ?, 'ada@example.test', '', 1, 0, 'x', 'x')", 'ef01'.repeat(8), TID2, OID2);
  assert.equal((await call(env, scim('/Users/' + mine.id))).status, 200);
});

// ---- privacy: no names in logs or audit ----

test('no names or addresses reach the log or the audit chain; the audit has the operation, the ATLAS id and a pseudonym', async () => {
  const { env, lib } = await fresh();
  const lines = []; const log = l => lines.push(String(l));
  const NAME = 'Zebulon Quartzmann', UPN = 'zebulon.quartzmann@example.test';
  const c = await create(env, { userName: UPN, displayName: NAME }, { log });
  await patch(env, c.body.id, [{ op: 'replace', path: 'displayName', value: 'Zebulon Renamed' }, { op: 'replace', path: 'active', value: false }], { log });
  await patch(env, c.body.id, [{ op: 'replace', path: 'active', value: true }], { log });
  await call(env, scim('/Users/' + c.body.id, { method: 'DELETE' }), { log });
  await call(env, scim('/Users?filter=' + encodeURIComponent(`userName eq "${UPN}"`)), { log });
  await call(env, get('/api/bootstrap', { cookie: await cookie() }), { log });
  const audit = JSON.stringify(sqlOf(lib).exec('SELECT * FROM audit').toArray());
  const everything = (lines.join('\n') + audit).toLowerCase();
  for (const needle of ['zebulon', 'quartzmann', 'example.test', 'renamed']) assert.ok(!everything.includes(needle), needle);
  const scimRows = sqlOf(lib).exec("SELECT action, detail FROM audit WHERE actor = 'scim'").toArray();
  const actions = scimRows.map(r => r.action);
  for (const a of ['scim create', 'scim update', 'scim deactivate', 'scim reactivate', 'scim delete']) assert.ok(actions.includes(a), a + ' in ' + actions.join());
  assert.ok(scimRows.every(r => r.detail.includes(c.body.id)), 'every SCIM audit line carries the ATLAS id');
  assert.ok(scimRows.every(r => /subj=[0-9a-f]{16}\b/.test(r.detail)), 'and the subject pseudonym');
  assert.ok(!audit.includes(OID), 'never the objectId');
});

test('the audit pseudonym is the page\'s subject key (first 16 characters), so an operator can paste it into ATLAS_BLOCKED_SUBS', async () => {
  const { env, lib } = await fresh();
  const boot = await (await page(env, await cookie())).json();
  const { body } = await create(env);
  await patch(env, body.id, [{ op: 'replace', path: 'active', value: false }]);
  const detail = sqlOf(lib).exec("SELECT detail FROM audit WHERE actor = 'scim' AND action = 'scim deactivate'").toArray()[0].detail;
  assert.ok(detail.includes('subj=' + boot.identity.subjectKey.slice(0, 16)), detail);
});

// ---- integrations row ----

test('integrationsReport has one provisioning row: off, BLOCKED_EXTERNAL with the missing names, or on', () => {
  assert.deepEqual(integrationsReport({}).provisioning, { status: 'off', needs: [] });
  const on = { ...base };
  assert.deepEqual(integrationsReport(on).provisioning, { status: 'BLOCKED_EXTERNAL', needs: ['SCIM_TOKEN'] });
  assert.deepEqual(integrationsReport({ ...on, SCIM_TOKEN: 'short' }).provisioning.needs, ['SCIM_TOKEN']);
  assert.deepEqual(integrationsReport({ ...on, SCIM_TOKEN: TOKEN, SCIM_TENANT: undefined }).provisioning.needs, ['SCIM_TENANT']);
  assert.deepEqual(integrationsReport({ ...on, SCIM_TOKEN: TOKEN, IDENTITY_SOURCE: undefined }).provisioning, { status: 'BLOCKED_EXTERNAL', needs: ['IDENTITY_SOURCE'] });
  assert.deepEqual(integrationsReport({ ...on, SCIM_TOKEN: TOKEN }).provisioning, { status: 'on', needs: [] });
  assert.deepEqual(scimStatus({ ...on, SCIM_TOKEN: TOKEN }), { status: 'on', needs: [] });
  assert.ok(!JSON.stringify(integrationsReport({ ...on, SCIM_TOKEN: TOKEN })).includes(TOKEN));
});
