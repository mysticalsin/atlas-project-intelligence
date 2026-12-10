// ATL-126 hardening from the ATL-120 review lows: L1 (elevated direct sessions re-authenticate within an hour),
// optional Entra sign-out on logout, and L8 (the API brief limit equals what the library keeps).
import test from 'node:test';
import assert from 'node:assert/strict';
import { BRIEF_MAX } from '../src/api-caller.js';
import { TID, NOW, ORIGIN, directEnv, network, mkDeps, run, get, post, sessionCookie } from './wire-helpers.js';

const d = () => mkDeps(network());
const page = cookie => get('/', { cookie, headers: { accept: 'text/html' } });
const age = seconds => ({ now: () => NOW - seconds * 1000 });

test('L1: a direct session holding an elevated role older than ENTRA_ELEVATED_MAX_SECONDS must sign in again', async () => {
  const env = directEnv();
  const fresh = await run(page(await sessionCookie({ roles: ['ATLAS.Admin'] }, undefined, age(600))), env, d());
  assert.equal(fresh.status, 200, 'admin session 10 minutes old is accepted');
  const old = await run(page(await sessionCookie({ roles: ['ATLAS.Admin'] }, undefined, age(7200))), env, d());
  assert.equal(old.status, 302, 'admin session 2 hours old is sent back to sign-in');
  assert.match(old.headers.get('location'), /^\/auth\/login\?returnTo=/);
  const user = await run(page(await sessionCookie({ roles: [] }, undefined, age(7200))), env, d());
  assert.equal(user.status, 200, 'a plain user keeps the normal session length');
  const longer = await run(page(await sessionCookie({ roles: ['ATLAS.Reviewer'] }, undefined, age(7200))), directEnv({ ENTRA_ELEVATED_MAX_SECONDS: '10800' }), d());
  assert.equal(longer.status, 200, 'the limit is configurable');
  const api = await run(get('/api/me', { cookie: await sessionCookie({ roles: ['ATLAS.Admin'] }, undefined, age(7200)) }), env, d());
  assert.equal(api.status, 401, 'an API call with a stale elevated session is 401, not served');
});

test('logout: ENTRA_SIGNOUT=entra also ends the Microsoft session; default stays local', async () => {
  const headers = { Origin: ORIGIN };
  const cookie = await sessionCookie();
  const local = await run(post('/auth/logout', { cookie, headers }), directEnv(), d());
  assert.equal(local.status, 303);
  assert.equal(local.headers.get('location'), '/');
  const entra = await run(post('/auth/logout', { cookie, headers }), directEnv({ ENTRA_SIGNOUT: 'entra' }), d());
  assert.equal(entra.status, 303);
  assert.equal(entra.headers.get('location'), `https://login.microsoftonline.com/${TID}/oauth2/v2.0/logout?post_logout_redirect_uri=${encodeURIComponent(ORIGIN + '/')}`);
  assert.ok(entra.headers.getSetCookie().some(c => /Max-Age=0/.test(c)), 'the ATLAS cookie is cleared either way');
});

test('L8: the API and MCP brief limit is what the library keeps (1,200 characters)', () => {
  assert.equal(BRIEF_MAX, 1200);
});
