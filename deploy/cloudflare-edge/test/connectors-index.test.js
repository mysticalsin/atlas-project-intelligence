// ATL-120: the provider registry, the status shape and the one-provider rule.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PROVIDERS, crmStatus, crmClient } from '../src/connectors/index.js';
import { fakeFetch, makeDeps } from './connectors-fake.js';

const FULL = {
  dynamics: { DYNAMICS_URL: 'https://contoso.crm4.dynamics.com', DYNAMICS_TENANT_ID: '11111111-2222-3333-4444-555555555555', DYNAMICS_CLIENT_ID: 'cid', DYNAMICS_CLIENT_SECRET: 'SECRET-VALUE-1' },
  salesforce: { SALESFORCE_DOMAIN: 'contoso.my.salesforce.com', SALESFORCE_CLIENT_ID: 'cid', SALESFORCE_CLIENT_SECRET: 'SECRET-VALUE-2' },
  hubspot: { HUBSPOT_SERVICE_KEY: 'SECRET-VALUE-3' },
  odoo: { ODOO_URL: 'https://acme.odoo.example', ODOO_API_KEY: 'SECRET-VALUE-4' },
  rest: { CRM_REST_BASE: 'https://crm.acme.example', CRM_REST_ACCOUNTS_PATH: '/accounts', CRM_REST_OPPORTUNITIES_PATH: '/deals', CRM_REST_TOKEN: 'SECRET-VALUE-5', CRM_REST_FIELD_MAP: JSON.stringify({ accounts: { id: 'id', name: 'name' }, opportunities: { id: 'id', name: 'name' } }) },
};
const envOf = (id, extra = {}) => ({ CRM_PROVIDER: id, ...FULL[id], ...extra });
const REQUIRED = { dynamics: ['DYNAMICS_URL', 'DYNAMICS_TENANT_ID', 'DYNAMICS_CLIENT_ID', 'DYNAMICS_CLIENT_SECRET'], salesforce: ['SALESFORCE_DOMAIN', 'SALESFORCE_CLIENT_ID', 'SALESFORCE_CLIENT_SECRET'], hubspot: ['HUBSPOT_SERVICE_KEY'], odoo: ['ODOO_URL', 'ODOO_API_KEY'], rest: ['CRM_REST_BASE', 'CRM_REST_ACCOUNTS_PATH', 'CRM_REST_TOKEN', 'CRM_REST_FIELD_MAP'] };

test('registry: five providers, each {id, label, needs, client}', () => {
  assert.deepEqual(Object.keys(PROVIDERS).sort(), ['dynamics', 'hubspot', 'odoo', 'rest', 'salesforce']);
  for (const [id, p] of Object.entries(PROVIDERS)) { assert.equal(p.id, id); assert.equal(typeof p.label, 'string'); assert.equal(typeof p.needs, 'function'); assert.equal(typeof p.client, 'function'); }
});

test('off when CRM_PROVIDER is unset or blank', () => {
  for (const env of [{}, { CRM_PROVIDER: '' }, { CRM_PROVIDER: '  ' }, undefined])
    assert.deepEqual(crmStatus(env), { provider: '', status: 'off', reason: 'CRM_PROVIDER is not set.', needs: [], capabilities: [] });
});

test('an unknown provider is BLOCKED_EXTERNAL and names CRM_PROVIDER; the value is not echoed unbounded', () => {
  const s = crmStatus({ CRM_PROVIDER: 'zoho' + 'x'.repeat(200) });
  assert.equal(s.status, 'BLOCKED_EXTERNAL'); assert.deepEqual(s.needs, ['CRM_PROVIDER']); assert.deepEqual(s.capabilities, []); assert.match(s.reason, /dynamics, salesforce, hubspot, odoo, rest/);
  assert.ok(JSON.stringify(s).length < 400);
});

test('BLOCKED_EXTERNAL lists exactly the missing setting and secret names, for every provider', () => {
  for (const id of Object.keys(PROVIDERS)) {
    const s = crmStatus({ CRM_PROVIDER: id });
    assert.equal(s.provider, id); assert.equal(s.status, 'BLOCKED_EXTERNAL'); assert.deepEqual(s.needs, REQUIRED[id]); assert.deepEqual(s.capabilities, []);
    assert.match(s.reason, new RegExp(REQUIRED[id][0]));
    const first = REQUIRED[id][0], partial = crmStatus(envOf(id, { [first]: undefined }));
    assert.deepEqual(partial.needs, [first]); assert.equal(partial.status, 'BLOCKED_EXTERNAL');
  }
});

test('a setting that is present but not accepted (a host outside the allow-list) is named too', () => {
  const s = crmStatus(envOf('dynamics', { DYNAMICS_URL: 'https://evil.example' }));
  assert.equal(s.status, 'BLOCKED_EXTERNAL'); assert.deepEqual(s.needs, ['DYNAMICS_URL']);
  assert.equal(crmStatus(envOf('odoo', { ODOO_URL: 'https://localhost' })).status, 'BLOCKED_EXTERNAL');
});

test('on, with read capabilities only by default; notes.write only when CRM_WRITE_ENABLED is 1 and the provider can write', () => {
  for (const id of ['dynamics', 'salesforce', 'hubspot', 'odoo']) {
    assert.deepEqual(crmStatus(envOf(id)), { provider: id, status: 'on', reason: '', needs: [], capabilities: ['accounts.read', 'opportunities.read'] }, id);
    assert.deepEqual(crmStatus(envOf(id, { CRM_WRITE_ENABLED: '1' })).capabilities, ['accounts.read', 'opportunities.read', 'notes.write'], id);
    assert.deepEqual(crmStatus(envOf(id, { CRM_WRITE_ENABLED: 'true' })).capabilities, ['accounts.read', 'opportunities.read'], id);
  }
  assert.deepEqual(crmStatus(envOf('rest', { CRM_WRITE_ENABLED: '1' })).capabilities, ['accounts.read', 'opportunities.read'], 'generic REST never writes');
  assert.deepEqual(crmStatus(envOf('rest', { CRM_REST_OPPORTUNITIES_PATH: undefined })).capabilities, ['accounts.read']);
});

test('the provider name is trimmed and case-insensitive', () => {
  assert.equal(crmStatus(envOf('hubspot', { CRM_PROVIDER: '  HubSpot ' })).provider, 'hubspot');
});

test('one provider per deployment, no fallback: a configured second provider is ignored', () => {
  const env = { CRM_PROVIDER: 'dynamics', ...FULL.salesforce, ...FULL.hubspot };
  const s = crmStatus(env);
  assert.equal(s.provider, 'dynamics'); assert.equal(s.status, 'BLOCKED_EXTERNAL'); assert.deepEqual(s.needs, REQUIRED.dynamics);
  assert.throws(() => crmClient(env, makeDeps(fakeFetch(() => ({})))), e => e.code === 'not_configured' && e.provider === 'dynamics');
});

test('status never carries a secret value', () => {
  for (const id of Object.keys(PROVIDERS)) assert.equal(/SECRET-VALUE/.test(JSON.stringify(crmStatus(envOf(id, { CRM_WRITE_ENABLED: '1' })))), false);
  assert.equal(/SECRET-VALUE/.test(JSON.stringify(crmStatus(envOf('hubspot', { CRM_PROVIDER: 'zzz' })))), false);
});

test('crmClient: not_configured (with the needs list as names) when off or blocked; the selected adapter client when on', () => {
  const deps = makeDeps(fakeFetch(() => ({})));
  assert.throws(() => crmClient({}, deps), e => e.code === 'not_configured' && Array.isArray(e.needs) && e.needs.length === 0);
  assert.throws(() => crmClient({ CRM_PROVIDER: 'odoo' }, deps), e => e.code === 'not_configured' && e.needs.join() === 'ODOO_URL,ODOO_API_KEY' && !/odoo\.example/.test(e.message));
  for (const id of Object.keys(PROVIDERS)) {
    const c = crmClient(envOf(id), deps);
    for (const m of ['searchAccounts', 'getAccount', 'searchOpportunities', 'getOpportunity', 'addOpportunityNote']) assert.equal(typeof c[m], 'function', id + '.' + m);
  }
});
