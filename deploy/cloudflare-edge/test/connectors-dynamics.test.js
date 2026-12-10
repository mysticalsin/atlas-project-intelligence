// ATL-121: Dynamics 365 (Dataverse Web API v9.2) adapter against a recorded-shape fake. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import dynamics from '../src/connectors/dynamics.js';
import { ConnectorError } from '../src/connectors/http.js';
import { fakeFetch, makeDeps, jsonRes, assertNoLeak } from './connectors-fake.js';

const ENV = { CRM_PROVIDER: 'dynamics', DYNAMICS_URL: 'https://contoso.crm4.dynamics.com', DYNAMICS_TENANT_ID: '11111111-2222-3333-4444-555555555555', DYNAMICS_CLIENT_ID: 'client-id-1', DYNAMICS_CLIENT_SECRET: 'S3CRET-dyn' };
const ACC = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', OPP = 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee';
const TOKEN_URL = 'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/oauth2/v2.0/token';
const account = { accountid: ACC, name: 'Acme', websiteurl: 'https://www.acme.example/about', address1_country: 'FR', 'industrycode@OData.Community.Display.V1.FormattedValue': 'Consulting', owninguser: { internalemailaddress: 'Owner@Mantu.example' } };
const opp = (state, extra = {}) => ({ opportunityid: OPP, name: 'Big deal', statecode: state, stepname: '3-Propose', estimatedclosedate: '2026-12-31', estimatedvalue: 90000.5, description: 'Brief', _parentaccountid_value: ACC, transactioncurrencyid: { isocurrencycode: 'EUR' }, ...extra });
const world = (rows = {}) => {
  const f = fakeFetch(c => {
    if (c.url === TOKEN_URL) return { access_token: 'TOK-dyn', token_type: 'Bearer', expires_in: 3599 };
    if (c.url.includes('/accounts')) return { value: rows.accounts || [account] };
    if (c.url.includes('/opportunities')) return { value: rows.opps || [opp(0)] };
    return jsonRes({}, 404);
  });
  const d = makeDeps(f);
  return { f, d, client: dynamics.client(ENV, d) };
};
const parts = u => { const x = new URL(u); return { path: x.pathname, q: Object.fromEntries(x.searchParams) }; };

test('identity and needs: setting and secret NAMES that are missing or not accepted', () => {
  assert.equal(dynamics.id, 'dynamics'); assert.equal(typeof dynamics.label, 'string');
  assert.deepEqual(dynamics.needs(ENV), []);
  assert.deepEqual(dynamics.needs({}), ['DYNAMICS_URL', 'DYNAMICS_TENANT_ID', 'DYNAMICS_CLIENT_ID', 'DYNAMICS_CLIENT_SECRET']);
  assert.deepEqual(dynamics.needs({ ...ENV, DYNAMICS_URL: 'https://evil.example' }), ['DYNAMICS_URL']);
  assert.deepEqual(dynamics.needs({ ...ENV, DYNAMICS_TENANT_ID: 'not-a-guid' }), ['DYNAMICS_TENANT_ID']);
});

test('client creation refuses a host outside *.crm*.dynamics.com (host_refused) and a missing setting (not_configured)', () => {
  assert.throws(() => dynamics.client({ ...ENV, DYNAMICS_URL: 'https://evil.example' }, makeDeps(fakeFetch(() => ({})))), e => e.code === 'host_refused');
  assert.throws(() => dynamics.client({ ...ENV, DYNAMICS_URL: 'http://contoso.crm.dynamics.com' }, makeDeps(fakeFetch(() => ({})))), e => e.code === 'host_refused');
  assert.throws(() => dynamics.client({ ...ENV, DYNAMICS_CLIENT_SECRET: '' }, makeDeps(fakeFetch(() => ({})))), e => e instanceof ConnectorError && e.code === 'not_configured');
});

test('token request: client credentials, scope is the org url plus /.default, form encoded', async () => {
  const { f, client } = world();
  await client.searchAccounts('', { limit: 1 });
  const t = f.calls[0];
  assert.equal(t.url, TOKEN_URL); assert.equal(t.method, 'POST'); assert.match(t.headers['content-type'], /application\/x-www-form-urlencoded/);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(t.body)), { grant_type: 'client_credentials', client_id: 'client-id-1', client_secret: 'S3CRET-dyn', scope: 'https://contoso.crm4.dynamics.com/.default' });
});

test('searchAccounts: exact path, version, headers, $top clamp, escaping of a quote and a percent sign, normalised result', async () => {
  const { f, client } = world();
  const out = await client.searchAccounts("O'Brien 100%", { limit: 99 });
  const c = f.calls[1], p = parts(c.url);
  assert.equal(c.method, 'GET'); assert.equal(p.path, '/api/data/v9.2/accounts'); assert.ok(c.url.startsWith('https://contoso.crm4.dynamics.com/api/data/v9.2/accounts?'));
  assert.equal(p.q.$top, '25'); assert.equal(p.q.$filter, "contains(name,'O''Brien 100%')"); assert.ok(c.url.includes('%25'), 'the percent sign is URL encoded');
  assert.ok(p.q.$select.split(',').includes('accountid') && p.q.$select.split(',').includes('name'));
  assert.equal(c.headers.authorization, 'Bearer TOK-dyn'); assert.equal(c.headers['odata-version'], '4.0'); assert.equal(c.headers['odata-maxversion'], '4.0'); assert.equal(c.headers.accept, 'application/json');
  assert.deepEqual(out, [{ ref: { provider: 'dynamics', id: ACC }, name: 'Acme', domain: 'acme.example', industry: 'Consulting', country: 'FR', ownerEmail: 'owner@mantu.example', url: `https://contoso.crm4.dynamics.com/main.aspx?etn=account&id=${ACC}&pagetype=entityrecord` }]);
});

test('searchAccounts: no filter for an empty query, default limit 10, token reused on the next call', async () => {
  const { f, client } = world();
  await client.searchAccounts('');
  assert.equal(parts(f.calls[1].url).q.$filter, undefined); assert.equal(parts(f.calls[1].url).q.$top, '10');
  await client.searchAccounts('x');
  assert.equal(f.calls.filter(c => c.url === TOKEN_URL).length, 1, 'cached token');
});

test('getAccount: by GUID; a non-GUID is not_found without a request; 404 is not_found', async () => {
  const { f, client } = world();
  f.calls.length = 0;
  await assert.rejects(client.getAccount("x') or (name eq '"), e => e.code === 'not_found'); assert.equal(f.calls.length, 0);
  const f2 = fakeFetch(c => c.url === TOKEN_URL ? { access_token: 'T', expires_in: 3600 } : jsonRes({ error: { message: 'x' } }, 404));
  await assert.rejects(dynamics.client(ENV, makeDeps(f2)).getAccount(ACC), e => e.code === 'not_found');
  const f3 = fakeFetch(c => c.url === TOKEN_URL ? { access_token: 'T', expires_in: 3600 } : account), got = await dynamics.client(ENV, makeDeps(f3)).getAccount(ACC);
  assert.equal(parts(f3.calls[1].url).path, `/api/data/v9.2/accounts(${ACC})`); assert.equal(got.name, 'Acme');
});

test('opportunities (entity set UNVERIFIED): filter by name and account, state codes map to open, won, lost', async () => {
  const { f, client } = world({ opps: [opp(0), opp(1, { opportunityid: 'cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee' }), opp(2, { opportunityid: 'dddddddd-bbbb-cccc-dddd-eeeeeeeeeeee' })] });
  const out = await client.searchOpportunities({ q: "it's", accountId: ACC, limit: 3 });
  const p = parts(f.calls[1].url);
  assert.equal(p.path, '/api/data/v9.2/opportunities'); assert.equal(p.q.$top, '3'); assert.equal(p.q.$filter, `contains(name,'it''s') and _parentaccountid_value eq ${ACC}`);
  assert.deepEqual(out.map(o => o.status), ['open', 'won', 'lost']);
  assert.deepEqual(out[0], { ref: { provider: 'dynamics', id: OPP }, accountRef: { provider: 'dynamics', id: ACC }, accountName: '', name: 'Big deal', stage: '3-Propose', status: 'open', closeDate: '2026-12-31', amount: 90000.5, currency: 'EUR', description: 'Brief', url: `https://contoso.crm4.dynamics.com/main.aspx?etn=opportunity&id=${OPP}&pagetype=entityrecord` });
  await assert.rejects(client.searchOpportunities({ accountId: 'not-a-guid' }), e => e.code === 'not_found');
});

test('getOpportunity', async () => {
  const f = fakeFetch(c => c.url === TOKEN_URL ? { access_token: 'T', expires_in: 3600 } : opp(1)), got = await dynamics.client(ENV, makeDeps(f)).getOpportunity(OPP);
  assert.equal(parts(f.calls[1].url).path, `/api/data/v9.2/opportunities(${OPP})`); assert.equal(got.status, 'won');
});

test('429 with Retry-After then success: one retry through the shared plumbing', async () => {
  let n = 0;
  const f = fakeFetch(c => c.url === TOKEN_URL ? { access_token: 'T', expires_in: 3600 } : (++n === 1 ? jsonRes({}, 429, { 'Retry-After': '1' }) : { value: [account] }));
  const d = makeDeps(f), out = await dynamics.client(ENV, d).searchAccounts('a');
  assert.equal(out.length, 1); assert.deepEqual(d.sleeps, [1000]);
});

test('401 from the token endpoint and from the API are auth; a timeout is timeout; nothing secret is in the error', async () => {
  const f1 = fakeFetch(c => c.url === TOKEN_URL ? jsonRes({ error: 'invalid_client', error_description: 'S3CRET-dyn rejected' }, 401) : {});
  const d1 = makeDeps(f1), e1 = await dynamics.client(ENV, d1).searchAccounts('Confidential Customer').catch(e => e);
  assert.equal(e1.code, 'auth');
  const f2 = fakeFetch(c => c.url === TOKEN_URL ? { access_token: 'TOK-dyn', expires_in: 3600 } : jsonRes({ error: { message: 'Confidential Customer TOK-dyn' } }, 401));
  const d2 = makeDeps(f2), e2 = await dynamics.client(ENV, d2).searchAccounts('Confidential Customer').catch(e => e);
  assert.equal(e2.code, 'auth'); assert.equal(d2.tokens.size, 0, 'a 401 drops the cached token so the next call mints again');
  assertNoLeak(assert, [e1, e2, ...d1.logs, ...d2.logs], ['S3CRET-dyn', 'TOK-dyn', 'Confidential Customer', 'Confidential%20Customer', 'contoso', 'client-id-1', 'login.microsoftonline']);
  const f3 = fakeFetch(c => c.url === TOKEN_URL ? { access_token: 'T', expires_in: 3600 } : new Promise((_, rej) => c.signal.addEventListener('abort', () => rej(new Error('abort')))));
  const e3 = await dynamics.client(ENV, makeDeps(f3, { timeoutMs: 15 })).searchAccounts('a').catch(e => e);
  assert.equal(e3.code, 'timeout');
});

test('addOpportunityNote: refused without CRM_WRITE_ENABLED=1 (no request); with it, POST annotations with the bind', async () => {
  const { f, client } = world();
  await assert.rejects(client.addOpportunityNote(OPP, 'hello'), e => e.code === 'forbidden'); assert.equal(f.calls.length, 0);
  const f2 = fakeFetch(c => c.url === TOKEN_URL ? { access_token: 'T', expires_in: 3600 } : new Response(null, { status: 204, headers: { 'OData-EntityId': 'x' } }));
  const w = dynamics.client({ ...ENV, CRM_WRITE_ENABLED: '1' }, makeDeps(f2));
  assert.deepEqual(await w.addOpportunityNote(OPP, 'hello'), { ok: true });
  const c = f2.calls[1];
  assert.equal(c.method, 'POST'); assert.equal(parts(c.url).path, '/api/data/v9.2/annotations'); assert.match(c.headers['content-type'], /application\/json/); assert.equal(c.headers['odata-version'], '4.0');
  assert.deepEqual(JSON.parse(c.body), { subject: 'ATLAS', notetext: 'hello', 'objectid_opportunity@odata.bind': `/opportunities(${OPP})` });
  await assert.rejects(w.addOpportunityNote('bad id', 'x'), e => e.code === 'not_found');
});
