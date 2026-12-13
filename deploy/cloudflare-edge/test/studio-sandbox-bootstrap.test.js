// ATL-68 step 6: the bootstrap tells the page it may open a Studio sandbox interview, for a verified admin only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { session, ENV } from './security-harness.js';

const env = { ...ENV, DATA_MODE: undefined, ATLAS_ADMIN_ROLES: 'ATLAS.Admin', ATLAS_REVIEWER_ROLES: 'ATLAS.Reviewer', ATLAS_PRESALES_ROLES: 'ATLAS.Presales', EXTERNAL_EMAILS: 'ext@example.com' };
const boot = async claims => (await (await (await session(env, claims)).go('/api/bootstrap', {}, env)).json());

test('ATL-68: studioSandbox is true for a verified admin and absent for everyone else', async () => {
  assert.equal((await boot({ custom: { roles: ['ATLAS.Admin'] } })).studioSandbox, true);
  for (const claims of [{}, { custom: { roles: ['ATLAS.Reviewer'] } }, { custom: { roles: ['ATLAS.Presales'] } }, { email: 'ext@example.com' }]) {
    const b = await boot(claims);
    assert.equal(Object.hasOwn(b, 'studioSandbox'), false, JSON.stringify(claims));
  }
});
