// ATL-68 step 6: the bootstrap tells the page it may open a Studio sandbox interview, for a verified admin only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { session, ENV } from './security-harness.js';

const LIBRARY = { idFromName: n => n, get: () => ({ fetch: async () => new Response('{}') }) };
const env = { ...ENV, LIBRARY, DATA_MODE: undefined, ATLAS_ADMIN_ROLES: 'ATLAS.Admin', ATLAS_REVIEWER_ROLES: 'ATLAS.Reviewer', ATLAS_PRESALES_ROLES: 'ATLAS.Presales', EXTERNAL_EMAILS: 'ext@example.com' };
const boot = async (claims, e = env) => (await (await (await session(e, claims)).go('/api/bootstrap', {}, e)).json());

test('ATL-68: studioSandbox is true for a verified admin and absent for everyone else', async () => {
  assert.equal((await boot({ custom: { roles: ['ATLAS.Admin'] } })).studioSandbox, true);
  for (const claims of [{}, { custom: { roles: ['ATLAS.Reviewer'] } }, { custom: { roles: ['ATLAS.Presales'] } }, { email: 'ext@example.com' }]) {
    const b = await boot(claims);
    assert.equal(Object.hasOwn(b, 'studioSandbox'), false, JSON.stringify(claims));
  }
});

// ATL-68 review: every Try live needs the draft from the library, so the flag is sent only when the library is bound.
test('ATL-68 review: studioSandbox follows the library binding, for an admin', async () => {
  assert.equal((await boot({ custom: { roles: ['ATLAS.Admin'] } })).studioSandbox, true, 'bound');
  const none = await boot({ custom: { roles: ['ATLAS.Admin'] } }, { ...env, LIBRARY: undefined });
  assert.equal(Object.hasOwn(none, 'studioSandbox'), false, 'unbound: no flag'); assert.equal(none.admin, true);
});
