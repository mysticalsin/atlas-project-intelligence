// ATL-120: the normalised Account and Opportunity. Strings bounded and trimmed, unknown fields dropped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { normaliseAccount, normaliseOpportunity, clampLimit } from '../src/connectors/model.js';

test('Account: only the model fields survive, strings are trimmed and bounded, a domain is a bare host', () => {
  const a = normaliseAccount('hubspot', { id: 101, name: '  Acme   Corp  ', domain: 'https://WWW.Acme.example/about', industry: 'x'.repeat(500), country: 'FR', ownerEmail: ' Owner@Mantu.Example ', url: 'http://insecure.example', secretField: 'drop me' });
  assert.deepEqual(Object.keys(a), ['ref', 'name', 'domain', 'industry', 'country', 'ownerEmail', 'url']);
  assert.deepEqual(a.ref, { provider: 'hubspot', id: '101' });
  assert.equal(a.name, 'Acme Corp'); assert.equal(a.domain, 'acme.example'); assert.equal(a.industry.length, 100);
  assert.equal(a.ownerEmail, 'owner@mantu.example'); assert.equal(a.url, '', 'only an https url is kept');
  assert.equal(JSON.stringify(a).includes('drop me'), false);
});

test('Account: no id or no name is no account; a name is capped at 200 characters', () => {
  assert.equal(normaliseAccount('odoo', { name: 'No id' }), null);
  assert.equal(normaliseAccount('odoo', { id: 3, name: '   ' }), null);
  assert.equal(normaliseAccount('odoo', null), null);
  assert.equal(normaliseAccount('odoo', { id: 3, name: 'n'.repeat(900) }).name.length, 200);
  assert.equal(normaliseAccount('odoo', { id: 'i'.repeat(900), name: 'n' }).ref.id.length, 128);
});

test('Opportunity: status is open, won or lost; date, amount and currency are checked', () => {
  const o = normaliseOpportunity('salesforce', { id: '006x', accountRef: '001y', name: 'Deal', stage: 'Negotiation', status: 'won', closeDate: '2026-11-30T00:00:00Z', amount: '1250.50', currency: 'eur', description: 'd'.repeat(5000), url: 'https://x.example/o', extra: 1 });
  assert.deepEqual(Object.keys(o), ['ref', 'accountRef', 'accountName', 'name', 'stage', 'status', 'closeDate', 'amount', 'currency', 'description', 'url']);
  assert.deepEqual(o.ref, { provider: 'salesforce', id: '006x' }); assert.deepEqual(o.accountRef, { provider: 'salesforce', id: '001y' });
  assert.equal(o.status, 'won'); assert.equal(o.closeDate, '2026-11-30'); assert.equal(o.amount, 1250.5); assert.equal(o.currency, 'EUR'); assert.equal(o.description.length, 2000);
  const bad = normaliseOpportunity('salesforce', { id: '1', name: 'n', status: 'pending', closeDate: 'soon', amount: 'lots', currency: 'euro', accountRef: '' });
  assert.equal(bad.status, 'open'); assert.equal(bad.closeDate, ''); assert.equal(bad.amount, null); assert.equal(bad.currency, ''); assert.equal(bad.accountRef, null);
  assert.equal(normaliseOpportunity('x', { id: '1' }), null);
});

test('clampLimit: default 10, maximum 25, junk falls back to the default', () => {
  assert.deepEqual([undefined, 0, -3, 'abc', 5, 5.9, 25, 26, 999].map(clampLimit), [10, 10, 10, 10, 5, 5, 25, 25, 25]);
});
