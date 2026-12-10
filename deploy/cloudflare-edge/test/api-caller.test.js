// ATL-124a: callerFromToken turns a verified Entra access token into an ATLAS user (delegated or app-only).
import test from 'node:test';
import assert from 'node:assert/strict';
import { callerFromToken } from '../src/api-caller.js';
import { makeVerifier, delegated, appToken, ENV, TID, TID2, OID, APP_CLIENT } from './api-helpers.js';
import { elevatedRole } from '../src/authz.js';

const verify = async tok => makeVerifier({ tenants: [TID, TID2] }).verify(await tok, { kind: 'access' });

test('delegated token with Atlas.Read becomes a tenant-enforced user keyed by tid:oid', async () => {
  const r = callerFromToken(await verify(delegated()), ENV);
  assert.equal(r.ok, true);
  assert.deepEqual(r.user, { email: `${TID}:${OID}`, mail: 'ada@example.com', role: 'user', tenant: TID, tenantEnforced: true, subject: `${TID}:${OID}`, via: 'delegated' });
  assert.equal(r.key, `${TID}:${OID}`);
});

test('outside an Entra-identity deployment the library identity is the verified email, as on the page', async () => {
  const r = callerFromToken(await verify(delegated()), { ...ENV, IDENTITY_SOURCE: 'access' });
  assert.equal(r.user.email, 'ada@example.com');
});

test('delegated role mapping is exactly elevatedRole: admin, presales, reviewer, else user', async () => {
  for (const [roles, want] of [[['ATLAS.Admin'], 'admin'], [['ATLAS.Presales'], 'presales'], [['ATLAS.Reviewer'], 'reviewer'], [['Other'], 'user'], [[], 'user']]) {
    const v = await verify(delegated({ roles }));
    assert.equal(callerFromToken(v, ENV).user.role, want);
    assert.equal(want, elevatedRole(ENV, { sub: v.subject, roles }) || 'user');
  }
});

test('delegated token without the scope is insufficient_scope; the scope name is configurable', async () => {
  const v = await verify(delegated({ scp: 'Other.Thing' }));
  assert.deepEqual(callerFromToken(v, ENV), { ok: false, code: 'insufficient_scope' });
  assert.equal(callerFromToken(v, { ...ENV, ATLAS_API_SCOPE: 'Other.Thing' }).ok, true);
  assert.equal(callerFromToken(await verify(delegated({ scp: 'Atlas.Read.Extra' })), ENV).code, 'insufficient_scope', 'whole-word match only');
  assert.equal(callerFromToken(await verify(delegated({ scp: 'Foo Atlas.Read' })), ENV).ok, true);
});

test('app-only token needs the app role and is a plain user: never admin or reviewer', async () => {
  const r = callerFromToken(await verify(appToken({ roles: ['ATLAS.Api.Read', 'ATLAS.Admin', 'ATLAS.Reviewer', 'ATLAS.Presales'] })), ENV);
  assert.equal(r.ok, true);
  assert.deepEqual(r.user, { email: 'app:' + APP_CLIENT, role: 'user', tenant: TID, tenantEnforced: true, via: 'app' });
  assert.equal(r.key, `app:${TID}:${APP_CLIENT}`); // review L7: limiter key is per tenant
  assert.equal(callerFromToken(await verify(appToken({ roles: ['ATLAS.Admin'] })), ENV).code, 'missing_role');
  assert.equal(callerFromToken(await verify(appToken({ roles: [] })), ENV).code, 'missing_role');
  assert.equal(callerFromToken(await verify(appToken({ roles: ['Custom.Read'] })), { ...ENV, ATLAS_API_APP_ROLE: 'Custom.Read' }).ok, true);
});

test('app-only token without an azp is refused', async () => {
  const v = { ...(await verify(appToken())), azp: null };
  assert.equal(callerFromToken(v, ENV).ok, false);
});

test('tenant outside ENTRA_TENANTS is tenant_not_allowed for both kinds; no ENTRA_TENANTS allows nobody', async () => {
  const dv = await verify(delegated({ tid: TID2, iss: `https://login.microsoftonline.com/${TID2}/v2.0` }));
  assert.equal(callerFromToken(dv, ENV).code, 'tenant_not_allowed');
  const av = await verify(appToken({ tid: TID2, iss: `https://login.microsoftonline.com/${TID2}/v2.0` }));
  assert.equal(callerFromToken(av, ENV).code, 'tenant_not_allowed');
  assert.equal(callerFromToken(await verify(delegated()), { ...ENV, ENTRA_TENANTS: '' }).code, 'tenant_not_allowed');
});

test('refusals carry only a code: no claim, token or name leaks', async () => {
  const r = callerFromToken(await verify(delegated({ scp: 'Nope' })), ENV);
  assert.deepEqual(Object.keys(r).sort(), ['code', 'ok']);
});
