// ATL-124a: RFC 9728 protected resource metadata.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleOAuthMetadata } from '../src/oauth-metadata.js';
import { req, ENV, ORIGIN, TID, TID2, CLIENT } from './api-helpers.js';

const PATH = '/.well-known/oauth-protected-resource';

test('other paths are not handled', async () => { assert.equal(await handleOAuthMetadata(req('/api/v1/stories'), { env: ENV }), null); });

test('returns resource, one Entra authorization server per tenant, scopes and header bearer', async () => {
  const res = await handleOAuthMetadata(req(PATH), { env: { ...ENV, ENTRA_TENANTS: `${TID}, ${TID2.toUpperCase()}` } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^application\/json/);
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  assert.deepEqual(await res.json(), {
    resource: ORIGIN,
    authorization_servers: [`https://login.microsoftonline.com/${TID}/v2.0`, `https://login.microsoftonline.com/${TID2}/v2.0`],
    scopes_supported: [`api://${CLIENT}/Atlas.Read`],
    bearer_methods_supported: ['header'],
  });
});

test('scope name follows ATLAS_API_SCOPE; ENTRA_MCP_AUTHORITY overrides the authority list (https only)', async () => {
  const a = await (await handleOAuthMetadata(req(PATH), { env: { ...ENV, ATLAS_API_SCOPE: 'Custom.Scope' } })).json();
  assert.deepEqual(a.scopes_supported, [`api://${CLIENT}/Custom.Scope`]);
  const b = await (await handleOAuthMetadata(req(PATH), { env: { ...ENV, ENTRA_MCP_AUTHORITY: 'https://auth.example.test/oauth21/a, https://auth.example.test/oauth21/b' } })).json();
  assert.deepEqual(b.authorization_servers, ['https://auth.example.test/oauth21/a', 'https://auth.example.test/oauth21/b']);
  const c = await handleOAuthMetadata(req(PATH), { env: { ...ENV, ENTRA_MCP_AUTHORITY: 'http://insecure.test' } });
  assert.equal(c.status, 503);
});

test('missing ENTRA_CLIENT_ID or tenants: 503 not_configured, nothing guessed', async () => {
  for (const env of [{ ...ENV, ENTRA_CLIENT_ID: '' }, { ...ENV, ENTRA_TENANTS: '' }, { ...ENV, ENTRA_TENANTS: 'not-a-guid' }]) {
    const res = await handleOAuthMetadata(req(PATH), { env });
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: 'not_configured' });
  }
});

test('resource uses ORIGIN when set, the request origin otherwise; non-GET is 405', async () => {
  const noOrigin = await (await handleOAuthMetadata(new Request('https://other.test' + PATH), { env: { ...ENV, ORIGIN: undefined } })).json();
  assert.equal(noOrigin.resource, 'https://other.test');
  assert.equal((await handleOAuthMetadata(req(PATH, { method: 'POST', body: {} }), { env: ENV })).status, 405);
});
