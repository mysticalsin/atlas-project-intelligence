// ATL-125 wiring: direct Microsoft Entra sign-in for IDENTITY_SOURCE=entra-direct. The crypto lives in entra.js; this file is the Worker side:
// configuration gate, /auth/login, /auth/callback, /auth/logout, and reading the signed session cookie into the same `who` the Access path builds.
// Never logs or stores an id token, access token or secret; every refusal carries a fixed code only.
import { authorizeUrl, entraVerifier, exchangeCode, EntraError, openSession, pkcePair, randomToken, readCookie, sealSession, sealTransient, takeTransient, tokenUrl, cookieHeader, clearCookieHeader, SESSION_COOKIE, TRANSIENT_COOKIE } from './entra.js';
import { baseSecurityHeaders, DATA_CSP } from './security-headers.js';
import { timingSafe } from './timing-safe.js';
import { elevatedRole } from './authz.js';

// Production uses egress's default fetch (the global, read at call time) and the clock. Tests pass { fetch, now } through handle's `entra` option.
export const DEFAULT_DEPS = Object.freeze({ fetch: undefined, now: () => Date.now() }); // fetch: egress.js reads the global fetch at call time

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const csv = v => String(v ?? '').split(',').map(s => s.trim()).filter(Boolean);
export const tenantList = env => csv(env?.ENTRA_TENANTS).map(t => t.toLowerCase());

// One verifier per isolate and configuration: it keeps the per-tenant key cache, so it must not be rebuilt for every request.
const verifiers = new WeakMap();
export function verifierFor(deps, tenants, audiences) {
  const key = JSON.stringify([tenants, audiences]);
  let byConfig = verifiers.get(deps);
  if (!byConfig) verifiers.set(deps, byConfig = new Map());
  let v = byConfig.get(key);
  if (!v) {
    if (byConfig.size >= 8) byConfig.clear();
    byConfig.set(key, v = entraVerifier({ fetch: deps.fetch, now: deps.now, tenants, audiences }));
  }
  return v;
}

// Names of the settings that are missing or unusable (never their values).
export function directMissing(env) {
  const missing = [];
  if (!String(env?.ENTRA_CLIENT_ID ?? '').trim()) missing.push('ENTRA_CLIENT_ID');
  if (!String(env?.ENTRA_CLIENT_SECRET ?? '').trim()) missing.push('ENTRA_CLIENT_SECRET');
  if (typeof env?.SESSION_SECRET !== 'string' || env.SESSION_SECRET.length < 32) missing.push('SESSION_SECRET');
  const tenants = tenantList(env);
  if (!tenants.length || !tenants.every(t => UUID.test(t))) missing.push('ENTRA_TENANTS');
  return missing;
}

const H = extra => ({ ...baseSecurityHeaders(), 'Content-Security-Policy': DATA_CSP, ...extra });
const jsonRes = (status, body, extra) => new Response(JSON.stringify(body), { status, headers: H({ 'Content-Type': 'application/json', ...extra }) });
export const configRefusal = missing => jsonRes(503, { error: 'Entra sign-in is not configured on this deployment. Nobody is signed in.', code: 'ENTRA_CONFIG', missing });

const ttlOf = env => { const n = Math.floor(Number(env?.ENTRA_SESSION_TTL_SECONDS)); return Number.isFinite(n) && n >= 60 ? Math.min(n, 604800) : 28800; };

// A same-origin relative path or '/'. Rejects absolute URLs, '//', backslashes, control characters, encoded controls and loops into /auth.
export function safeReturnTo(value, origin) {
  const v = typeof value === 'string' ? value : '';
  if (v.length < 1 || v.length > 512 || !/^\/[\x21-\x7e]*$/.test(v) || v[1] === '/' || v.includes('\\')) return '/';
  if (/%(?:[01][0-9a-f]|7f|5c)/i.test(v)) return '/';
  if (v === '/auth' || /^\/auth[/?#]/.test(v)) return '/';
  try {
    const u = new URL(v, origin);
    // Check the RESOLVED path too: dot segments ('/.//evil.com', '/x/%2e%2e//evil.com') resolve to '//evil.com' or back into /auth (review M1).
    if (u.origin !== origin || u.pathname.startsWith('//') || u.pathname.includes('\\') || /^\/auth(?:[/?#]|$)/.test(u.pathname)) return '/';
    return u.pathname + u.search;
  } catch { return '/'; }
}
const b64u = s => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => { try { return atob(String(s).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(s).length + 3) % 4)); } catch { return ''; } };

const refuse = (slog, status, code, extra = {}) => {
  slog.log('authn_fail', 'SIGNIN:' + code, status);
  return jsonRes(status, { error: 'Sign-in failed.', code: 'SIGNIN_' + code }, extra);
};
const HTTP_FOR = { jwks_unavailable: 503, token_exchange_failed: 502, bad_config: 503 };

// Handles /auth/*. Returns null for any other path. Only called when IDENTITY_SOURCE=entra-direct and the configuration is complete.
export async function authRoutes(request, { env, deps = DEFAULT_DEPS, identityOf, slog }) {
  const url = new URL(request.url), path = url.pathname, origin = env.ORIGIN, method = request.method;
  if (path !== '/auth/login' && path !== '/auth/callback' && path !== '/auth/logout') return path.startsWith('/auth/') || path === '/auth' ? jsonRes(404, { error: 'Not found.' }) : null;
  const allowed = path === '/auth/logout' ? 'POST' : 'GET';
  if (method !== allowed) return jsonRes(405, { error: 'Method not allowed.' }, { Allow: allowed });
  const secret = env.SESSION_SECRET, tenants = tenantList(env), redirectUri = origin + '/auth/callback';

  if (path === '/auth/logout') {
    // A state-changing request: same-origin only (the Origin header must equal the configured origin exactly).
    if (request.headers.get('Origin') !== origin) { slog.log('origin_fail', 'ORIGIN_MISMATCH', 403); return jsonRes(403, { error: 'Invalid request origin or session token.' }); }
    // ENTRA_SIGNOUT=entra also ends the Microsoft session (and so the person's other Microsoft web sign-ins in that browser); the default
    // signs out of ATLAS only. post_logout_redirect_uri must be registered on the app (UNVERIFIED: Entra's exact matching rule).
    const seg = tenants.length === 1 ? tenants[0] : 'organizations';
    const location = env.ENTRA_SIGNOUT === 'entra' ? `https://login.microsoftonline.com/${seg}/oauth2/v2.0/logout?post_logout_redirect_uri=${encodeURIComponent(origin + '/')}` : '/';
    return new Response(null, { status: 303, headers: H({ Location: location, 'Set-Cookie': clearCookieHeader(SESSION_COOKIE) }) });
  }

  if (path === '/auth/login') {
    const returnTo = safeReturnTo(url.searchParams.get('returnTo'), origin);
    const state = randomToken(24) + '.' + b64u(returnTo), nonce = randomToken(32), { codeVerifier, codeChallenge } = await pkcePair();
    const sealed = await sealTransient(secret, { state, nonce, codeVerifier }, { now: deps.now });
    const location = authorizeUrl({ tenantSegment: tenants.length === 1 ? tenants[0] : 'organizations', clientId: env.ENTRA_CLIENT_ID, redirectUri, state, nonce, codeChallenge, scopes: ['openid', 'profile', 'email'] });
    return new Response(null, { status: 302, headers: H({ Location: location, 'Set-Cookie': cookieHeader(TRANSIENT_COOKIE, sealed, { maxAge: 600 }) }) });
  }

  // /auth/callback. The transient cookie is single use: cleared on every answer, valid or not.
  const { data, clear } = await takeTransient(secret, request.headers.get('cookie') || '', { now: deps.now });
  const done = res => { res.headers.append('Set-Cookie', clear); return res; };
  const q = url.searchParams, state = q.get('state'), code = q.get('code');
  if (!data) return done(refuse(slog, 400, 'EXPIRED'));
  if (q.has('error')) return done(refuse(slog, 400, 'ENTRA_ERROR')); // the error text and description are never read or echoed
  if (!state || !code) return done(refuse(slog, 400, 'NO_CODE'));
  if (state.length !== data.state.length || !timingSafe(state, data.state)) return done(refuse(slog, 400, 'STATE'));
  let verified;
  try {
    const idToken = await exchangeCode({ fetch: deps.fetch, tokenUrl: tokenUrl(tenants.length === 1 ? tenants[0] : 'organizations'), clientId: env.ENTRA_CLIENT_ID, clientSecret: env.ENTRA_CLIENT_SECRET, code, redirectUri, codeVerifier: data.codeVerifier });
    verified = await verifierFor(deps, tenants, [env.ENTRA_CLIENT_ID]).verify(idToken, { kind: 'id', nonce: data.nonce });
  } catch (e) {
    const c = e instanceof EntraError ? e.code : 'bad_token';
    return done(refuse(slog, HTTP_FOR[c] || 403, c.toUpperCase()));
  }
  // The same tenant and required-role rules entraIdentity applies to an Access token.
  const who = identityOf({ email: verified.email, custom: { tid: verified.tid, oid: verified.oid, roles: verified.roles } });
  if (!who) return done(refuse(slog, 403, 'MISSING_ROLE'));
  const session = await sealSession(secret, { sub: who.sub, tid: verified.tid, oid: verified.oid, email: verified.email, name: verified.name, roles: verified.roles }, { ttlSeconds: ttlOf(env), now: deps.now });
  const returnTo = safeReturnTo(unb64u(data.state.split('.')[1] || ''), origin);
  const res = new Response(null, { status: 302, headers: H({ Location: returnTo }) });
  res.headers.append('Set-Cookie', cookieHeader(SESSION_COOKIE, session, { maxAge: ttlOf(env) }));
  return done(res);
}

// The signed session cookie as the same `who` the Access path builds ({ sub: tid:oid, email, roles }, plus the name for the sign-in claims).
// The allow-list and the required role are applied on every request, so removing a tenant or a role ends the session at once.
// The Cloudflare Access header is not read here.
const elevatedMax = env => { const n = Math.floor(Number(env?.ENTRA_ELEVATED_MAX_SECONDS)); return Number.isFinite(n) && n >= 300 ? Math.min(n, ttlOf(env)) : Math.min(3600, ttlOf(env)); };
const nowSeconds = deps => Math.floor((typeof deps?.now === 'function' ? deps.now() : Date.now()) / 1000);
export async function sessionIdentity(request, { env, deps = DEFAULT_DEPS, identityOf }) {
  const s = await openSession(env.SESSION_SECRET, readCookie(request.headers.get('cookie') || '', SESSION_COOKIE), { now: deps.now });
  if (!s || typeof s.tid !== 'string' || typeof s.oid !== 'string') return null;
  const who = identityOf({ email: s.email, custom: { tid: s.tid, oid: s.oid, roles: s.roles } });
  if (!who || who.sub !== String(s.sub || '').toLowerCase()) return null;
  // Roles are fixed at sign-in. A session that grants admin, reviewer or presales is short (ENTRA_ELEVATED_MAX_SECONDS, default one hour),
  // so a role removed in Entra stops working within that time; the new sign-in is usually silent through Entra single sign-on.
  if (elevatedRole(env, who) && nowSeconds(deps) - Number(s.iat || 0) > elevatedMax(env)) return null;
  return { ...who, name: typeof s.name === 'string' ? s.name : '' };
}

export const wantsHtmlPage = request => request.method === 'GET' && !/^\/(api|auth)(\/|$)/.test(new URL(request.url).pathname) && /text\/html/i.test(request.headers.get('accept') || '');
export const loginRedirect = request => {
  const u = new URL(request.url);
  return new Response(null, { status: 302, headers: H({ Location: '/auth/login?returnTo=' + encodeURIComponent(u.pathname + u.search) }) });
};
