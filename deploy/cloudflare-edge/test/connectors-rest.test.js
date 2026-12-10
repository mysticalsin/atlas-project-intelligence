// ATL-121: generic read-only REST adapter driven by an admin-supplied field map. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import rest from '../src/connectors/rest.js';
import { fakeFetch, makeDeps, jsonRes, assertNoLeak } from './connectors-fake.js';

const MAP = { accounts: { root: 'data.items', id: 'uid', name: 'title', domain: 'site', country: 'loc.country' }, opportunities: { root: 'data.items', id: 'uid', name: 'title', accountId: 'org.uid', stage: 'phase', status: 'state', closeDate: 'due', amount: 'value.amount', currency: 'value.cur' } };
const ENV = { CRM_PROVIDER: 'rest', CRM_REST_BASE: 'https://crm.acme.example/api', CRM_REST_ACCOUNTS_PATH: '/accounts', CRM_REST_OPPORTUNITIES_PATH: '/deals', CRM_REST_TOKEN: 'REST-TOKEN-SECRET', CRM_REST_FIELD_MAP: JSON.stringify(MAP) };
const world = (handler, env = ENV) => { const f = fakeFetch(handler || (() => ({ data: { items: [{ uid: 'u-1', title: 'Acme', site: 'https://acme.example', loc: { country: 'FR' }, secret: 'drop me' }] } }))), d = makeDeps(f); return { f, d, client: rest.client(env, d) }; };

test('identity and needs: names of missing or invalid settings; the opportunities path is optional', () => {
  assert.equal(rest.id, 'rest'); assert.deepEqual(rest.needs(ENV), []);
  assert.deepEqual(rest.needs({}), ['CRM_REST_BASE', 'CRM_REST_ACCOUNTS_PATH', 'CRM_REST_TOKEN', 'CRM_REST_FIELD_MAP']);
  assert.deepEqual(rest.needs({ ...ENV, CRM_REST_OPPORTUNITIES_PATH: undefined }), []);
  assert.deepEqual(rest.needs({ ...ENV, CRM_REST_BASE: 'https://10.0.0.1/api' }), ['CRM_REST_BASE']);
  assert.deepEqual(rest.needs({ ...ENV, CRM_REST_ACCOUNTS_PATH: 'accounts' }), ['CRM_REST_ACCOUNTS_PATH']);
  assert.deepEqual(rest.needs({ ...ENV, CRM_REST_ACCOUNTS_PATH: '/a/../b' }), ['CRM_REST_ACCOUNTS_PATH']);
  assert.deepEqual(rest.needs({ ...ENV, CRM_REST_AUTH_HEADER: 'Host' }), ['CRM_REST_AUTH_HEADER']);
  assert.deepEqual(rest.needs({ ...ENV, CRM_REST_AUTH_HEADER: 'bad header' }), ['CRM_REST_AUTH_HEADER']);
});

test('field map is validated: JSON, known keys, dotted paths only, required fields, no prototype segments', () => {
  const bad = m => rest.needs({ ...ENV, CRM_REST_FIELD_MAP: typeof m === 'string' ? m : JSON.stringify(m) });
  assert.deepEqual(bad('not json'), ['CRM_REST_FIELD_MAP']);
  assert.deepEqual(bad([]), ['CRM_REST_FIELD_MAP']);
  assert.deepEqual(bad({ accounts: { id: 'uid' } }), ['CRM_REST_FIELD_MAP'], 'name is required');
  assert.deepEqual(bad({ ...MAP, accounts: { ...MAP.accounts, surprise: 'x' } }), ['CRM_REST_FIELD_MAP'], 'unknown key');
  assert.deepEqual(bad({ ...MAP, accounts: { ...MAP.accounts, name: 'a[0].b' } }), ['CRM_REST_FIELD_MAP'], 'dotted paths only');
  assert.deepEqual(bad({ ...MAP, accounts: { ...MAP.accounts, name: 'a.__proto__.b' } }), ['CRM_REST_FIELD_MAP']);
  assert.deepEqual(bad({ ...MAP, accounts: { ...MAP.accounts, name: 'constructor' } }), ['CRM_REST_FIELD_MAP']);
  assert.deepEqual(bad({ ...MAP, accounts: { ...MAP.accounts, name: 1 } }), ['CRM_REST_FIELD_MAP']);
  assert.deepEqual(bad({ ...MAP, opportunities: { id: 'uid' } }), ['CRM_REST_FIELD_MAP'], 'opportunity name is required when a path is set');
  assert.deepEqual(rest.needs({ ...ENV, CRM_REST_OPPORTUNITIES_PATH: undefined, CRM_REST_FIELD_MAP: JSON.stringify({ accounts: MAP.accounts }) }), []);
  assert.throws(() => rest.client({ ...ENV, CRM_REST_BASE: 'http://crm.acme.example' }, makeDeps(fakeFetch(() => ({})))), e => e.code === 'host_refused');
  assert.throws(() => rest.client({ ...ENV, CRM_REST_FIELD_MAP: '{}' }, makeDeps(fakeFetch(() => ({})))), e => e.code === 'not_configured');
});

test('searchAccounts: GET base+path with q and limit, bearer token, items read through the field map, unknown fields dropped', async () => {
  const { f, client } = world();
  const out = await client.searchAccounts("O'Brien 100%", { limit: 99 });
  const c = f.calls[0], u = new URL(c.url);
  assert.equal(c.method, 'GET'); assert.equal(u.origin + u.pathname, 'https://crm.acme.example/api/accounts');
  assert.equal(u.searchParams.get('q'), "O'Brien 100%"); assert.equal(u.searchParams.get('limit'), '25'); assert.ok(c.url.includes('%25'));
  assert.equal(c.headers.authorization, 'Bearer REST-TOKEN-SECRET');
  assert.deepEqual(out, [{ ref: { provider: 'rest', id: 'u-1' }, name: 'Acme', domain: 'acme.example', industry: '', country: 'FR', ownerEmail: '', url: '' }]);
  assert.equal(JSON.stringify(out).includes('drop me'), false);
});

test('a custom auth header carries the raw token; Authorization is not sent then', async () => {
  const { f, client } = world(null, { ...ENV, CRM_REST_AUTH_HEADER: 'X-Api-Key' });
  await client.searchAccounts('');
  assert.equal(f.calls[0].headers['x-api-key'], 'REST-TOKEN-SECRET'); assert.equal(f.calls[0].headers.authorization, undefined);
  assert.equal(new URL(f.calls[0].url).searchParams.has('q'), false, 'no q for an empty query');
});

test('getAccount: GET path/id (id restricted), the record read through the map; not_found for a bad id', async () => {
  const { f, client } = world(() => ({ uid: 'u-1', title: 'Acme' }));
  assert.equal((await client.getAccount('u-1')).name, 'Acme');
  assert.equal(f.calls[0].url, 'https://crm.acme.example/api/accounts/u-1');
  await assert.rejects(client.getAccount('../x'), e => e.code === 'not_found'); assert.equal(f.calls.length, 1);
});

test('searchOpportunities and getOpportunity: mapped fields, status words, account filter', async () => {
  const items = [{ uid: 'o-1', title: 'D1', org: { uid: 'u-1' }, phase: 'Proposal', state: 'Open', due: '2026-12-31T00:00:00Z', value: { amount: 10, cur: 'EUR' } }, { uid: 'o-2', title: 'D2', state: 'Closed Won' }, { uid: 'o-3', title: 'D3', state: 'LOST' }, { uid: 'o-4', title: 'D4', state: 'whatever' }];
  const { f, client } = world(() => ({ data: { items } }));
  const out = await client.searchOpportunities({ q: 'D', accountId: 'u-1', limit: 3 });
  const u = new URL(f.calls[0].url);
  assert.equal(u.pathname, '/api/deals'); assert.deepEqual([u.searchParams.get('q'), u.searchParams.get('accountId'), u.searchParams.get('limit')], ['D', 'u-1', '3']);
  assert.deepEqual(out.map(o => o.status), ['open', 'won', 'lost'], 'limit applied to the result too');
  assert.deepEqual(out[0], { ref: { provider: 'rest', id: 'o-1' }, accountRef: { provider: 'rest', id: 'u-1' }, accountName: '', name: 'D1', stage: 'Proposal', status: 'open', closeDate: '2026-12-31', amount: 10, currency: 'EUR', description: '', url: '' });
  assert.equal((await world(() => items[1]).client.getOpportunity('o-2')).status, 'won');
  assert.equal((await world(() => ({ data: { items: [{ uid: 'o-4', title: 'D4', state: 'x' }] } })).client.searchOpportunities({})).length, 1);
  await assert.rejects(client.searchOpportunities({ accountId: '../x' }), e => e.code === 'not_found');
});

test('a body that is not the mapped shape is bad_response; 401 is auth; 429 is retried; nothing secret leaks', async () => {
  assert.equal((await world(() => ({ data: { nope: 1 } })).client.searchAccounts('a').catch(x => x)).code, 'bad_response');
  let n = 0;
  const w = world(() => (++n === 1 ? jsonRes({}, 429, { 'Retry-After': '1' }) : { data: { items: [] } }));
  assert.deepEqual(await w.client.searchAccounts('a'), []); assert.deepEqual(w.d.sleeps, [1000]);
  const x = world(() => jsonRes({ error: 'Confidential Customer REST-TOKEN-SECRET' }, 401)), e = await x.client.searchAccounts('Confidential Customer').catch(y => y);
  assert.equal(e.code, 'auth'); assertNoLeak(assert, [e, ...x.d.logs], ['REST-TOKEN-SECRET', 'Confidential', 'crm.acme.example']);
});

test('read only: a note is forbidden even with CRM_WRITE_ENABLED=1, and no request is made', async () => {
  const { f, client } = world(null, { ...ENV, CRM_WRITE_ENABLED: '1' });
  await assert.rejects(client.addOpportunityNote('o-1', 'x'), e => e.code === 'forbidden'); assert.equal(f.calls.length, 0);
});
