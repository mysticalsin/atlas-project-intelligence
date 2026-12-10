// ATL-120/121: the admin Integrations status, the connection test and the two CRM read routes. No network: global fetch is a recording fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import { limitRoute } from '../src/ratelimit.js';
import { FakeStorage } from './reconnect-harness.js';
import { ORIGIN, TEAM, session, ns } from './security-harness.js';
import { jsonRes, assertNoLeak } from './connectors-fake.js';

const TID = 'aaaaaaaa-0000-0000-0000-000000000001', OID = 'bbbbbbbb-0000-0000-0000-000000000002';
const HUBSPOT = { CRM_PROVIDER: 'hubspot', HUBSPOT_SERVICE_KEY: 'HS-KEY-SECRET' };
const COMPANY = { id: '101', properties: { name: 'Acme', domain: 'acme.example', industry: 'CONSULTING', country: 'France' } };
const DEAL = { id: '55', properties: { dealname: 'Big deal', dealstage: 'closedwon', closedate: '2026-11-30', amount: '10', deal_currency_code: 'EUR', description: 'd' } };

function world(extra = {}) {
  const stores = new Map(), stFor = n => stores.get(n) || stores.set(n, new FakeStorage()).get(n);
  const itv = ns(async (r, name) => (new URL(r.url).pathname === '/api/limit' ? limitRoute(r, stFor(name)) : new Response('{}')));
  const env = { ORIGIN, ACCESS_AUD: 'aud-123', ACCESS_TEAM_DOMAIN: TEAM, CSRF_SECRET: 'test-secret', LOG_SALT: 'synthetic-log-salt', ATLAS_TENANT_ISOLATION: 'local-synthetic',
    ATLAS_ADMIN_ROLES: 'ATLAS.Admin', ATLAS_PRESALES_ROLES: 'ATLAS.Presales', ATLAS_REVIEWER_ROLES: 'ATLAS.Reviewer', INTERVIEW: itv, ...extra };
  return { env, itv };
}
const as = (env, role, claims = {}) => session(env, { custom: { roles: role ? [role] : [] }, ...claims });

// Replace global fetch for the connector calls only (the Access certificate fetch passes through), and capture console metric lines.
function net(handler) {
  const prev = globalThis.fetch, prevLog = console.log, calls = [], lines = [];
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).startsWith(`https://${TEAM}/`)) return prev(url, init);
    calls.push({ url: String(url), method: init.method || 'GET', body: init.body === undefined ? undefined : String(init.body) });
    return handler ? handler(String(url), init, calls.length) : jsonRes({ results: [COMPANY] });
  };
  console.log = (...a) => { try { lines.push(JSON.parse(a[0])); } catch { /* not a metric line */ } };
  return { calls, lines, restore() { globalThis.fetch = prev; console.log = prevLog; } };
}
async function withNet(handler, fn) { const n = net(handler); try { return await fn(n); } finally { n.restore(); } }
const post = (me, path, extra = {}) => me.go(path, { method: 'POST', body: '{}', ...extra });

test('GET /api/admin/integrations: admin only, the CRM status plus teams and directory, no network call', async () => {
  const { env } = world();
  await withNet(null, async n => {
    const admin = await as(env, 'ATLAS.Admin'), r = await admin.go('/api/admin/integrations');
    assert.equal(r.status, 200); assert.equal(r.headers.get('cache-control'), 'no-store');
    const j = await r.json();
    assert.deepEqual(j.crm, { provider: '', status: 'off', reason: 'CRM_PROVIDER is not set.', needs: [], capabilities: [] });
    assert.equal(j.teams.status, 'BLOCKED_EXTERNAL'); assert.deepEqual(j.teams.needs, ['TEAMS_APP_ID', 'TEAMS_TENANT_ID', 'TEAMS_BOT_SECRET']);
    assert.equal(j.directory.push.status, 'BLOCKED_EXTERNAL'); assert.equal(j.directory.pull.status, 'BLOCKED_EXTERNAL');
    assert.equal(n.calls.length, 0);
    for (const role of ['ATLAS.Presales', 'ATLAS.Reviewer', null]) assert.equal((await (await as(env, role)).go('/api/admin/integrations')).status, 403, String(role));
    assert.equal((await admin.go('/api/admin/integrations', { signed: false })).status, 401);
    assert.equal((await admin.go('/api/admin/integrations', { method: 'DELETE', csrf: admin.csrf })).status, 404);
  });
});

test('integrations: a configured CRM reads as on with its capabilities, and no secret value appears', async () => {
  const { env } = world({ ...HUBSPOT, CRM_WRITE_ENABLED: '1', TEAMS_BOT_SECRET: 'TEAMS-SECRET-VALUE', DIRECTORY_PUSH_SECRET: 'PUSH-SECRET-VALUE' });
  const admin = await as(env, 'ATLAS.Admin'), text = await (await admin.go('/api/admin/integrations')).text(), j = JSON.parse(text);
  assert.deepEqual(j.crm, { provider: 'hubspot', status: 'on', reason: '', needs: [], capabilities: ['accounts.read', 'opportunities.read', 'notes.write'] });
  assert.deepEqual(j.teams.needs, ['TEAMS_APP_ID', 'TEAMS_TENANT_ID']);
  for (const s of ['HS-KEY-SECRET', 'TEAMS-SECRET-VALUE', 'PUSH-SECRET-VALUE']) assert.equal(text.includes(s), false, s);
});

test('integrations: under tenant enforcement an admin without a verified tenant is refused', async () => {
  const { env } = world({ ATLAS_TENANT_ISOLATION: undefined });
  assert.equal((await (await as(env, 'ATLAS.Admin', { sub: 'user-abc' })).go('/api/admin/integrations')).status, 403);
  assert.equal((await (await as(env, 'ATLAS.Admin', { sub: `${TID}:${OID}` })).go('/api/admin/integrations')).status, 200);
});

test('POST /api/admin/integrations/crm/test: origin and CSRF, admin only, BLOCKED_EXTERNAL when not configured', async () => {
  const { env } = world();
  await withNet(null, async n => {
    const admin = await as(env, 'ATLAS.Admin');
    assert.equal((await post(admin, '/api/admin/integrations/crm/test', { csrf: false })).status, 403);
    assert.equal((await post(admin, '/api/admin/integrations/crm/test', { origin: 'https://evil.example' })).status, 403);
    assert.equal((await post(await as(env, 'ATLAS.Presales'), '/api/admin/integrations/crm/test')).status, 403);
    assert.equal((await admin.go('/api/admin/integrations/crm/test')).status, 404, 'GET is not the test');
    const r = await post(admin, '/api/admin/integrations/crm/test'), j = await r.json();
    assert.equal(r.status, 503); assert.equal(j.status, 'BLOCKED_EXTERNAL'); assert.equal(j.provider, ''); assert.ok(Array.isArray(j.needs)); assert.equal(n.calls.length, 0);
    const half = world({ CRM_PROVIDER: 'odoo' }), r2 = await post(await as(half.env, 'ATLAS.Admin'), '/api/admin/integrations/crm/test');
    assert.equal(r2.status, 503); assert.deepEqual((await r2.json()).needs, ['ODOO_URL', 'ODOO_API_KEY']);
  });
});

test('crm/test makes exactly one searchAccounts call with limit 1 and answers {ok, ms}; one metric line without the query', async () => {
  const { env } = world(HUBSPOT);
  await withNet(null, async n => {
    const admin = await as(env, 'ATLAS.Admin'), r = await post(admin, '/api/admin/integrations/crm/test'), j = await r.json();
    assert.equal(r.status, 200); assert.equal(j.ok, true); assert.equal(typeof j.ms, 'number'); assert.deepEqual(Object.keys(j).sort(), ['ms', 'ok']);
    assert.equal(n.calls.length, 1); assert.equal(n.calls[0].url, 'https://api.hubapi.com/crm/objects/2026-09/companies/search'); assert.equal(JSON.parse(n.calls[0].body).limit, 1);
    assert.equal(n.lines.filter(l => l.atlas_metric === 'connector').length, 1);
    assert.deepEqual(Object.keys(n.lines.find(l => l.atlas_metric === 'connector')).sort(), ['atlas_metric', 'ms', 'op', 'provider', 'retries', 'status']);
  });
});

test('crm/test: a failing CRM is {ok:false, code} with no body, url or key; the test is rate limited', async () => {
  const { env } = world({ ...HUBSPOT, RL_CRM_TEST_HOUR: '2' });
  await withNet(() => jsonRes({ message: 'Confidential body HS-KEY-SECRET' }, 401), async n => {
    const admin = await as(env, 'ATLAS.Admin'), r = await post(admin, '/api/admin/integrations/crm/test'), text = await r.text();
    assert.equal(r.status, 200); assert.deepEqual(JSON.parse(text), { ok: false, code: 'auth' });
    assertNoLeak(assert, [text, ...n.lines], ['HS-KEY-SECRET', 'Confidential', 'hubapi']);
    await post(admin, '/api/admin/integrations/crm/test');
    const third = await post(admin, '/api/admin/integrations/crm/test');
    assert.equal(third.status, 429); assert.ok(Number(third.headers.get('retry-after')) >= 1); assert.equal(n.calls.length, 2, 'the refused test made no call');
  });
});

test('GET /api/crm/accounts: presales, reviewer and admin may read; a plain user and an unsigned caller may not', async () => {
  const { env } = world(HUBSPOT);
  await withNet(null, async () => {
    for (const role of ['ATLAS.Presales', 'ATLAS.Reviewer', 'ATLAS.Admin']) {
      const r = await (await as(env, role)).go('/api/crm/accounts?q=acme'); assert.equal(r.status, 200, role);
    }
    const me = await as(env, null);
    assert.equal((await me.go('/api/crm/accounts?q=acme')).status, 403); assert.equal((await me.go('/api/crm/opportunities?q=x')).status, 403);
    assert.equal((await me.go('/api/crm/accounts?q=acme', { signed: false })).status, 401);
    const pre = await as(env, 'ATLAS.Presales');
    assert.equal((await pre.go('/api/crm/accounts', { method: 'POST', body: '{}' })).status, 404, 'read only: no write verb');
  });
});

test('crm accounts: normalised items only, the query reaches the provider, no raw record', async () => {
  const { env } = world(HUBSPOT);
  await withNet(() => jsonRes({ results: [{ ...COMPANY, properties: { ...COMPANY.properties, hs_secret_internal: 'RAW-ONLY' } }] }), async n => {
    const pre = await as(env, 'ATLAS.Presales'), r = await pre.go('/api/crm/accounts?q=' + encodeURIComponent("O'Brien & Co")), text = await r.text(), j = JSON.parse(text);
    assert.equal(r.status, 200); assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.deepEqual(j, { items: [{ ref: { provider: 'hubspot', id: '101' }, name: 'Acme', domain: 'acme.example', industry: 'CONSULTING', country: 'France', ownerEmail: '', url: '' }] });
    assert.equal(text.includes('RAW-ONLY'), false);
    assert.deepEqual(JSON.parse(n.calls[0].body).filterGroups[0].filters.map(f => f.value), ["*O'Brien*", '*&*', '*Co*']);
  });
});

test('crm opportunities: q and accountId, status mapped; a bad accountId is 404 not_found', async () => {
  const { env } = world(HUBSPOT);
  await withNet(() => jsonRes({ results: [DEAL] }), async n => {
    const pre = await as(env, 'ATLAS.Presales'), r = await pre.go('/api/crm/opportunities?q=big&accountId=101'), j = await r.json();
    assert.equal(r.status, 200); assert.equal(j.items.length, 1); assert.equal(j.items[0].status, 'won'); assert.equal(j.items[0].name, 'Big deal');
    assert.ok(JSON.parse(n.calls[0].body).filterGroups[0].filters.some(f => f.propertyName === 'associations.company' && f.value === '101'));
    const bad = await pre.go('/api/crm/opportunities?accountId=x%27y'); assert.equal(bad.status, 404); assert.equal((await bad.json()).code, 'not_found');
  });
});

test('crm routes: q is bounded to 100 characters, limit is clamped to 25, junk is ignored', async () => {
  const { env } = world(HUBSPOT);
  await withNet(null, async n => {
    const pre = await as(env, 'ATLAS.Presales');
    assert.equal((await pre.go('/api/crm/accounts?q=' + 'a'.repeat(101))).status, 400);
    assert.equal((await pre.go('/api/crm/accounts?q=' + 'a'.repeat(100))).status, 200);
    await pre.go('/api/crm/accounts?q=a&limit=999'); assert.equal(JSON.parse(n.calls.at(-1).body).limit, 25);
    await pre.go('/api/crm/accounts?q=a'); assert.equal(JSON.parse(n.calls.at(-1).body).limit, 10);
    const calls = n.calls.length;
    assert.equal((await pre.go('/api/crm/accounts?q=' + 'a'.repeat(101))).status, 400); assert.equal(n.calls.length, calls);
  });
});

test('crm routes: not configured is 503 BLOCKED_EXTERNAL with the setting names, and it costs no rate-limit count', async () => {
  const { env, itv } = world({ CRM_PROVIDER: 'salesforce' });
  await withNet(null, async n => {
    const pre = await as(env, 'ATLAS.Presales');
    for (const path of ['/api/crm/accounts?q=a', '/api/crm/opportunities?q=a']) {
      const r = await pre.go(path), j = await r.json();
      assert.equal(r.status, 503); assert.equal(j.status, 'BLOCKED_EXTERNAL'); assert.equal(j.provider, 'salesforce'); assert.deepEqual(j.needs, ['SALESFORCE_DOMAIN', 'SALESFORCE_CLIENT_ID', 'SALESFORCE_CLIENT_SECRET']); assert.match(j.reason, /SALESFORCE_DOMAIN/);
    }
    assert.equal(n.calls.length, 0); assert.equal(itv.calls.filter(c => new URL(c.request.url).pathname === '/api/limit').length, 0);
    const off = world(), r = await (await as(off.env, 'ATLAS.Presales')).go('/api/crm/accounts?q=a'), j = await r.json();
    assert.equal(r.status, 503); assert.equal(j.status, 'BLOCKED_EXTERNAL'); assert.deepEqual(j.needs, ['CRM_PROVIDER']);
  });
});

test('crm routes: rate limited per person, one shared counter for both reads, in the person\'s own Durable Object', async () => {
  const { env, itv } = world({ ...HUBSPOT, RL_CRM_HOUR: '3' });
  await withNet(null, async n => {
    const a = await as(env, 'ATLAS.Presales');
    assert.equal((await a.go('/api/crm/accounts?q=a')).status, 200); assert.equal((await a.go('/api/crm/opportunities?q=a')).status, 200); assert.equal((await a.go('/api/crm/accounts?q=b')).status, 200);
    const r = await a.go('/api/crm/accounts?q=c');
    assert.equal(r.status, 429); assert.ok(Number(r.headers.get('retry-after')) >= 1); assert.match((await r.json()).error, /Too many/); assert.equal(n.calls.length, 3, 'the refused request made no CRM call');
    assert.ok(itv.calls.some(c => c.name === 'user-abc' && new URL(c.request.url).pathname === '/api/limit'));
    assert.ok(a.logs.some(e => e.event === 'rate_limited' && e.reason === 'RATE:CRM' && e.status === 429));
    const b = await as(env, 'ATLAS.Reviewer', { sub: 'second-person' });
    assert.equal((await b.go('/api/crm/accounts?q=a')).status, 200, 'another person has their own counter');
  });
});

test('default limit is 60 per person per hour', async () => {
  const { LIMITS } = await import('../src/ratelimit.js');
  assert.deepEqual([LIMITS.CRM_HOUR, LIMITS.CRM_TEST_HOUR], [60, 10]);
});

test('crm routes: connector failures map to a status and a code and never carry the body, the url, the query or the key', async () => {
  const { env } = world(HUBSPOT);
  const secrets = ['HS-KEY-SECRET', 'Confidential Customer', 'Confidential%20Customer', 'hubapi', 'upstream-body'];
  const cases = [[() => jsonRes({ m: 'upstream-body HS-KEY-SECRET' }, 401), 502, 'auth'], [() => jsonRes({ m: 'upstream-body' }, 403), 502, 'forbidden'], [() => jsonRes({ m: 'upstream-body' }, 500), 502, 'upstream'],
    [() => new Response('upstream-body', { status: 200 }), 502, 'bad_response'], [() => jsonRes({}, 429, { 'Retry-After': '0' }), 429, 'rate_limited']];
  for (const [handler, status, code] of cases) {
    await withNet(handler, async n => {
      const pre = await as(env, 'ATLAS.Presales'), r = await pre.go('/api/crm/accounts?q=Confidential%20Customer'), text = await r.text();
      assert.equal(r.status, status, code); assert.equal(JSON.parse(text).code, code);
      assertNoLeak(assert, [text, ...n.lines, ...pre.logs], secrets);
    });
  }
});

test('crm routes: a host outside the allow-list is 503 BLOCKED_EXTERNAL naming the setting, and no request is made', async () => {
  const { env } = world({ CRM_PROVIDER: 'dynamics', DYNAMICS_URL: 'https://evil.example', DYNAMICS_TENANT_ID: '11111111-2222-3333-4444-555555555555', DYNAMICS_CLIENT_ID: 'c', DYNAMICS_CLIENT_SECRET: 's' });
  await withNet(null, async n => {
    const r = await (await as(env, 'ATLAS.Presales')).go('/api/crm/accounts?q=a'), j = await r.json();
    assert.equal(r.status, 503); assert.deepEqual(j.needs, ['DYNAMICS_URL']); assert.equal(n.calls.length, 0);
  });
});

test('crm routes under tenant enforcement: a person without a verified tenant is refused before any call', async () => {
  const { env } = world({ ...HUBSPOT, ATLAS_TENANT_ISOLATION: undefined });
  await withNet(null, async n => {
    assert.equal((await (await as(env, 'ATLAS.Presales', { sub: 'user-abc' })).go('/api/crm/accounts?q=a')).status, 403);
    assert.equal(n.calls.length, 0);
    assert.equal((await (await as(env, 'ATLAS.Presales', { sub: `${TID}:${OID}` })).go('/api/crm/accounts?q=a')).status, 200);
  });
});
