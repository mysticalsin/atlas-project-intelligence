// ATL-125 wiring: IDENTITY_SOURCE=entra-direct through the full Worker `handle`. Fake network only, generated keys, no secrets.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openSession, SESSION_COOKIE, TRANSIENT_COOKIE } from '../src/entra.js';
import { entraMode } from '../src/identity-mode.js';
import {
  TID, TID2, OID, CLIENT, NOW, ORIGIN, SECRET, CLIENT_SECRET, directEnv, network, mkDeps, run, get, post, setCookies, cookieValue, sessionCookie, transientCookie, idToken, allowLimit,
  libraryNamespace, hexLibrary, b64u,
} from './wire-helpers.js';

const BAD_COOKIE_FREE = res => assert.equal(cookieValue(res, SESSION_COOKIE), null, 'no session cookie may be issued');
const clears = res => setCookies(res).some(c => c.startsWith(`__Host-${TRANSIENT_COOKIE}=;`) && /Max-Age=0/.test(c));

// ---- 1. login redirect
test('GET /auth/login redirects to Entra with PKCE, state, nonce, no offline_access, and sets the transient cookie', async () => {
  const res = await run(get('/auth/login'), directEnv(), mkDeps(network()));
  assert.equal(res.status, 302);
  const u = new URL(res.headers.get('location'));
  assert.equal(u.origin + u.pathname, `https://login.microsoftonline.com/${TID}/oauth2/v2.0/authorize`);
  assert.equal(u.searchParams.get('client_id'), CLIENT);
  assert.equal(u.searchParams.get('redirect_uri'), `${ORIGIN}/auth/callback`);
  assert.equal(u.searchParams.get('response_type'), 'code');
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('scope'), 'openid profile email');
  assert.match(u.searchParams.get('state'), /^[A-Za-z0-9_.-]{20,}$/); assert.match(u.searchParams.get('nonce'), /^[A-Za-z0-9_-]{43}$/);
  assert.match(u.searchParams.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
  const c = setCookies(res).find(x => x.startsWith(`__Host-${TRANSIENT_COOKIE}=`));
  assert.ok(c && /Max-Age=600/.test(c) && /Secure/.test(c) && /HttpOnly/.test(c) && /SameSite=Lax/.test(c) && /Path=\//.test(c) && !/Domain/i.test(c));
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('several allowed tenants use the organizations authority; fresh state each time', async () => {
  const env = directEnv({ ENTRA_TENANTS: `${TID}, ${TID2}` });
  const a = new URL((await run(get('/auth/login'), env, mkDeps(network()))).headers.get('location'));
  const b = new URL((await run(get('/auth/login'), env, mkDeps(network()))).headers.get('location'));
  assert.equal(a.pathname, '/organizations/oauth2/v2.0/authorize');
  assert.notEqual(a.searchParams.get('state'), b.searchParams.get('state'));
});

test('login and callback accept GET only, logout POST only', async () => {
  const env = directEnv(), d = mkDeps(network());
  assert.equal((await run(post('/auth/login'), env, d)).status, 405);
  assert.equal((await run(post('/auth/callback'), env, d)).status, 405);
  assert.equal((await run(get('/auth/logout'), env, d)).status, 405);
  assert.equal((await run(get('/auth/other'), env, d)).status, 404);
});

// ---- 2. callback
async function login(env, d, returnTo) {
  const res = await run(get('/auth/login' + (returnTo === undefined ? '' : '?returnTo=' + encodeURIComponent(returnTo))), env, d);
  const u = new URL(res.headers.get('location'));
  return { state: u.searchParams.get('state'), nonce: u.searchParams.get('nonce'), cookie: `__Host-${TRANSIENT_COOKIE}=${cookieValue(res, TRANSIENT_COOKIE)}`, challenge: u.searchParams.get('code_challenge') };
}
async function flow(over = {}, { env = directEnv(), claimsOver = {}, returnTo, netOpts, mutate = x => x } = {}) {
  const net = network(netOpts), d = mkDeps(net), l = await login(env, d, returnTo);
  net.idToken = await idToken({ nonce: l.nonce, ...claimsOver });
  const { __cookie, ...rest } = over, q = mutate({ code: 'the-code', state: l.state, ...rest });
  const qs = new URLSearchParams(Object.fromEntries(Object.entries(q).filter(([, v]) => v !== undefined))).toString();
  const res = await run(get('/auth/callback?' + qs, { cookie: __cookie === undefined ? l.cookie : __cookie }), env, d);
  return { res, net, l };
}

test('callback happy path: token exchange with the stored PKCE verifier, session cookie, redirect to returnTo, transient cleared', async () => {
  const { res, net, l } = await flow({}, { returnTo: '/go/start?x=1' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/go/start?x=1');
  const sess = setCookies(res).find(c => c.startsWith(`__Host-${SESSION_COOKIE}=`));
  assert.ok(sess && /Secure/.test(sess) && /HttpOnly/.test(sess) && /SameSite=Lax/.test(sess) && /Path=\//.test(sess) && /Max-Age=28800/.test(sess));
  assert.ok(clears(res));
  assert.equal(net.bodies.length, 1);
  const form = new URLSearchParams(net.bodies[0]);
  assert.equal(form.get('code'), 'the-code'); assert.equal(form.get('client_secret'), CLIENT_SECRET); assert.equal(form.get('redirect_uri'), `${ORIGIN}/auth/callback`);
  assert.equal(form.get('code_verifier').length, 43);
  assert.equal(Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(form.get('code_verifier')))).toString('base64url'), l.challenge);
  const payload = await openSession(SECRET, cookieValue(res, SESSION_COOKIE), { now: () => NOW });
  assert.deepEqual({ sub: payload.sub, tid: payload.tid, oid: payload.oid, email: payload.email, roles: payload.roles }, { sub: `${TID}:${OID}`, tid: TID, oid: OID, email: 'ada@example.com', roles: ['ATLAS.Reviewer'] });
  assert.equal(payload.exp - payload.iat, 28800);
  const all = setCookies(res).join('\n') + (await res.text());
  assert.ok(!all.includes('must-never-be-kept') && !all.includes(CLIENT_SECRET) && !all.includes(net.idToken), 'no token or secret in anything the browser receives');
});

test('ENTRA_SESSION_TTL_SECONDS sets the session lifetime', async () => {
  const { res } = await flow({}, { env: directEnv({ ENTRA_SESSION_TTL_SECONDS: '600' }) });
  const p = await openSession(SECRET, cookieValue(res, SESSION_COOKIE), { now: () => NOW });
  assert.equal(p.exp - p.iat, 600);
});

test('the session from a sign-in opens the app: bootstrap shows entra mode, library identity is tid:oid', async () => {
  const { res } = await flow();
  const cookie = `__Host-${SESSION_COOKIE}=${cookieValue(res, SESSION_COOKIE)}`;
  const lib = await hexLibrary(), env = directEnv();
  env.LIBRARY = libraryNamespace(lib, env);
  const boot = await (await run(get('/api/bootstrap', { cookie }), env, mkDeps(network()))).json();
  assert.equal(boot.identity.mode, 'entra'); assert.equal(boot.email, 'ada@example.com'); assert.equal(boot.libraryRole, 'reviewer', 'default app role ATLAS.Reviewer applies in entra-direct');
  const r = await run(get('/api/library', { cookie }), env, mkDeps(network()));
  assert.equal(r.status, 200);
  assert.equal(env.LIBRARY.requests[0].headers['x-atlas-user'], `${TID}:${OID}`);
  assert.equal(env.LIBRARY.requests[0].headers['x-atlas-tenant'], TID);
});

const REFUSED = [
  ['state mismatch', { state: 'someone-elses-state' }, 400],
  ['missing state', { state: undefined }, 400],
  ['missing code', { code: undefined }, 400],
  ['Entra error parameter (even with a code)', { error: 'access_denied', error_description: 'secret detail' }, 400],
  ['no transient cookie', { __cookie: null }, 400],
];
for (const [name, over, status] of REFUSED) {
  test(`callback refuses: ${name}; no session, transient still cleared, nothing echoed`, async () => {
    const { res, net } = await flow(over);
    assert.equal(res.status, status); BAD_COOKIE_FREE(res); assert.ok(clears(res));
    const body = await res.text();
    assert.ok(!body.includes('secret detail') && !body.includes('access_denied') && !body.includes('someone-elses-state'));
    if (name !== 'state mismatch') assert.equal(net.bodies.length, 0, 'no token exchange without a valid state and code');
    else assert.equal(net.bodies.length, 0, 'a state mismatch never reaches the token endpoint');
  });
}

test('callback refuses a tampered, foreign-secret or expired transient cookie', async () => {
  const good = await transientCookie({ state: 'S' });
  const tampered = good.slice(0, -3) + (good.endsWith('AAA') ? 'BBB' : 'AAA');
  for (const cookie of [tampered, await transientCookie({ state: 'S' }, 'another-secret-another-secret-0123456789'), await transientCookie({ state: 'S' }, SECRET, { now: () => NOW - 3_600_000 })]) {
    const net = network(); net.idToken = await idToken();
    const res = await run(get('/auth/callback?code=c&state=S', { cookie }), directEnv(), mkDeps(net));
    assert.equal(res.status, 400); BAD_COOKIE_FREE(res); assert.equal(net.bodies.length, 0);
  }
});

test('callback refuses a wrong nonce, a tenant not on the list, a missing required role, a failed exchange', async () => {
  let r = await flow({}, { claimsOver: { nonce: 'not-the-nonce' } });
  assert.equal(r.res.status, 403); BAD_COOKIE_FREE(r.res);
  r = await flow({}, { claimsOver: { tid: TID2, iss: `https://login.microsoftonline.com/${TID2}/v2.0` } });
  assert.equal(r.res.status, 403); BAD_COOKIE_FREE(r.res);
  r = await flow({}, { env: directEnv({ ENTRA_REQUIRED_ROLE: 'ATLAS.Interview' }), claimsOver: { roles: ['ATLAS.Reviewer'] } });
  assert.equal(r.res.status, 403); BAD_COOKIE_FREE(r.res);
  r = await flow({}, { netOpts: { tokenStatus: 500 } });
  assert.equal(r.res.status, 502); BAD_COOKIE_FREE(r.res); assert.ok(!(await r.res.text()).includes(CLIENT_SECRET));
  assert.ok(clears(r.res));
});

test('ENTRA_REQUIRED_ROLE present in the token admits the person (same rule as Access entra mode)', async () => {
  const { res } = await flow({}, { env: directEnv({ ENTRA_REQUIRED_ROLE: 'ATLAS.Interview' }), claimsOver: { roles: ['ATLAS.Interview'] } });
  assert.equal(res.status, 302); assert.ok(cookieValue(res, SESSION_COOKIE));
});

// ---- returnTo
test('returnTo: only a same-origin relative path survives; every open-redirect form falls back to /', async () => {
  const bad = ['https://evil.example/x', 'http://evil.example', '//evil.example', '///evil.example', '/\\evil.example', '\\\\evil.example', '\\/evil.example', '/a\\b', 'javascript:alert(1)', '/\t/evil.example',
    '/\n/evil.example', '/%0d%0aSet-Cookie:x=1', '', 'evil.example', '/' + 'a'.repeat(600), '/auth/login?returnTo=/auth/logout', '/\u0000x'];
  for (const rt of bad) {
    const { res } = await flow({}, { returnTo: rt });
    assert.equal(res.status, 302, JSON.stringify(rt));
    assert.equal(res.headers.get('location'), '/', 'fallback for ' + JSON.stringify(rt));
  }
  for (const [rt, want] of [['/', '/'], ['/library?x=1', '/library?x=1'], ['/go/library/' + 'a'.repeat(32), '/go/library/' + 'a'.repeat(32)], ['/confirm#frag', '/confirm']]) {
    assert.equal((await flow({}, { returnTo: rt })).res.headers.get('location'), want);
  }
});

test('returnTo cannot be swapped at the callback: only the one sealed at login counts', async () => {
  const net = network(), d = mkDeps(net), env = directEnv(), l = await login(env, d, '/library');
  net.idToken = await idToken({ nonce: l.nonce });
  const forged = l.state.split('.')[0] + '.' + b64u('https://evil.example');
  const res = await run(get('/auth/callback?code=c&state=' + encodeURIComponent(forged), { cookie: l.cookie }), env, d);
  assert.equal(res.status, 400); BAD_COOKIE_FREE(res);
});

// ---- logout
test('logout needs the exact Origin, clears the session, and redirects to /', async () => {
  const env = directEnv(), d = mkDeps(network()), cookie = await sessionCookie();
  for (const headers of [{}, { Origin: 'https://evil.example' }, { Origin: ORIGIN + '.evil.example' }, { Origin: 'null' }]) {
    const res = await run(post('/auth/logout', { cookie, headers }), env, d);
    assert.equal(res.status, 403); assert.equal(setCookies(res).length, 0);
  }
  const res = await run(post('/auth/logout', { cookie, headers: { Origin: ORIGIN } }), env, d);
  assert.equal(res.status, 303); assert.equal(res.headers.get('location'), '/');
  const c = setCookies(res).find(x => x.startsWith(`__Host-${SESSION_COOKIE}=`));
  assert.ok(/^__Host-atlas_session=;/.test(c) && /Max-Age=0/.test(c));
});

// ---- 3. identity from the session cookie only
test('no session: a page GET goes to /auth/login with returnTo, an API call is 401', async () => {
  const env = directEnv(), d = mkDeps(network());
  const page = await run(get('/', { headers: { accept: 'text/html,application/xhtml+xml' } }), env, d);
  assert.equal(page.status, 302); assert.equal(page.headers.get('location'), '/auth/login?returnTo=%2F');
  const deep = await run(get('/go/library/' + 'a'.repeat(32) + '?q=1', { headers: { accept: 'text/html' } }), env, d);
  assert.equal(deep.headers.get('location'), '/auth/login?returnTo=' + encodeURIComponent('/go/library/' + 'a'.repeat(32) + '?q=1'));
  const api = await run(get('/api/bootstrap', { headers: { accept: 'application/json' } }), env, d);
  assert.equal(api.status, 401); assert.equal(api.headers.get('location'), null);
  const apiHtml = await run(get('/api/bootstrap', { headers: { accept: 'text/html' } }), env, d);
  assert.equal(apiHtml.status, 401, 'an /api/ path never redirects');
});

test('session cookie tamper, wrong secret, expiry, removed tenant, lost role: all sign the person out', async () => {
  const env = directEnv(), d = mkDeps(network()), html = { accept: 'text/html' };
  const good = await sessionCookie();
  assert.equal((await run(get('/', { cookie: good, headers: html }), env, d)).status, 200);
  const tampered = good.slice(0, -3) + (good.endsWith('AAA') ? 'BBB' : 'AAA');
  const bodyTampered = good.replace(/=[^.]+\./, m => '=' + 'x' + m.slice(1));
  const cases = [tampered, bodyTampered, await sessionCookie({}, 'another-secret-another-secret-0123456789'), await sessionCookie({}, SECRET, { now: () => NOW - 9 * 3_600_000 }),
    await sessionCookie({ sub: `${TID2}:${OID}`, tid: TID2 }), await sessionCookie({ sub: `${TID}:${OID}`, oid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }), `__Host-${SESSION_COOKIE}=`, 'atlas_session=' + good.split('=')[1]];
  for (const cookie of cases) {
    const res = await run(get('/', { cookie, headers: html }), env, d);
    assert.equal(res.status, 302, cookie.slice(0, 40)); assert.match(res.headers.get('location'), /^\/auth\/login/);
    assert.equal((await run(get('/api/bootstrap', { cookie }), env, d)).status, 401);
  }
  const needsRole = directEnv({ ENTRA_REQUIRED_ROLE: 'ATLAS.Interview' });
  assert.equal((await run(get('/', { cookie: await sessionCookie({ roles: [] }), headers: html }), needsRole, d)).status, 302, 'a session without the required role is refused on every request');
  assert.equal((await run(get('/', { cookie: await sessionCookie({ roles: ['ATLAS.Interview'] }), headers: html }), needsRole, d)).status, 200);
});

test('a session cookie is not a transient cookie and vice versa', async () => {
  const env = directEnv(), d = mkDeps(network()), s = (await sessionCookie()).split('=')[1];
  const res = await run(get('/api/bootstrap', { cookie: `__Host-${TRANSIENT_COOKIE}=${s}` }), env, d);
  assert.equal(res.status, 401);
});

test('the cf-access-jwt-assertion header is ignored in entra-direct (and honoured in entra)', async () => {
  const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const jwk = { ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: 'k1' };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ keys: [jwk] }));
  try {
    const now = Math.floor(Date.now() / 1000), enc = o => Buffer.from(JSON.stringify(o)).toString('base64url');
    const input = enc({ alg: 'RS256', kid: 'k1' }) + '.' + enc({ aud: ['aud-1'], iss: 'https://team.cloudflareaccess.com', sub: 's', email: 'ada@example.com', exp: now + 600, iat: now, custom: { tid: TID, oid: OID, roles: ['ATLAS.Reviewer'] } });
    const jwt = input + '.' + Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new TextEncoder().encode(input))).toString('base64url');
    const base = { ...directEnv(), ACCESS_AUD: 'aud-1', ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com' }, hdr = { 'cf-access-jwt-assertion': jwt };
    assert.equal((await run(get('/api/bootstrap', { headers: hdr }), { ...base, IDENTITY_SOURCE: 'entra' }, mkDeps(network()))).status, 200, 'control: the same token is valid in entra mode');
    const res = await run(get('/api/bootstrap', { headers: hdr }), base, mkDeps(network()));
    assert.equal(res.status, 401);
    const page = await run(get('/', { headers: { ...hdr, accept: 'text/html' } }), base, mkDeps(network()));
    assert.equal(page.status, 302);
  } finally { globalThis.fetch = realFetch; }
});

test('CSRF and Origin rules for cookie-authenticated unsafe methods are unchanged', async () => {
  const env = directEnv(), d = mkDeps(network()), cookie = await sessionCookie();
  assert.equal((await run(post('/api/consent', { cookie, body: '{}' }), env, d)).status, 403);
  assert.equal((await run(post('/api/consent', { cookie, headers: { Origin: ORIGIN }, body: '{}' }), env, d)).status, 403, 'Origin without the CSRF header');
  assert.equal((await run(post('/api/consent', { cookie, headers: { Origin: ORIGIN, 'X-Atlas-CSRF': 'wrong' }, body: '{}' }), env, d)).status, 403);
  const boot = await (await run(get('/api/bootstrap', { cookie }), env, d)).json();
  const ok = await run(post('/api/consent', { cookie, headers: { Origin: ORIGIN, 'X-Atlas-CSRF': boot.csrf }, body: '{}' }), env, d);
  assert.notEqual(ok.status, 403);
});

// ---- fail closed
test('missing configuration answers 503 with setting names only, and signs nobody in', async () => {
  const cookie = await sessionCookie(), d = mkDeps(network());
  const cases = [['ENTRA_CLIENT_ID', {}], ['ENTRA_CLIENT_SECRET', {}], ['SESSION_SECRET', {}], ['SESSION_SECRET', { SESSION_SECRET: 'too-short-for-hmac' }], ['ENTRA_TENANTS', {}], ['ENTRA_TENANTS', { ENTRA_TENANTS: ' , ' }]];
  for (const [name, set] of cases) {
    const env = directEnv({ [name]: undefined, ...set });
    for (const req of [get('/', { cookie, headers: { accept: 'text/html' } }), get('/api/bootstrap', { cookie }), get('/auth/login'), get('/auth/callback?code=c&state=s')]) {
      const res = await run(req, env, d);
      assert.equal(res.status, 503, `${name} ${req.url}`);
      const body = await res.json();
      assert.equal(body.code, 'ENTRA_CONFIG'); assert.ok(body.missing.includes(name));
      const text = JSON.stringify(body);
      assert.ok(!text.includes(SECRET) && !text.includes(CLIENT_SECRET) && !text.includes('too-short-for-hmac'));
      assert.equal(setCookies(res).length, 0);
    }
  }
});

// ---- other modes
test('entraMode is true for entra and entra-direct only', () => {
  assert.equal(entraMode({ IDENTITY_SOURCE: 'entra' }), true); assert.equal(entraMode({ IDENTITY_SOURCE: 'entra-direct' }), true);
  for (const v of [undefined, '', 'access', 'Entra', 'entra-direct ', 'entra_direct']) assert.equal(entraMode({ IDENTITY_SOURCE: v }), false, String(v));
  assert.equal(entraMode({}), false); assert.equal(entraMode(undefined), false);
});

test('default and entra modes: /auth/* is not a route, no redirect to sign-in, a missing Access token is still 401', async () => {
  const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const jwk = { ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: 'k2' };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ keys: [jwk] }));
  try {
    const now = Math.floor(Date.now() / 1000), enc = o => Buffer.from(JSON.stringify(o)).toString('base64url');
    const input = enc({ alg: 'RS256', kid: 'k2' }) + '.' + enc({ aud: ['aud-2'], iss: 'https://team2.cloudflareaccess.com', sub: 'user-abc', email: 'tony@example.com', exp: now + 600, iat: now, custom: { tid: TID, oid: OID, roles: [] } });
    const jwt = input + '.' + Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new TextEncoder().encode(input))).toString('base64url');
    for (const source of [undefined, 'entra']) {
      const env = { ORIGIN, CSRF_SECRET: 'c', LOG_SALT: 's', ACCESS_AUD: 'aud-2', ACCESS_TEAM_DOMAIN: 'team2.cloudflareaccess.com', ENTRA_TENANTS: TID, INTERVIEW: allowLimit(), ...(source ? { IDENTITY_SOURCE: source } : {}) };
      for (const path of ['/auth/login', '/auth/callback?code=c&state=s', '/auth/logout']) {
        const res = await run(get(path, { headers: { 'cf-access-jwt-assertion': jwt, accept: 'application/json' } }), env, mkDeps(network()));
        assert.equal(res.status, 404, `${source} ${path}`); assert.equal(res.headers.get('location'), null);
      }
      const none = await run(get('/', { headers: { accept: 'text/html' } }), env, mkDeps(network()));
      assert.equal(none.status, 401); assert.equal(none.headers.get('location'), null);
      assert.equal((await run(get('/auth/login', { headers: { accept: 'text/html' } }), env, mkDeps(network()))).status, 401);
    }
  } finally { globalThis.fetch = realFetch; }
});
