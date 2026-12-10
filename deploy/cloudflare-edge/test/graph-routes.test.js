// ATL-125b: the Graph row in the integrations report and POST /api/admin/integrations/graph/test. Global fetch is a recording fake: no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { limitRoute } from '../src/ratelimit.js';
import { integrationsReport } from '../src/connectors/routes.js';
import { FakeStorage } from './reconnect-harness.js';
import { ORIGIN, TEAM, session, ns } from './security-harness.js';
import { jsonRes, assertNoLeak } from './connectors-fake.js';

const TID = 'aaaaaaaa-0000-0000-0000-000000000001', OID = 'bbbbbbbb-0000-0000-0000-000000000002';
const GRAPH = { DIRECTORY_SOURCE: 'graph', GRAPH_TENANT: TID, GRAPH_CLIENT_ID: 'client-id-1', GRAPH_CLIENT_SECRET: 'GRAPH-SECRET-VALUE', ENTRA_TENANTS: TID };
const URL_TEST = '/api/admin/integrations/graph/test';

function world(extra = {}) {
  const stores = new Map(), stFor = n => stores.get(n) || stores.set(n, new FakeStorage()).get(n);
  const itv = ns(async (r, name) => (new URL(r.url).pathname === '/api/limit' ? limitRoute(r, stFor(name)) : new Response('{}')));
  return { env: { ORIGIN, ACCESS_AUD: 'aud-123', ACCESS_TEAM_DOMAIN: TEAM, CSRF_SECRET: 'test-secret', LOG_SALT: 'synthetic-log-salt', ATLAS_TENANT_ISOLATION: 'local-synthetic',
    ATLAS_ADMIN_ROLES: 'ATLAS.Admin', ATLAS_PRESALES_ROLES: 'ATLAS.Presales', ATLAS_REVIEWER_ROLES: 'ATLAS.Reviewer', INTERVIEW: itv, ...extra } };
}
const as = (env, role, claims = { sub: `${TID}:${OID}` }) => session(env, { custom: { roles: role ? [role] : [] }, ...claims });
function net(handler) {
  const prev = globalThis.fetch, prevLog = console.log, calls = [], lines = [];
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).startsWith(`https://${TEAM}/`)) return prev(url, init);
    calls.push({ url: String(url), method: init.method || 'GET', body: init.body === undefined ? undefined : String(init.body), headers: Object.fromEntries(new Headers(init.headers || {})) });
    return handler(String(url), init, calls.length);
  };
  console.log = (...a) => { try { lines.push(JSON.parse(a[0])); } catch { /* not a metric line */ } };
  return { calls, lines, restore() { globalThis.fetch = prev; console.log = prevLog; } };
}
async function withNet(handler, fn) { const n = net(handler); try { return await fn(n); } finally { n.restore(); } }
const happy = url => (url.startsWith('https://login.microsoftonline.com/') ? jsonRes({ access_token: 'TOKEN-VALUE-1', expires_in: 3600 }) : jsonRes({ id: OID, displayName: 'Alex' }));
const post = (me, path, extra = {}) => me.go(path, { method: 'POST', body: '{}', ...extra });

test('integrationsReport: a graph row with a status and setting NAMES only; the other rows are unchanged', () => {
  assert.deepEqual(integrationsReport({}).graph, { status: 'off', needs: [] });
  assert.deepEqual(integrationsReport({ DIRECTORY_SOURCE: 'graph' }).graph, { status: 'BLOCKED_EXTERNAL', needs: ['GRAPH_TENANT', 'GRAPH_CLIENT_ID', 'GRAPH_CLIENT_SECRET'] });
  assert.deepEqual(integrationsReport(GRAPH).graph, { status: 'on', needs: [] });
  assert.equal(JSON.stringify(integrationsReport(GRAPH)).includes('GRAPH-SECRET-VALUE'), false);
  assert.deepEqual(Object.keys(integrationsReport({})), ['crm', 'teams', 'directory', 'graph', 'provisioning']); // provisioning: the SCIM row (ATL-125b part 1)
});

test('GET /api/admin/integrations carries the graph row and makes no network call', async () => {
  const { env } = world(GRAPH);
  await withNet(happy, async n => {
    const j = await (await (await as(env, 'ATLAS.Admin')).go('/api/admin/integrations')).json();
    assert.deepEqual(j.graph, { status: 'on', needs: [] }); assert.equal(n.calls.length, 0);
  });
});

test('graph/test: origin and CSRF, admin only, POST only', async () => {
  const { env } = world(GRAPH);
  await withNet(happy, async n => {
    const admin = await as(env, 'ATLAS.Admin');
    assert.equal((await post(admin, URL_TEST, { csrf: false })).status, 403);
    assert.equal((await post(admin, URL_TEST, { origin: 'https://evil.example' })).status, 403);
    for (const role of ['ATLAS.Presales', 'ATLAS.Reviewer', null]) assert.equal((await post(await as(env, role), URL_TEST)).status, 403, String(role));
    assert.equal((await post(admin, URL_TEST, { signed: false })).status, 401);
    assert.equal((await admin.go(URL_TEST)).status, 404, 'GET is not the test');
    assert.equal(n.calls.length, 0, 'every refusal came before any call');
  });
});

test('graph/test: one token fetch and one read of the admin\'s own oid, answered {ok, ms}', async () => {
  const { env } = world(GRAPH);
  await withNet(happy, async n => {
    const r = await post(await as(env, 'ATLAS.Admin'), URL_TEST), j = await r.json();
    assert.equal(r.status, 200); assert.equal(j.ok, true); assert.deepEqual(Object.keys(j).sort(), ['ms', 'ok']);
    assert.equal(n.calls.length, 2);
    assert.equal(n.calls[0].url, `https://login.microsoftonline.com/${TID}/oauth2/v2.0/token`);
    assert.equal(n.calls[1].url, `https://graph.microsoft.com/v1.0/users/${OID}?$select=id,displayName,givenName,jobTitle,mail,userPrincipalName`);
    assert.equal(r.headers.get('cache-control'), 'no-store');
  });
});

test('graph/test: not configured is 503 BLOCKED_EXTERNAL with names, costing no call; another tenant\'s admin is refused', async () => {
  await withNet(happy, async n => {
    for (const extra of [{}, { DIRECTORY_SOURCE: 'graph' }]) {
      const r = await post(await as(world(extra).env, 'ATLAS.Admin'), URL_TEST), j = await r.json();
      assert.equal(r.status, 503); assert.equal(j.status, 'BLOCKED_EXTERNAL'); assert.ok(j.needs.length);
    }
    const other = 'dddddddd-0000-0000-0000-000000000004', { env } = world({ ...GRAPH, ENTRA_TENANTS: `${TID},${other}` });
    const r = await post(await as(env, 'ATLAS.Admin', { sub: `${other}:${OID}` }), URL_TEST);
    assert.equal(r.status, 403); assert.equal((await r.json()).code, 'graph_tenant');
    assert.equal(n.calls.length, 0);
  });
});

test('graph/test: each failure is {ok:false, code} with no body, url, token or secret', async () => {
  for (const [status, code] of [[401, 'auth'], [403, 'auth'], [404, 'not_found'], [429, 'rate_limited'], [500, 'upstream']]) {
    const { env } = world(GRAPH);
    await withNet(url => (url.startsWith('https://login.microsoftonline.com/') ? jsonRes({ access_token: 'TOKEN-VALUE-1', expires_in: 3600 }) : jsonRes({ message: 'Confidential body GRAPH-SECRET-VALUE' }, status, { 'retry-after': '0' })), async n => {
      const r = await post(await as(env, 'ATLAS.Admin'), URL_TEST), text = await r.text();
      assert.equal(r.status, 200); assert.deepEqual(JSON.parse(text), { ok: false, code }, String(status));
      assertNoLeak(assert, [text, ...n.lines], ['GRAPH-SECRET-VALUE', 'TOKEN-VALUE-1', 'Confidential', 'graph.microsoft.com']);
    });
  }
  const { env } = world(GRAPH);
  await withNet(() => jsonRes({ error: 'invalid_client' }, 401), async () => {
    assert.deepEqual(await (await post(await as(env, 'ATLAS.Admin'), URL_TEST)).json(), { ok: false, code: 'auth' });
  });
});

test('graph/test is rate limited to 10 per hour per admin (RL_GRAPH_TEST_HOUR overrides); a refused test makes no call', async () => {
  const { env } = world({ ...GRAPH, RL_GRAPH_TEST_HOUR: '2' });
  await withNet(happy, async n => {
    const admin = await as(env, 'ATLAS.Admin');
    await post(admin, URL_TEST); await post(admin, URL_TEST);
    const third = await post(admin, URL_TEST);
    assert.equal(third.status, 429); assert.ok(Number(third.headers.get('retry-after')) >= 1); assert.equal(n.calls.length, 4, 'two tests, two calls each');
  });
  const def = world(GRAPH);
  await withNet(happy, async () => {
    const admin = await as(def.env, 'ATLAS.Admin'); let last;
    for (let i = 0; i < 11; i++) last = await post(admin, URL_TEST);
    assert.equal(last.status, 429, 'the eleventh in an hour');
  });
});
