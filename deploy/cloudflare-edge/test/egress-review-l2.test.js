// ATL-15 review fix L2: a refusal by an operator switch or a breaker is its own code, not an upstream failure or an HTTP error.
import test from 'node:test';
import assert from 'node:assert/strict';
import { METRIC_CODES } from '../src/rating.js';
import { connectorFetch, ConnectorError } from '../src/connectors/http.js';
import { noteMayBeStored } from '../src/connectors/routes.js';
import { graphClient } from '../src/graph.js';
import { fakeFetch, makeDeps } from './connectors-fake.js';

test('the rating metric has a code for a switched-off fallback, distinct from every other', () => {
  const c = METRIC_CODES.fallback;
  assert.ok(c.switched_off > 0);
  assert.equal(new Set(Object.values(c)).size, Object.keys(c).length);
});

test('CRM and Graph: a switched-off target is code switched_off, never upstream; nothing was sent so a note write is not "maybe stored"', async () => {
  const f = fakeFetch(() => ({})), d = makeDeps(f, { env: { ATLAS_EGRESS_OFF: 'crm' } });
  const e = await connectorFetch(d, { provider: 'hubspot', op: 'notes.write', url: 'https://api.hubapi.com/x', init: { method: 'POST' } }).catch(x => x);
  assert.ok(e instanceof ConnectorError); assert.equal(e.code, 'switched_off'); assert.equal(f.calls.length, 0);
  assert.equal(noteMayBeStored(e), false);
  const GRAPH = { DIRECTORY_SOURCE: 'graph', GRAPH_TENANT: '11111111-1111-4111-8111-111111111111', GRAPH_CLIENT_ID: 'c', GRAPH_CLIENT_SECRET: 's', ENTRA_TENANTS: '11111111-1111-4111-8111-111111111111' };
  const g = await graphClient({ ...GRAPH, ATLAS_EGRESS_OFF: 'graph' }, makeDeps(fakeFetch(() => ({})))).getUser('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa').catch(x => x);
  assert.equal(g.code, 'switched_off');
  const a = await connectorFetch(makeDeps(fakeFetch(() => ({})), { env: { ATLAS_AI_OFF: '1', ATLAS_EGRESS_OFF: 'hubspot' } }), { provider: 'hubspot', op: 'search', url: 'https://api.hubapi.com/x', init: {} }).catch(x => x);
  assert.equal(a.code, 'switched_off');
});
