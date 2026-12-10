// ATL-125 item 4: in the Entra modes only, unset ATLAS_*_ROLES fall back to the canonical app role names. An explicit value always wins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { configuredRoles, elevatedRole, isVerifiedAdmin, privilegeReadiness } from '../src/authz.js';

const who = roles => ({ sub: '11111111-1111-4111-8111-111111111111:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', roles });

test('entra and entra-direct: unset role lists default to ATLAS.Admin, ATLAS.Reviewer, ATLAS.Presales', () => {
  for (const IDENTITY_SOURCE of ['entra', 'entra-direct']) {
    const env = { IDENTITY_SOURCE };
    assert.deepEqual(configuredRoles(env, 'ATLAS_ADMIN_ROLES'), ['ATLAS.Admin']);
    assert.deepEqual(configuredRoles(env, 'ATLAS_REVIEWER_ROLES'), ['ATLAS.Reviewer']);
    assert.deepEqual(configuredRoles(env, 'ATLAS_PRESALES_ROLES'), ['ATLAS.Presales']);
    assert.equal(elevatedRole(env, who(['ATLAS.Admin'])), 'admin');
    assert.equal(elevatedRole(env, who(['ATLAS.Presales'])), 'presales');
    assert.equal(elevatedRole(env, who(['ATLAS.Reviewer'])), 'reviewer');
    assert.equal(elevatedRole(env, who(['ATLAS.Interview'])), null);
    assert.equal(isVerifiedAdmin(env, who(['ATLAS.Admin'])), true);
    assert.equal(privilegeReadiness(env).ok, true, 'the defaults satisfy the production readiness check');
  }
});

test('the defaults are exactly the three names (no alias such as ATLAS.Review or ATLAS.Publish)', () => {
  const env = { IDENTITY_SOURCE: 'entra-direct' };
  assert.equal(elevatedRole(env, who(['ATLAS.Review'])), null);
  assert.equal(elevatedRole(env, who(['ATLAS.Publish'])), null);
});

test('an explicitly set value wins, including a deliberately different list and an explicit empty one', () => {
  const env = { IDENTITY_SOURCE: 'entra-direct', ATLAS_ADMIN_ROLES: 'Corp.Admins', ATLAS_REVIEWER_ROLES: 'Corp.Reviewers, ATLAS.Review', ATLAS_PRESALES_ROLES: '' };
  assert.equal(elevatedRole(env, who(['ATLAS.Admin'])), null, 'the default name no longer grants admin once the list is set');
  assert.equal(elevatedRole(env, who(['Corp.Admins'])), 'admin');
  assert.equal(elevatedRole(env, who(['ATLAS.Review'])), 'reviewer');
  assert.equal(elevatedRole(env, who(['ATLAS.Reviewer'])), null);
  assert.deepEqual(configuredRoles(env, 'ATLAS_PRESALES_ROLES'), [], 'an explicit empty list means nobody');
  assert.equal(elevatedRole(env, who(['ATLAS.Presales'])), null);
  assert.equal(elevatedRole({ IDENTITY_SOURCE: 'entra', ATLAS_ADMIN_ROLES: '' }, who(['ATLAS.Admin'])), null);
});

test('Access mode (default) and any other value: unchanged, no fallback', () => {
  for (const IDENTITY_SOURCE of [undefined, '', 'access', 'Entra']) {
    const env = IDENTITY_SOURCE === undefined ? {} : { IDENTITY_SOURCE };
    assert.deepEqual(configuredRoles(env, 'ATLAS_ADMIN_ROLES'), []);
    assert.equal(elevatedRole(env, who(['ATLAS.Admin', 'ATLAS.Reviewer', 'ATLAS.Presales'])), null);
    assert.equal(privilegeReadiness(env).ok, false);
  }
  assert.deepEqual(configuredRoles(null, 'ATLAS_ADMIN_ROLES'), []);
});

test('ATLAS_ADMIN_SUBJECTS still works next to the default roles', () => {
  const env = { IDENTITY_SOURCE: 'entra', ATLAS_ADMIN_SUBJECTS: who([]).sub };
  assert.equal(isVerifiedAdmin(env, who([])), true);
});
