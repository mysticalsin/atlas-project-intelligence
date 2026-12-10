// ATL-125a: direct OIDC sign-in helpers (code + PKCE S256), session and transient cookies.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  authorizeUrl, pkcePair, pkceChallenge, randomToken, tokenUrl, exchangeCode, EntraError,
  sealSession, openSession, sealTransient, takeTransient, cookieHeader, clearCookieHeader, readCookie, SESSION_COOKIE, TRANSIENT_COOKIE,
} from '../src/entra.js';
import { TID, OID, NOW } from './entra-helpers.js';

const SECRET = 'test-session-secret-0123456789abcdef-not-real';
const payload = () => ({ sub: `${TID}:${OID}`, tid: TID, oid: OID, email: 'ada@example.com', name: 'Ada', roles: ['ATLAS.Reviewer'] });

test('PKCE S256 matches the RFC 7636 appendix B vector', async () => {
  assert.equal(await pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
});

test('pkcePair gives a 43+ char url-safe verifier whose challenge matches, fresh each time', async () => {
  const a = await pkcePair(), b = await pkcePair();
  assert.match(a.codeVerifier, /^[A-Za-z0-9_-]{43,128}$/);
  assert.equal(a.codeChallenge, await pkceChallenge(a.codeVerifier));
  assert.notEqual(a.codeVerifier, b.codeVerifier);
});

test('randomToken is url-safe and unique', () => {
  const a = randomToken(), b = randomToken();
  assert.match(a, /^[A-Za-z0-9_-]{43}$/); assert.notEqual(a, b);
  assert.match(randomToken(16), /^[A-Za-z0-9_-]{22}$/);
});

test('authorizeUrl encodes every parameter and defaults scopes', () => {
  const u = new URL(authorizeUrl({ tenantSegment: TID, clientId: 'cid', redirectUri: 'https://app.example.com/auth/callback?x=1&y=2', state: 's t&a', nonce: 'n+/=', codeChallenge: 'chal' }));
  assert.equal(u.origin + u.pathname, `https://login.microsoftonline.com/${TID}/oauth2/v2.0/authorize`);
  assert.equal(u.searchParams.get('client_id'), 'cid'); assert.equal(u.searchParams.get('response_type'), 'code');
  assert.equal(u.searchParams.get('redirect_uri'), 'https://app.example.com/auth/callback?x=1&y=2');
  assert.equal(u.searchParams.get('scope'), 'openid profile email offline_access');
  assert.equal(u.searchParams.get('state'), 's t&a'); assert.equal(u.searchParams.get('nonce'), 'n+/=');
  assert.equal(u.searchParams.get('code_challenge'), 'chal'); assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('response_mode'), 'query');
  assert.ok(!u.search.includes(' ') && !u.search.includes('&y=2&state'));
});

test('authorizeUrl: organizations segment and custom scopes allowed; anything else rejected', () => {
  const base = { clientId: 'c', redirectUri: 'https://a.example/cb', state: 's', nonce: 'n', codeChallenge: 'x' };
  assert.ok(authorizeUrl({ ...base, tenantSegment: 'organizations', scopes: ['openid'] }).includes('/organizations/oauth2/v2.0/authorize'));
  assert.equal(new URL(authorizeUrl({ ...base, tenantSegment: 'organizations', scopes: ['openid', 'email'] })).searchParams.get('scope'), 'openid email');
  for (const seg of ['common', 'consumers', '../x', 'a/b', '', undefined]) assert.throws(() => authorizeUrl({ ...base, tenantSegment: seg }), e => e instanceof EntraError && e.code === 'bad_config');
  assert.throws(() => authorizeUrl({ ...base, tenantSegment: TID, redirectUri: 'http://a.example/cb' }), e => e.code === 'bad_config');
  assert.equal(tokenUrl(TID), `https://login.microsoftonline.com/${TID}/oauth2/v2.0/token`);
});

test('exchangeCode posts a form body with the secret only in the body and returns the id token', async () => {
  let seen;
  const fetch = async (url, init) => { seen = { url, init }; return { ok: true, status: 200, json: async () => ({ id_token: 'the.id.token', access_token: 'must-not-return' }) }; };
  const idt = await exchangeCode({ fetch, tokenUrl: tokenUrl(TID), clientId: 'cid', clientSecret: 'SECRET-VALUE', code: 'abc', redirectUri: 'https://a.example/cb', codeVerifier: 'ver' });
  assert.equal(idt, 'the.id.token');
  assert.equal(seen.url, tokenUrl(TID)); assert.equal(seen.init.method, 'POST');
  assert.equal(seen.init.headers['content-type'], 'application/x-www-form-urlencoded');
  assert.ok(!seen.url.includes('SECRET-VALUE'));
  const body = new URLSearchParams(seen.init.body);
  assert.deepEqual(Object.fromEntries(body), { client_id: 'cid', client_secret: 'SECRET-VALUE', grant_type: 'authorization_code', code: 'abc', redirect_uri: 'https://a.example/cb', code_verifier: 'ver' });
  assert.ok(!JSON.stringify(seen.init.headers).includes('SECRET-VALUE'));
});

test('exchangeCode errors never include the response body, the secret or the code', async () => {
  const mkf = res => async () => res;
  const args = { tokenUrl: tokenUrl(TID), clientId: 'cid', clientSecret: 'SECRET-VALUE', code: 'CODE-VALUE', redirectUri: 'https://a.example/cb', codeVerifier: 'VER-VALUE' };
  const cases = [
    { ok: false, status: 400, json: async () => ({ error: 'invalid_grant', error_description: 'AADSTS70008 leaked-detail' }), text: async () => 'leaked-detail' },
    { ok: true, status: 200, json: async () => ({}) },
    { ok: true, status: 200, json: async () => { throw new Error('boom SECRET-VALUE'); } },
  ];
  for (const res of cases) {
    await assert.rejects(exchangeCode({ ...args, fetch: mkf(res) }), e => {
      assert.ok(e instanceof EntraError); assert.equal(e.code, 'token_exchange_failed');
      assert.ok(!/SECRET-VALUE|CODE-VALUE|VER-VALUE|leaked-detail|AADSTS/.test(e.message + e.stack));
      return true;
    });
  }
  await assert.rejects(exchangeCode({ ...args, fetch: async () => { throw new Error('net SECRET-VALUE'); } }), e => e.code === 'token_exchange_failed' && !/SECRET-VALUE/.test(e.message));
  await assert.rejects(exchangeCode({ ...args, tokenUrl: 'http://x.example/token', fetch: mkf({}) }), e => e.code === 'bad_config');
});

test('session seal/open round trip carries only the allowed fields', async () => {
  const c = await sealSession(SECRET, { ...payload(), accessToken: 'leak', extra: 1 }, { ttlSeconds: 3600, now: NOW });
  assert.match(c, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  const p = await openSession(SECRET, c, { now: NOW + 1000 });
  assert.deepEqual(Object.keys(p).sort(), ['email', 'exp', 'iat', 'name', 'oid', 'roles', 'sub', 'tid']);
  assert.equal(p.sub, `${TID}:${OID}`); assert.equal(p.iat, NOW / 1000); assert.equal(p.exp, NOW / 1000 + 3600);
  assert.ok(!c.includes('leak'));
});

test('session: tamper, wrong secret, expiry and garbage all open to null', async () => {
  const c = await sealSession(SECRET, payload(), { ttlSeconds: 60, now: NOW });
  const [b, s] = c.split('.');
  const evil = Buffer.from(JSON.stringify({ ...payload(), roles: ['ATLAS.Admin'], iat: NOW / 1000, exp: NOW / 1000 + 60 })).toString('base64url');
  assert.equal(await openSession(SECRET, `${evil}.${s}`, { now: NOW }), null);
  assert.equal(await openSession(SECRET, `${b}.${s.slice(0, -2)}AA`, { now: NOW }), null);
  assert.equal(await openSession('another-secret-0123456789abcdef-xxxxx', c, { now: NOW }), null);
  assert.equal(await openSession(SECRET, c, { now: NOW + 61_000 }), null);
  assert.ok(await openSession(SECRET, c, { now: NOW + 59_000 }));
  for (const g of ['', 'x', 'a.b.c', undefined, null, 5]) assert.equal(await openSession(SECRET, g, { now: NOW }), null);
});

test('a transient cookie cannot be replayed as a session cookie, nor the reverse', async () => {
  const t = await sealTransient(SECRET, { state: 's', nonce: 'n', codeVerifier: 'v' }, { now: NOW });
  assert.equal(await openSession(SECRET, t, { now: NOW }), null);
  const s = await sealSession(SECRET, payload(), { ttlSeconds: 60, now: NOW });
  assert.equal((await takeTransient(SECRET, `${TRANSIENT_COOKIE_NAME()}=${s}`, { now: NOW })).data, null);
});

test('weak or missing secrets are refused', async () => {
  await assert.rejects(sealSession('short', payload(), { ttlSeconds: 60 }), e => e.code === 'bad_config');
  await assert.rejects(sealSession(undefined, payload(), { ttlSeconds: 60 }), e => e.code === 'bad_config');
  assert.equal(await openSession('short', 'a.b', { now: NOW }), null);
});

const TRANSIENT_COOKIE_NAME = () => `__Host-${TRANSIENT_COOKIE}`;

test('transient login cookie: sealed, 10 minute expiry, returns data and a clearing header (one use)', async () => {
  const sealed = await sealTransient(SECRET, { state: 'st', nonce: 'no', codeVerifier: 'cv' }, { now: NOW });
  const header = `a=b; ${TRANSIENT_COOKIE_NAME()}=${sealed}; c=d`;
  const r = await takeTransient(SECRET, header, { now: NOW + 599_000 });
  assert.deepEqual(r.data, { state: 'st', nonce: 'no', codeVerifier: 'cv' });
  assert.match(r.clear, /Max-Age=0/); assert.ok(r.clear.startsWith(`${TRANSIENT_COOKIE_NAME()}=;`));
  const late = await takeTransient(SECRET, header, { now: NOW + 601_000 });
  assert.equal(late.data, null); assert.match(late.clear, /Max-Age=0/);
  const none = await takeTransient(SECRET, 'a=b', { now: NOW });
  assert.equal(none.data, null);
});

test('cookie attributes: __Host- prefix, Secure, HttpOnly, SameSite=Lax, Path=/, no Domain', () => {
  const h = cookieHeader(SESSION_COOKIE, 'val', { maxAge: 3600 });
  assert.equal(h, `__Host-${SESSION_COOKIE}=val; Max-Age=3600; Path=/; Secure; HttpOnly; SameSite=Lax`);
  assert.ok(!/Domain/i.test(h));
  assert.equal(clearCookieHeader(SESSION_COOKIE), `__Host-${SESSION_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`);
  assert.throws(() => cookieHeader('bad name', 'v', { maxAge: 1 }), e => e.code === 'bad_config');
  assert.throws(() => cookieHeader(SESSION_COOKIE, 'a;b', { maxAge: 1 }), e => e.code === 'bad_config');
});

test('readCookie finds the prefixed cookie and ignores look-alikes', () => {
  assert.equal(readCookie(`x=1; __Host-${SESSION_COOKIE}=abc.def; y=2`, SESSION_COOKIE), 'abc.def');
  assert.equal(readCookie(`${SESSION_COOKIE}=nope; evil__Host-${SESSION_COOKIE}=nope`, SESSION_COOKIE), null);
  assert.equal(readCookie(null, SESSION_COOKIE), null);
});

test('no secret, token or cookie value appears in any session error message', async () => {
  try { await sealSession('SECRET-SHORT', payload(), { ttlSeconds: 60 }); assert.fail('x'); } catch (e) {
    assert.ok(e instanceof EntraError); assert.ok(!e.message.includes('SECRET-SHORT'));
  }
});
