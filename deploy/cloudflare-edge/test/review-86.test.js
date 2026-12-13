// Review of Cursor #86: the capitalised production spelling must also hold for tenant enforcement,
// and the demo-switch refusal must cover the SCIM route, which is dispatched outside /api/.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveTenantEnforcement } from '../src/authz.js';
import { handle } from '../src/app.js';

test('Production in any letter case keeps tenant enforcement on, whatever the header says', () => {
  for (const mode of ['Production', 'PRODUCTION', 'production']) {
    assert.equal(resolveTenantEnforcement({ DATA_MODE: mode, ATLAS_TENANT_ISOLATION: 'local-synthetic' }, '1'), true, mode);
    assert.equal(resolveTenantEnforcement({ DATA_MODE: mode, ATLAS_TENANT_ISOLATION: 'local-synthetic' }, '0'), true, mode);
  }
  assert.equal(resolveTenantEnforcement({ ATLAS_TENANT_ISOLATION: 'local-synthetic' }, '1'), false);
});

test('a production deployment carrying the demo switch refuses SCIM as well as /api/', async () => {
  const env = { ORIGIN: 'https://atlas.test', CSRF_SECRET: 's', LOG_SALT: 'x', DATA_MODE: 'Production', ATLAS_TENANT_ISOLATION: 'local-synthetic', SCIM_ENABLED: '1', SCIM_TOKEN: 'scim-test-token-0123456789-abcdefghijklmnop-not-real' };
  const res = await handle(new Request('https://atlas.test/scim/v2/Users', { headers: { authorization: 'Bearer ' + env.SCIM_TOKEN } }), env, '');
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /local-synthetic/);
});
