// ATL-121: HubSpot (service key, date version 2026-09) adapter against a recorded-shape fake. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import hubspot from '../src/connectors/hubspot.js';
import { fakeFetch, makeDeps, jsonRes, assertNoLeak, T0 } from './connectors-fake.js';

const ENV = { CRM_PROVIDER: 'hubspot', HUBSPOT_SERVICE_KEY: 'HS-KEY-SECRET' };
const COMPANY = { id: '101', properties: { name: 'Acme', domain: 'acme.example', industry: 'CONSULTING', country: 'France', hs_object_id: '101' } };
const deal = (stage, extra = {}) => ({ id: '55', properties: { dealname: 'Big deal', dealstage: stage, closedate: '2026-11-30T00:00:00Z', amount: '1250.50', deal_currency_code: 'EUR', description: 'Brief' }, ...extra });
const world = handler => {
  const f = fakeFetch(handler || (() => ({ results: [COMPANY] }))), d = makeDeps(f);
  return { f, d, client: hubspot.client(ENV, d) };
};
const DEAL_PROPS = ['dealname', 'dealstage', 'closedate', 'amount', 'deal_currency_code', 'description'];

test('identity and needs', () => {
  assert.equal(hubspot.id, 'hubspot'); assert.deepEqual(hubspot.needs(ENV), []); assert.deepEqual(hubspot.needs({}), ['HUBSPOT_SERVICE_KEY']);
  assert.throws(() => hubspot.client({}, makeDeps(fakeFetch(() => ({})))), e => e.code === 'not_configured');
});

test('searchAccounts: POST companies/search on 2026-09 with the service key, one CONTAINS_TOKEN filter per word, properties, limit', async () => {
  const { f, client } = world();
  const out = await client.searchAccounts("O'Brien 100%", { limit: 99 });
  const c = f.calls[0];
  assert.equal(c.url, 'https://api.hubapi.com/crm/objects/2026-09/companies/search'); assert.equal(c.method, 'POST');
  assert.equal(c.headers.authorization, 'Bearer HS-KEY-SECRET'); assert.match(c.headers['content-type'], /application\/json/);
  assert.deepEqual(JSON.parse(c.body), { filterGroups: [{ filters: [{ propertyName: 'name', operator: 'CONTAINS_TOKEN', value: "*O'Brien*" }, { propertyName: 'name', operator: 'CONTAINS_TOKEN', value: '*100%*' }] }], properties: ['name', 'domain', 'industry', 'country'], limit: 25 });
  assert.deepEqual(out, [{ ref: { provider: 'hubspot', id: '101' }, name: 'Acme', domain: 'acme.example', industry: 'CONSULTING', country: 'France', ownerEmail: '', url: '' }]);
});

test('searchAccounts: an empty query lists, asterisks in the query are stripped, at most five words', async () => {
  const { f, client } = world();
  await client.searchAccounts('');
  assert.deepEqual(JSON.parse(f.calls[0].body).filterGroups, [{ filters: [{ propertyName: 'hs_object_id', operator: 'GT', value: '0' }] }]); assert.equal(JSON.parse(f.calls[0].body).limit, 10);
  await client.searchAccounts('a*b *');
  assert.deepEqual(JSON.parse(f.calls[1].body).filterGroups[0].filters.map(x => x.value), ['*ab*']);
  await client.searchAccounts('a b c d e f g');
  assert.equal(JSON.parse(f.calls[2].body).filterGroups[0].filters.length, 5);
});

test('getAccount: GET companies/{id} with properties; a non-numeric id is not_found without a request', async () => {
  const { f, client } = world(() => COMPANY);
  assert.equal((await client.getAccount('101')).name, 'Acme');
  const u = new URL(f.calls[0].url); assert.equal(u.pathname, '/crm/objects/2026-09/companies/101'); assert.equal(u.searchParams.get('properties'), 'name,domain,industry,country'); assert.equal(f.calls[0].method, 'GET');
  await assert.rejects(client.getAccount('101/../../x'), e => e.code === 'not_found'); assert.equal(f.calls.length, 1);
});

test('searchOpportunities: deals/search, account filter (association filter UNVERIFIED), closedwon and closedlost map to won and lost', async () => {
  const { f, client } = world(() => ({ results: [deal('appointmentscheduled'), deal('closedwon', { id: '56' }), deal('closedlost', { id: '57' })] }));
  const out = await client.searchOpportunities({ q: 'big deal', accountId: '101', limit: 3 });
  const c = f.calls[0];
  assert.equal(c.url, 'https://api.hubapi.com/crm/objects/2026-09/deals/search');
  assert.deepEqual(JSON.parse(c.body), { filterGroups: [{ filters: [{ propertyName: 'dealname', operator: 'CONTAINS_TOKEN', value: '*big*' }, { propertyName: 'dealname', operator: 'CONTAINS_TOKEN', value: '*deal*' }, { propertyName: 'associations.company', operator: 'EQ', value: '101' }] }], properties: DEAL_PROPS, limit: 3 });
  assert.deepEqual(out.map(o => o.status), ['open', 'won', 'lost']);
  assert.deepEqual(out[0], { ref: { provider: 'hubspot', id: '55' }, accountRef: null, accountName: '', name: 'Big deal', stage: 'appointmentscheduled', status: 'open', closeDate: '2026-11-30', amount: 1250.5, currency: 'EUR', description: 'Brief', url: '' });
  await assert.rejects(client.searchOpportunities({ accountId: 'x' }), e => e.code === 'not_found');
});

test('getOpportunity: GET deals/{id} with properties and the company association', async () => {
  const { f, client } = world(() => deal('closedwon', { associations: { companies: { results: [{ id: '101', type: 'deal_to_company' }] } } }));
  const o = await client.getOpportunity('55');
  const u = new URL(f.calls[0].url);
  assert.equal(u.pathname, '/crm/objects/2026-09/deals/55'); assert.equal(u.searchParams.get('properties'), DEAL_PROPS.join(',')); assert.equal(u.searchParams.get('associations'), 'companies');
  assert.deepEqual(o.accountRef, { provider: 'hubspot', id: '101' }); assert.equal(o.status, 'won');
});

test('429 with Retry-After then success; 401 is auth; the key, the query and the body never appear in errors or logs', async () => {
  let n = 0;
  const { d, client } = world(() => (++n === 1 ? jsonRes({ message: 'x' }, 429, { 'Retry-After': '1' }) : { results: [COMPANY] }));
  assert.equal((await client.searchAccounts('a')).length, 1); assert.deepEqual(d.sleeps, [1000]);
  const w = world(() => jsonRes({ message: 'Confidential Customer HS-KEY-SECRET' }, 401));
  const e = await w.client.searchAccounts('Confidential Customer').catch(x => x);
  assert.equal(e.code, 'auth');
  assertNoLeak(assert, [e, ...w.d.logs], ['HS-KEY-SECRET', 'Confidential', 'api.hubapi.com']);
  const t = world(c => new Promise((_, rej) => c.signal.addEventListener('abort', () => rej(new Error('abort'))))), te = await hubspot.client(ENV, makeDeps(t.f, { timeoutMs: 15 })).searchAccounts('a').catch(x => x);
  assert.equal(te.code, 'timeout');
});

test('addOpportunityNote: refused without CRM_WRITE_ENABLED=1; with it, POST notes with the deal association (type 214 UNVERIFIED)', async () => {
  const { f, client } = world();
  await assert.rejects(client.addOpportunityNote('55', 'hi'), e => e.code === 'forbidden'); assert.equal(f.calls.length, 0);
  const f2 = fakeFetch(() => jsonRes({ id: '900' }, 201)), d2 = makeDeps(f2), w = hubspot.client({ ...ENV, CRM_WRITE_ENABLED: '1' }, d2);
  assert.deepEqual(await w.addOpportunityNote('55', 'a & b\nline2'), { ok: true });
  const c = f2.calls[0];
  assert.equal(c.url, 'https://api.hubapi.com/crm/objects/2026-09/notes'); assert.equal(c.method, 'POST');
  assert.deepEqual(JSON.parse(c.body), { properties: { hs_note_body: 'a &amp; b<br>line2', hs_timestamp: new Date(T0).toISOString() }, associations: [{ to: { id: '55' }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 214 }] }] });
  await assert.rejects(w.addOpportunityNote('abc', 'x'), e => e.code === 'not_found');
});
