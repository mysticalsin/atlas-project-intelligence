// ATL-121: Odoo 19+ JSON-2 adapter against a recorded-shape fake. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import odoo from '../src/connectors/odoo.js';
import { fakeFetch, makeDeps, jsonRes, assertNoLeak } from './connectors-fake.js';

const ENV = { CRM_PROVIDER: 'odoo', ODOO_URL: 'https://acme.odoo.example', ODOO_API_KEY: 'ODOO-KEY-SECRET', ODOO_DATABASE: 'acme' };
const PARTNER = { id: 7, name: 'Acme', website: 'https://acme.example', industry_id: [3, 'Consulting'], country_id: [75, 'France'] };
const lead = (extra = {}) => ({ id: 12, name: 'Big deal', partner_id: [7, 'Acme'], stage_id: [2, 'Proposition'], probability: 40, active: true, date_deadline: '2026-12-31', expected_revenue: 5000, company_currency: [1, 'EUR'], description: '<p>Brief</p>', ...extra });
const PFIELDS = ['id', 'name', 'website', 'industry_id', 'country_id'];
const LFIELDS = ['id', 'name', 'partner_id', 'stage_id', 'probability', 'active', 'date_deadline', 'expected_revenue', 'company_currency', 'description'];
const world = (handler, env = ENV) => {
  const f = fakeFetch(handler || (() => [PARTNER])), d = makeDeps(f);
  return { f, d, client: odoo.client(env, d) };
};

test('identity and needs: URL must be an accepted host, database must be a plain name', () => {
  assert.equal(odoo.id, 'odoo'); assert.deepEqual(odoo.needs(ENV), []); assert.deepEqual(odoo.needs({ ...ENV, ODOO_DATABASE: undefined }), []);
  assert.deepEqual(odoo.needs({}), ['ODOO_URL', 'ODOO_API_KEY']);
  assert.deepEqual(odoo.needs({ ...ENV, ODOO_URL: 'https://127.0.0.1' }), ['ODOO_URL']);
  assert.deepEqual(odoo.needs({ ...ENV, ODOO_DATABASE: 'a b\nc' }), ['ODOO_DATABASE']);
  for (const bad of ['http://acme.odoo.example', 'https://localhost', 'https://10.1.2.3', 'https://[::1]', 'https://u:p@acme.odoo.example', 'https://acme.odoo.example:8069'])
    assert.throws(() => odoo.client({ ...ENV, ODOO_URL: bad }, makeDeps(fakeFetch(() => ({})))), e => e.code === 'host_refused', bad);
});

test('searchAccounts: POST /json/2/res.partner/search_read, bearer key, database header, named arguments, domain as data', async () => {
  const { f, client } = world();
  const out = await client.searchAccounts("O'Brien 100%", { limit: 99 });
  const c = f.calls[0];
  assert.equal(c.url, 'https://acme.odoo.example/json/2/res.partner/search_read'); assert.equal(c.method, 'POST');
  assert.equal(c.headers.authorization, 'bearer ODOO-KEY-SECRET'); assert.equal(c.headers['x-odoo-database'], 'acme'); assert.match(c.headers['content-type'], /application\/json/);
  assert.deepEqual(JSON.parse(c.body), { domain: [['is_company', '=', true], ['name', 'ilike', "O'Brien 100%"]], fields: PFIELDS, limit: 25, order: 'name asc' });
  assert.deepEqual(out, [{ ref: { provider: 'odoo', id: '7' }, name: 'Acme', domain: 'acme.example', industry: 'Consulting', country: 'France', ownerEmail: '', url: 'https://acme.odoo.example/odoo/res.partner/7' }]);
});

test('no database header when ODOO_DATABASE is unset; an empty query has no name clause; false fields become empty', async () => {
  const { f, client } = world(() => [{ id: 8, name: 'Bare', website: false, industry_id: false, country_id: false }], { ...ENV, ODOO_DATABASE: '' });
  const out = await client.searchAccounts('');
  assert.equal(f.calls[0].headers['x-odoo-database'], undefined);
  assert.deepEqual(JSON.parse(f.calls[0].body).domain, [['is_company', '=', true]]); assert.equal(JSON.parse(f.calls[0].body).limit, 10);
  assert.deepEqual([out[0].domain, out[0].industry, out[0].country], ['', '', '']);
});

test('getAccount: res.partner/read with ids; an empty result or a non-numeric id is not_found', async () => {
  const { f, client } = world(() => [PARTNER]);
  assert.equal((await client.getAccount('7')).name, 'Acme');
  assert.equal(f.calls[0].url, 'https://acme.odoo.example/json/2/res.partner/read'); assert.deepEqual(JSON.parse(f.calls[0].body), { ids: [7], fields: PFIELDS });
  await assert.rejects(client.getAccount('7; drop'), e => e.code === 'not_found'); assert.equal(f.calls.length, 1);
  await assert.rejects(world(() => []).client.getAccount('7'), e => e.code === 'not_found');
});

test('searchOpportunities: crm.lead, type opportunity, archived leads included, account filter; won and lost assumptions (UNVERIFIED)', async () => {
  const { f, client } = world(() => [lead(), lead({ id: 13, probability: 100 }), lead({ id: 14, probability: 0, active: false })]);
  const out = await client.searchOpportunities({ q: 'big', accountId: '7', limit: 3 });
  const c = f.calls[0];
  assert.equal(c.url, 'https://acme.odoo.example/json/2/crm.lead/search_read');
  assert.deepEqual(JSON.parse(c.body), { domain: [['type', '=', 'opportunity'], ['active', 'in', [true, false]], ['name', 'ilike', 'big'], ['partner_id', '=', 7]], fields: LFIELDS, limit: 3, order: 'id desc' });
  assert.deepEqual(out.map(o => o.status), ['open', 'won', 'lost']);
  assert.deepEqual(out[0], { ref: { provider: 'odoo', id: '12' }, accountRef: { provider: 'odoo', id: '7' }, accountName: 'Acme', name: 'Big deal', stage: 'Proposition', status: 'open', closeDate: '2026-12-31', amount: 5000, currency: 'EUR', description: 'Brief', url: 'https://acme.odoo.example/odoo/crm.lead/12' });
  await assert.rejects(client.searchOpportunities({ accountId: 'x' }), e => e.code === 'not_found');
});

test('getOpportunity: crm.lead/read; a lead without a partner has no accountRef', async () => {
  const { f, client } = world(() => [lead({ partner_id: false, description: false })]);
  const o = await client.getOpportunity('12');
  assert.equal(f.calls[0].url, 'https://acme.odoo.example/json/2/crm.lead/read'); assert.deepEqual(JSON.parse(f.calls[0].body), { ids: [12], fields: LFIELDS });
  assert.equal(o.accountRef, null); assert.equal(o.description, '');
});

test('429 with Retry-After then success; 401 is auth; the key, the query and the body never appear in errors or logs', async () => {
  let n = 0;
  const { d, client } = world(() => (++n === 1 ? jsonRes({ message: 'x' }, 429, { 'Retry-After': '1' }) : [PARTNER]));
  assert.equal((await client.searchAccounts('a')).length, 1); assert.deepEqual(d.sleeps, [1000]);
  const w = world(() => jsonRes({ name: 'odoo.exceptions.AccessDenied', message: 'Confidential Customer ODOO-KEY-SECRET' }, 401));
  const e = await w.client.searchAccounts('Confidential Customer').catch(x => x);
  assert.equal(e.code, 'auth');
  assertNoLeak(assert, [e, ...w.d.logs], ['ODOO-KEY-SECRET', 'Confidential', 'acme.odoo.example']);
  const t = world(c => new Promise((_, rej) => c.signal.addEventListener('abort', () => rej(new Error('abort'))))), te = await odoo.client(ENV, makeDeps(t.f, { timeoutMs: 15 })).searchAccounts('a').catch(x => x);
  assert.equal(te.code, 'timeout');
  assert.equal((await world(() => ({ not: 'an array' })).client.searchAccounts('a').catch(x => x)).code, 'bad_response');
});

test('addOpportunityNote: refused without CRM_WRITE_ENABLED=1; with it, message_post on crm.lead with ids and named arguments', async () => {
  const { f, client } = world();
  await assert.rejects(client.addOpportunityNote('12', 'hi'), e => e.code === 'forbidden'); assert.equal(f.calls.length, 0);
  const f2 = fakeFetch(() => 99), w = odoo.client({ ...ENV, CRM_WRITE_ENABLED: '1' }, makeDeps(f2));
  assert.deepEqual(await w.addOpportunityNote('12', 'a & b\nline2'), { ok: true });
  assert.equal(f2.calls[0].url, 'https://acme.odoo.example/json/2/crm.lead/message_post');
  assert.deepEqual(JSON.parse(f2.calls[0].body), { ids: [12], body: 'a &amp; b<br>line2', message_type: 'comment', subtype_xmlid: 'mail.mt_note' });
  await assert.rejects(w.addOpportunityNote('abc', 'x'), e => e.code === 'not_found');
});
