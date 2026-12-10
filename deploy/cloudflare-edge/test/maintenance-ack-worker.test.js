// ATL-105: the acknowledge route at the Worker door. Without a CSRF token (or with a wrong one) nothing reaches the Library;
// with one it is forwarded (the role check itself is the route test in maintenance-chain.test.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../src/app.js';

const TEAM = 'team.cloudflareaccess.com', AUD = 'aud-123', ORIGIN = 'https://atlas.example.workers.dev';
const b64u = b => Buffer.from(b).toString('base64url');
const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...(await crypto.subtle.exportKey('jwk', publicKey)), kid: 'k1' };
globalThis.fetch = async () => new Response(JSON.stringify({ keys: [jwk] }));
async function jwt(roles = []) {
  const now = Math.floor(Date.now() / 1000), body = { aud: [AUD], iss: `https://${TEAM}`, sub: 'user-abc', email: 'tony@example.com', roles, exp: now + 600, iat: now };
  const input = b64u(JSON.stringify({ alg: 'RS256', kid: 'k1' })) + '.' + b64u(JSON.stringify(body));
  return input + '.' + b64u(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(input)));
}
const PATH = '/api/library/admin/chain/acknowledge';
function envWith(forwarded) {
  const store = { idFromName: n => n, get: () => ({ fetch: async r => { forwarded.push(new URL(r.url).pathname); return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }); } }) };
  return { ORIGIN, ACCESS_AUD: AUD, ACCESS_TEAM_DOMAIN: TEAM, CSRF_SECRET: 'test-secret', LOG_SALT: 'synthetic-log-salt', LIBRARY: store, INTERVIEW: store, ATLAS_ADMIN_ROLES: 'ATLAS.Admin' };
}
const post = async (extra = {}, roles = ['ATLAS.Admin']) => new Request(ORIGIN + PATH, { method: 'POST', body: JSON.stringify({ reason: 'restored from the backup of 2026-12-08' }),
  headers: { 'cf-access-jwt-assertion': await jwt(roles), origin: ORIGIN, 'content-type': 'application/json', ...extra } });

test('acknowledge: a missing or wrong CSRF token is refused at the Worker and never reaches the Library', async () => {
  const forwarded = [], env = envWith(forwarded);
  assert.equal((await handle(await post(), env, '<html></html>')).status, 403);
  assert.equal((await handle(await post({ 'x-atlas-csrf': 'wrong' }), env, '<html></html>')).status, 403);
  assert.equal((await handle(await post({ origin: 'https://evil.example' }), env, '<html></html>')).status, 403);
  assert.deepEqual(forwarded, []);
});
test('acknowledge: with a valid CSRF token the request is forwarded to the Library', async () => {
  const forwarded = [], env = envWith(forwarded);
  const boot = await (await handle(new Request(ORIGIN + '/api/bootstrap', { headers: { 'cf-access-jwt-assertion': await jwt(['ATLAS.Admin']) } }), env, '<html></html>')).json();
  const res = await handle(await post({ 'x-atlas-csrf': boot.csrf }), env, '<html></html>');
  assert.equal(res.status, 200);
  assert.deepEqual(forwarded, [PATH]);
});
