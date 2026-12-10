// ATL-125b: the Microsoft Graph directory client. Fake Graph and fake token endpoint only: no network, no real secret.
import test from 'node:test';
import assert from 'node:assert/strict';
import { graphConfig, graphSelected, graphClient, graphTenantOf } from '../src/graph.js';
import { fakeFetch, makeDeps, jsonRes, assertNoLeak, T0 } from './connectors-fake.js';

const TID = 'aaaaaaaa-0000-0000-0000-000000000001', OID = 'bbbbbbbb-0000-0000-0000-000000000002';
const ENV = { DIRECTORY_SOURCE: 'graph', GRAPH_TENANT: TID, GRAPH_CLIENT_ID: 'client-id-1', GRAPH_CLIENT_SECRET: 'GRAPH-SECRET-VALUE', ENTRA_TENANTS: TID };
const TOKEN = 'TOKEN-VALUE-1';
const USER = { id: OID, displayName: 'Alex Martin', givenName: 'Alex', jobTitle: 'Consultant', mail: 'alex.martin@example.com', userPrincipalName: 'alex.martin@example.com' };
const MANAGER = { displayName: 'Bea Boss', mail: 'bea.boss@example.com', userPrincipalName: 'bea.boss@example.com' };
const tokenCalls = f => f.calls.filter(k => k.url.includes('login.')).length;

// A Graph that answers the token endpoint and the two reads; `over` replaces an answer by a function of the call.
function graph(over = {}) {
  return fakeFetch(c => {
    if (c.url.startsWith('https://login.microsoftonline.com/')) return over.token ? over.token(c) : { access_token: TOKEN, expires_in: 3600, token_type: 'Bearer' };
    if (c.url.includes('/manager')) return over.manager ? over.manager(c) : MANAGER;
    return over.user ? over.user(c) : USER;
  });
}

test('graphSelected: only DIRECTORY_SOURCE=graph selects it; unset or anything else leaves DNA alone', () => {
  assert.equal(graphSelected(ENV), true);
  for (const v of [undefined, '', 'dna', 'graph2', 'Graph']) assert.equal(graphSelected({ ...ENV, DIRECTORY_SOURCE: v }), false, String(v));
  assert.equal(graphSelected({}), false);
});

test('graphConfig: names only, never a value; the tenant must be a GUID in ENTRA_TENANTS', () => {
  assert.deepEqual(graphConfig(ENV), { status: 'on', needs: [] });
  assert.deepEqual(graphConfig({}), { status: 'off', needs: [] });
  const bare = graphConfig({ DIRECTORY_SOURCE: 'graph' });
  assert.equal(bare.status, 'BLOCKED_EXTERNAL');
  assert.deepEqual(bare.needs, ['GRAPH_TENANT', 'GRAPH_CLIENT_ID', 'GRAPH_CLIENT_SECRET']);
  assert.deepEqual(graphConfig({ ...ENV, GRAPH_TENANT: 'not-a-guid' }).needs, ['GRAPH_TENANT']);
  assert.deepEqual(graphConfig({ ...ENV, ENTRA_TENANTS: 'dddddddd-0000-0000-0000-000000000004' }).needs, ['GRAPH_TENANT']);
  assert.deepEqual(graphConfig({ ...ENV, GRAPH_CLIENT_SECRET: '' }).needs, ['GRAPH_CLIENT_SECRET']);
  assert.equal(JSON.stringify(graphConfig(ENV)).includes('GRAPH-SECRET-VALUE'), false);
  assert.equal(graphTenantOf(ENV), TID);
});

test('lookup: one token request, then exactly the two permitted reads with $select, bearer token, no redirect following', async () => {
  const f = graph(), deps = makeDeps(f), c = graphClient(ENV, deps);
  const row = await c.lookup(OID);
  assert.deepEqual(row, { name: 'Alex Martin', givenName: 'Alex', title: 'Consultant', mail: 'alex.martin@example.com', upn: 'alex.martin@example.com', managerName: 'Bea Boss', managerEmail: 'bea.boss@example.com' });
  assert.equal(f.calls.length, 3);
  const [tok, user, mgr] = f.calls;
  assert.equal(tok.url, `https://login.microsoftonline.com/${TID}/oauth2/v2.0/token`);
  const body = new URLSearchParams(tok.body);
  assert.equal(body.get('grant_type'), 'client_credentials'); assert.equal(body.get('scope'), 'https://graph.microsoft.com/.default');
  assert.equal(body.get('client_id'), 'client-id-1'); assert.equal(body.get('client_secret'), 'GRAPH-SECRET-VALUE');
  assert.equal(user.url, `https://graph.microsoft.com/v1.0/users/${OID}?$select=id,displayName,givenName,jobTitle,mail,userPrincipalName`);
  assert.equal(mgr.url, `https://graph.microsoft.com/v1.0/users/${OID}/manager?$select=displayName,mail,userPrincipalName`);
  for (const k of [user, mgr]) { assert.equal(k.headers.authorization, 'Bearer ' + TOKEN); assert.equal(k.redirect, 'manual'); assert.equal(k.method, 'GET'); }
});

test('only the selected fields are kept: extra Graph properties never reach the row', async () => {
  const f = graph({ user: () => ({ ...USER, mobilePhone: '+33 600000000', department: 'Secret', onPremisesSamAccountName: 'x' }), manager: () => ({ ...MANAGER, mobilePhone: '+33 7' }) });
  const row = await graphClient(ENV, makeDeps(f)).lookup(OID);
  assert.deepEqual(Object.keys(row).sort(), ['givenName', 'mail', 'managerEmail', 'managerName', 'name', 'title', 'upn']);
  assert.equal(JSON.stringify(row).includes('600000000'), false);
});

test('a person with no manager (404) is a row without a manager, not an error; the manager mail falls back to the UPN', async () => {
  let row = await graphClient(ENV, makeDeps(graph({ manager: () => jsonRes({ error: { code: 'Request_ResourceNotFound' } }, 404) }))).lookup(OID);
  assert.equal(row.managerEmail, ''); assert.equal(row.name, 'Alex Martin');
  row = await graphClient(ENV, makeDeps(graph({ manager: () => ({ displayName: 'Bea', mail: null, userPrincipalName: 'bea@example.com' }) }))).lookup(OID);
  assert.equal(row.managerEmail, 'bea@example.com');
  row = await graphClient(ENV, makeDeps(graph({ manager: () => ({ displayName: 'Bea', mail: null, userPrincipalName: 'not an address' }) }))).lookup(OID);
  assert.equal(row.managerEmail, '');
});

test('GUID validation: a non-GUID oid is not_found and makes no call at all', async () => {
  for (const bad of ['', 'me', '../users', OID + '/memberOf', 'bbbbbbbb-0000-0000-0000-00000000000', null, undefined, `${OID}?$select=x`]) {
    const f = graph(), c = graphClient(ENV, makeDeps(f));
    await assert.rejects(c.lookup(bad), e => e.code === 'not_found', String(bad));
    assert.equal(f.calls.length, 0, String(bad));
  }
});

test('token cache: reused until expiry minus the margin, then renewed; a rejected token is dropped', async () => {
  const f = graph(), deps = makeDeps(f), c = graphClient(ENV, deps);
  await c.lookup(OID); await c.lookup(OID);
  assert.equal(tokenCalls(f), 1, 'one token for two lookups');
  deps.t = T0 + 3600e3 - 61e3; await c.lookup(OID);
  assert.equal(tokenCalls(f), 1, 'still valid 61 s before expiry');
  deps.t = T0 + 3600e3 - 59e3; await c.lookup(OID);
  assert.equal(tokenCalls(f), 2, 'renewed inside the 60 s margin');
  const g = graph({ user: () => jsonRes({}, 401) }), d2 = makeDeps(g), c2 = graphClient(ENV, d2);
  await assert.rejects(c2.lookup(OID), e => e.code === 'auth');
  await assert.rejects(c2.lookup(OID), e => e.code === 'auth');
  assert.equal(tokenCalls(g), 2, 'the rejected token was dropped');
});

test('tokens are cached per tenant: another configured tenant never reuses a token', async () => {
  const f = graph(), deps = makeDeps(f), other = 'dddddddd-0000-0000-0000-000000000004';
  await graphClient(ENV, deps).lookup(OID);
  await graphClient({ ...ENV, GRAPH_TENANT: other, ENTRA_TENANTS: other }, deps).lookup(OID);
  assert.equal(tokenCalls(f), 2);
});

test('error mapping: only auth, not_found, rate_limited, upstream; never a body, url or secret', async () => {
  const cases = [
    ['token 400 (bad secret)', { token: () => jsonRes({ error: 'invalid_client', error_description: 'GRAPH-SECRET-VALUE' }, 400) }, 'auth'],
    ['token 401', { token: () => jsonRes({}, 401) }, 'auth'],
    ['token without access_token', { token: () => ({ token_type: 'Bearer' }) }, 'auth'],
    ['user 401', { user: () => jsonRes({}, 401) }, 'auth'],
    ['user 403 (consent missing)', { user: () => jsonRes({ error: { message: 'Insufficient privileges' } }, 403) }, 'auth'],
    ['user 404', { user: () => jsonRes({}, 404) }, 'not_found'],
    ['manager 403', { manager: () => jsonRes({}, 403) }, 'auth'],
    ['user 429 twice', { user: () => jsonRes({}, 429, { 'retry-after': '1' }) }, 'rate_limited'],
    ['user 503 twice', { user: () => jsonRes({}, 503, { 'retry-after': '1' }) }, 'upstream'],
    ['user 500', { user: () => jsonRes({ secret: 'Confidential body' }, 500) }, 'upstream'],
    ['user 302 redirect', { user: () => new Response(null, { status: 302, headers: { location: 'https://evil.example/' } }) }, 'upstream'],
    ['user not JSON', { user: () => new Response('<html>Confidential body</html>', { status: 200 }) }, 'upstream'],
    ['user is a list', { user: () => [1] }, 'upstream'],
    ['network failure', { user: () => { throw new Error('connect ECONNREFUSED graph.microsoft.com TOKEN-VALUE-1'); } }, 'upstream'],
  ];
  for (const [label, over, code] of cases) {
    const deps = makeDeps(graph(over));
    let err; try { await graphClient(ENV, deps).lookup(OID); } catch (e) { err = e; }
    assert.ok(err, label); assert.equal(err.code, code, label);
    assertNoLeak(assert, [err, ...deps.logs], ['GRAPH-SECRET-VALUE', TOKEN, 'Confidential', 'evil.example', 'microsoft.com/v1.0', 'Insufficient']);
  }
});

test('429 and 503 honour Retry-After exactly once, then give up', async () => {
  let n = 0;
  const f = graph({ user: () => (++n === 1 ? jsonRes({}, 429, { 'retry-after': '3' }) : USER) }), deps = makeDeps(f);
  const row = await graphClient(ENV, deps).lookup(OID);
  assert.equal(row.name, 'Alex Martin'); assert.deepEqual(deps.sleeps, [3000]);
  let m = 0;
  const g = graph({ user: () => { m++; return jsonRes({}, 503, { 'retry-after': '1' }); } }), d2 = makeDeps(g);
  await assert.rejects(graphClient(ENV, d2).lookup(OID), e => e.code === 'upstream');
  assert.equal(m, 2, 'one try and one retry, not three');
});

test('not configured: a client cannot be built, and the error names the settings only', () => {
  let err; try { graphClient({ DIRECTORY_SOURCE: 'graph', GRAPH_TENANT: TID, ENTRA_TENANTS: TID }, makeDeps(graph())); } catch (e) { err = e; }
  assert.equal(err.code, 'not_configured'); assert.deepEqual(err.needs, ['GRAPH_CLIENT_ID', 'GRAPH_CLIENT_SECRET']);
});
