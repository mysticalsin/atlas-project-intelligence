// ATL-122: every adapter's normalised opportunity carries accountName when the CRM returns it cheaply, and every adapter
// exposes validId (the id check a bid's opportunityRef must pass). Recorded-shape fakes, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import dynamics from '../src/connectors/dynamics.js';
import salesforce from '../src/connectors/salesforce.js';
import hubspot from '../src/connectors/hubspot.js';
import odoo from '../src/connectors/odoo.js';
import rest from '../src/connectors/rest.js';
import { fakeFetch, makeDeps } from './connectors-fake.js';

const DYN = { CRM_PROVIDER: 'dynamics', DYNAMICS_URL: 'https://contoso.crm4.dynamics.com', DYNAMICS_TENANT_ID: '11111111-2222-3333-4444-555555555555', DYNAMICS_CLIENT_ID: 'c', DYNAMICS_CLIENT_SECRET: 's' };
const SF = { CRM_PROVIDER: 'salesforce', SALESFORCE_DOMAIN: 'contoso.my.salesforce.com', SALESFORCE_CLIENT_ID: 'c', SALESFORCE_CLIENT_SECRET: 's' };
const ODOO = { CRM_PROVIDER: 'odoo', ODOO_URL: 'https://acme.odoo.example', ODOO_API_KEY: 'k' };
const REST_MAP = { accounts: { id: 'uid', name: 'title' }, opportunities: { id: 'uid', name: 'title', accountName: 'org.name' } };
const RESTENV = { CRM_PROVIDER: 'rest', CRM_REST_BASE: 'https://crm.acme.example/api', CRM_REST_ACCOUNTS_PATH: '/accounts', CRM_REST_OPPORTUNITIES_PATH: '/deals', CRM_REST_TOKEN: 't', CRM_REST_FIELD_MAP: JSON.stringify(REST_MAP) };
const GUID = 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee';

test('Dynamics: the opportunity read expands the parent account name and normalises it', async () => {
  const f = fakeFetch(c => (c.url.includes('oauth2') ? { access_token: 'T', expires_in: 3599 } : { value: [{ opportunityid: GUID, name: 'Deal', statecode: 0, parentaccountid: { name: 'Acme SA' } }] }));
  const [o] = await dynamics.client(DYN, makeDeps(f)).searchOpportunities({ q: 'd' });
  assert.equal(o.accountName, 'Acme SA');
  const q = new URL(f.calls.at(-1).url).searchParams.get('$expand');
  assert.match(q, /parentaccountid\(\$select=name\)/); assert.match(q, /transactioncurrencyid\(\$select=isocurrencycode\)/);
});

test('Salesforce: Account.Name is selected and normalised', async () => {
  const f = fakeFetch(c => (c.url.includes('oauth2') ? { access_token: 'T' } : { records: [{ Id: '006000000000001AAA', Name: 'Deal', AccountId: '001000000000001AAA', Account: { Name: 'Acme Inc' }, StageName: 'x', IsClosed: false, IsWon: false }] }));
  const o = await salesforce.client(SF, makeDeps(f)).getOpportunity('006000000000001AAA');
  assert.equal(o.accountName, 'Acme Inc');
  assert.match(new URL(f.calls.at(-1).url).searchParams.get('q'), /Account\.Name/);
});

test('HubSpot: no association read, so accountName is omitted (empty)', async () => {
  const f = fakeFetch(() => ({ results: [{ id: '55', properties: { dealname: 'Deal', dealstage: 'x' } }] }));
  const [o] = await hubspot.client({ CRM_PROVIDER: 'hubspot', HUBSPOT_SERVICE_KEY: 'k' }, makeDeps(f)).searchOpportunities({});
  assert.equal(o.accountName, '');
});

test('Odoo: partner_id display name is the account name; a missing partner is empty', async () => {
  let row = { id: 12, name: 'Deal', partner_id: [7, 'Acme SARL'], active: true, probability: 10 };
  const f = fakeFetch(() => [row]), client = odoo.client(ODOO, makeDeps(f));
  assert.equal((await client.getOpportunity('12')).accountName, 'Acme SARL');
  row = { ...row, partner_id: false };
  assert.equal((await client.getOpportunity('12')).accountName, '');
});

test('REST: accountName passes through the admin field map, bounded; absent when unmapped', async () => {
  const f = fakeFetch(() => ({ uid: 'u1', title: 'Deal', org: { name: 'A'.repeat(500) } }));
  assert.equal((await rest.client(RESTENV, makeDeps(f)).getOpportunity('u1')).accountName.length, 200);
  const plain = { ...RESTENV, CRM_REST_FIELD_MAP: JSON.stringify({ accounts: REST_MAP.accounts, opportunities: { id: 'uid', name: 'title' } }) };
  assert.equal((await rest.client(plain, makeDeps(fakeFetch(() => ({ uid: 'u1', title: 'Deal' })))).getOpportunity('u1')).accountName, '');
});

test('validId: each adapter accepts exactly the ids its getOpportunity accepts', () => {
  assert.equal(dynamics.validId(GUID), true); assert.equal(dynamics.validId('12'), false); assert.equal(dynamics.validId(GUID + "' or 1 eq 1"), false);
  assert.equal(salesforce.validId('006000000000001AAA'), true); assert.equal(salesforce.validId("0' OR '1"), false); assert.equal(salesforce.validId('short'), false);
  assert.equal(hubspot.validId('55'), true); assert.equal(hubspot.validId('5a'), false); assert.equal(hubspot.validId(55), true);
  assert.equal(odoo.validId('12'), true); assert.equal(odoo.validId('12; drop'), false);
  assert.equal(rest.validId('u-1.x:y'), true); assert.equal(rest.validId('../x'), false); assert.equal(rest.validId('..'), false); assert.equal(rest.validId(''), false);
  for (const p of [dynamics, salesforce, hubspot, odoo, rest]) for (const bad of [undefined, null, {}, [], '', 'a b']) assert.equal(p.validId(bad), false);
});
