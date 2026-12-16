// ATL-20: the outbox replay route at the Worker door: admin only, origin + CSRF, rate limited, and nothing reaches the Library otherwise.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../src/app.js';
import { LIMITS } from '../src/ratelimit.js';

const TEAM = 'team.cloudflareaccess.com', AUD = 'aud-123', ORIGIN = 'https://atlas.example.workers.dev';
const b64u = b => Buffer.from(b).toString('base64url');
const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...(await crypto.subtle.exportKey('jwk', publicKey)), kid: 'k1' };
globalThis.fetch = async () => new Response(JSON.stringify({ keys: [jwk] }));
async function jwt(roles = []) {
  const now = Math.floor(Date.now() / 1000), body = { aud: [AUD], iss: `https://${TEAM}`, sub: 'user-abc', email: 'tony@example.com', custom: { roles }, exp: now + 600, iat: now };
  const input = b64u(JSON.stringify({ alg: 'RS256', kid: 'k1' })) + '.' + b64u(JSON.stringify(body));
  return input + '.' + b64u(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(input)));
}
const PATH = '/api/library/outbox/7/replay';
function envWith(forwarded, { limited = false } = {}) {
  const store = { idFromName: n => n, get: () => ({ fetch: async r => {
    const p = new URL(r.url).pathname;
    if (p === '/api/limit') return limited ? new Response('{"retryAfter":30}', { status: 429, headers: { 'content-type': 'application/json' } }) : new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    forwarded.push(p);
    return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
  } }) };
  return { ORIGIN, ACCESS_AUD: AUD, ACCESS_TEAM_DOMAIN: TEAM, CSRF_SECRET: 'test-secret', LOG_SALT: 'synthetic-log-salt', LIBRARY: store, INTERVIEW: store, ATLAS_ADMIN_ROLES: 'ATLAS.Admin' };
}
const post = async (extra = {}, roles = ['ATLAS.Admin']) => new Request(ORIGIN + PATH, { method: 'POST', body: '{}',
  headers: { 'cf-access-jwt-assertion': await jwt(roles), origin: ORIGIN, 'content-type': 'application/json', ...extra } });
const csrfOf = async env => (await (await handle(new Request(ORIGIN + '/api/bootstrap', { headers: { 'cf-access-jwt-assertion': await jwt(['ATLAS.Admin']) } }), env, '<html></html>')).json()).csrf;
const quiet = async fn => { const o = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = o; } };

test('replay: a missing or wrong CSRF token, or a foreign origin, is refused at the Worker and never reaches the Library', async () => {
  const forwarded = [], env = envWith(forwarded);
  assert.equal((await quiet(async () => handle(await post(), env, '<html></html>'))).status, 403);
  assert.equal((await quiet(async () => handle(await post({ 'x-atlas-csrf': 'wrong' }), env, '<html></html>'))).status, 403);
  assert.equal((await quiet(async () => handle(await post({ origin: 'https://evil.example' }), env, '<html></html>'))).status, 403);
  assert.deepEqual(forwarded, []);
});
test('replay: with a valid CSRF token the request is forwarded to the Library', async () => {
  const forwarded = [], env = envWith(forwarded);
  const res = await quiet(async () => handle(await post({ 'x-atlas-csrf': await csrfOf(env) }), env, '<html></html>'));
  assert.equal(res.status, 200);
  assert.deepEqual(forwarded, [PATH]);
});
test('replay: it spends the per-admin hourly budget, and a refused budget stops it before the Library', async () => {
  assert.ok(LIMITS.OUTBOX_REPLAY_HOUR > 0);
  const forwarded = [], env = envWith(forwarded, { limited: true });
  const res = await quiet(async () => handle(await post({ 'x-atlas-csrf': await csrfOf(env) }), env, '<html></html>'));
  assert.equal(res.status, 429);
  assert.deepEqual(forwarded, []);
});
