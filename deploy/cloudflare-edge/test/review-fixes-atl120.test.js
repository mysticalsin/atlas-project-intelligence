// Regression tests for the independent review of the ATL-120 to ATL-125 branch (H1, M1, M2, L3, L4, L5, L7).
import test from 'node:test';
import assert from 'node:assert/strict';
import { callerFromToken } from '../src/api-caller.js';
import { safeReturnTo } from '../src/entra-session.js';
import { crmTenantRefusal, integrationsReport } from '../src/connectors/routes.js';
import { apiNeeds } from '../src/api-wiring.js';
import { makeVerifier, delegated, appToken, ENV, TID, TID2, OID, APP_CLIENT } from './api-helpers.js';

const verify = async tok => makeVerifier({ tenants: [TID, TID2] }).verify(await tok, { kind: 'access' });

// H1: the page refuses anyone without ENTRA_REQUIRED_ROLE; the bearer path must refuse them too.
test('H1: a delegated API caller without ENTRA_REQUIRED_ROLE is refused', async () => {
  const env = { ...ENV, ENTRA_REQUIRED_ROLE: 'ATLAS.Interview' };
  const r = callerFromToken(await verify(delegated({ roles: [] })), env);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'missing_role');
  const ok = callerFromToken(await verify(delegated({ roles: ['ATLAS.Interview'] })), env);
  assert.equal(ok.ok, true);
});

// M1: dot segments must not resolve into a protocol-relative redirect or a loop into /auth.
test('M1: returnTo with dot segments never yields //host or /auth', () => {
  const origin = 'https://atlas.example.test';
  for (const v of ['/.//evil.com', '/..//evil.com', '/%2e//evil.com', '/x/%2e%2e//evil.com', '/./auth/login', '/x/../auth/callback', '/%2e%2e/auth']) {
    const out = safeReturnTo(v, origin);
    assert.ok(!out.startsWith('//'), `${v} -> ${out}`);
    assert.ok(!/^\/auth(?:[/?#]|$)/.test(out), `${v} -> ${out}`);
  }
  assert.equal(safeReturnTo('/library?q=a', origin), '/library?q=a');
  assert.equal(safeReturnTo('/bids/new', origin), '/bids/new');
});

// M2: one CRM per deployment; with several tenants it must name the tenant it belongs to, and refuse every other tenant.
test('M2: CRM is refused for another tenant and blocked when several tenants are allowed without CRM_TENANT', () => {
  assert.equal(crmTenantRefusal({ ENTRA_TENANTS: TID }, TID), null, 'single tenant, no CRM_TENANT: allowed');
  const multi = crmTenantRefusal({ ENTRA_TENANTS: `${TID},${TID2}` }, TID);
  assert.equal(multi.status, 503);
  assert.deepEqual(multi.body.needs, ['CRM_TENANT']);
  assert.equal(crmTenantRefusal({ ENTRA_TENANTS: `${TID},${TID2}`, CRM_TENANT: TID }, TID), null);
  const other = crmTenantRefusal({ ENTRA_TENANTS: `${TID},${TID2}`, CRM_TENANT: TID }, TID2);
  assert.equal(other.status, 403);
  assert.equal(other.body.code, 'crm_tenant');
  const report = integrationsReport({ ENTRA_TENANTS: `${TID},${TID2}`, CRM_PROVIDER: 'rest', CRM_REST_BASE_URL: 'https://crm.example.com', CRM_REST_TOKEN: 'x' });
  assert.ok(report.crm.needs.includes('CRM_TENANT'));
  assert.notEqual(report.crm.status, 'on');
});

// L3: the bearer API keys people on tid:oid; outside an Entra identity mode it would key them on an email claim.
test('L3: bearer routes need an Entra identity mode', () => {
  const base = { ENTRA_TENANTS: TID, ENTRA_CLIENT_ID: '00000000-0000-4000-8000-000000000000' };
  assert.deepEqual(apiNeeds({ ...base }), ['IDENTITY_SOURCE']);
  assert.deepEqual(apiNeeds({ ...base, IDENTITY_SOURCE: 'access' }), ['IDENTITY_SOURCE']);
  assert.deepEqual(apiNeeds({ ...base, IDENTITY_SOURCE: 'entra' }), []);
  assert.deepEqual(apiNeeds({ ...base, IDENTITY_SOURCE: 'entra-direct' }), []);
});

// L4: a sign-in id token (it carries the nonce) must never pass as an API access token, even with a shared audience.
test('L4: an access-kind verification refuses a token that carries a nonce', async () => {
  await assert.rejects(verify(appToken({ nonce: 'n-123' })), e => e.code === 'bad_token');
  await assert.rejects(verify(delegated({ nonce: 'n-123' })), e => e.code === 'bad_token');
});

// L7: the app-only rate-limit key is per tenant, so one tenant cannot use up another tenant's quota for a shared client.
test('L7: app-only limiter key includes the tenant', async () => {
  const env = { ...ENV, ENTRA_TENANTS: `${TID},${TID2}` };
  const a = callerFromToken(await verify(appToken()), env);
  const b = callerFromToken(await verify(appToken({ tid: TID2, iss: `https://login.microsoftonline.com/${TID2}/v2.0` })), env);
  assert.equal(a.key, `app:${TID}:${APP_CLIENT}`);
  assert.notEqual(a.key, b.key);
  assert.equal(a.user.email, 'app:' + APP_CLIENT, 'library identity unchanged');
});
