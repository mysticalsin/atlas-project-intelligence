// ATL-125a: standalone Microsoft Entra ID module. BUILT, NOT WIRED: nothing imports this yet.
// Pure and dependency-injected (fetch, now); WebCrypto only; no network of its own.
//  1. entraVerifier: Entra v2 JWT validation shared by every caller (sign-in id tokens, API/MCP access tokens).
//  2. Direct OIDC helpers: authorization code + PKCE S256 for a confidential client.
//  3. Signed session and transient (pre-login) cookies, plus the cookie attribute builder.
// Errors are EntraError with a short `code` and a fixed message: never a token, claim, secret or response body.
import { timingSafe } from './timing-safe.js';
import { egress } from './egress.js';

const enc = new TextEncoder(), dec = new TextDecoder();
const AUTHORITY = 'https://login.microsoftonline.com';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const B64URL = /^[A-Za-z0-9_-]*$/;
const SKEW_S = 120;

export class EntraError extends Error {
  constructor(code) { super('entra: ' + code); this.name = 'EntraError'; this.code = code; }
}
const fail = code => { throw new EntraError(code); };

const toB64url = buf => { let s = ''; for (const b of new Uint8Array(buf)) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const fromB64url = s => {
  if (typeof s !== 'string' || !B64URL.test(s) || s.length % 4 === 1) return null;
  try { return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0)); } catch { return null; }
};
const parseJson = s => { const b = fromB64url(s); if (!b) return null; try { const o = JSON.parse(dec.decode(b)); return o && typeof o === 'object' && !Array.isArray(o) ? o : null; } catch { return null; } };
const list = v => (Array.isArray(v) ? v : String(v ?? '').split(',')).map(x => String(x).trim().toLowerCase()).filter(Boolean);
const nowMs = n => (typeof n === 'function' ? n() : typeof n === 'number' ? n : Date.now());

// ---------------------------------------------------------------- 1. token validation
// One client id is one audience whatever the letter case of its UUID (as atlas_voice/identity.py). Any other text,
// including braces, urn:uuid: or bare hex, must match exactly.
const sameAudience = (heard, configured) => heard === configured || (UUID.test(heard) && UUID.test(configured) && heard.toLowerCase() === configured.toLowerCase());

export function entraVerifier({ fetch: doFetch, now = Date.now, tenants, audiences, cacheMs = 3_600_000, minRefetchMs = 30_000, timeoutMs } = {}) {
  const allowed = new Set(list(tenants));
  const auds = (Array.isArray(audiences) ? audiences : String(audiences ?? '').split(',')).map(a => String(a).trim()).filter(Boolean);
  const states = new Map(); // tid -> { keys: Map kid -> jwk, crypto: Map kid -> CryptoKey, at, lastFetch, lastFail, inflight }

  const refresh = (tid, s) => s.inflight ??= (async () => {
    const t = now();
    s.lastFetch = t;
    try {
      const r = await egress('entra', 'jwks', `${AUTHORITY}/${tid}/discovery/v2.0/keys`, {}, { fetch: doFetch, timeoutMs, log: false }); // ATL-15: 10 s, no retry, never switched off
      const keys = r && r.ok ? (await r.json())?.keys : null;
      const usable = Array.isArray(keys) ? keys.filter(k => k && k.kty === 'RSA' && typeof k.kid === 'string' && (!k.alg || k.alg === 'RS256')) : [];
      if (!usable.length) throw new Error('empty');
      s.keys = new Map(usable.map(k => [k.kid, k])); s.crypto = new Map(); s.at = t; s.lastFail = undefined;
    } catch { s.lastFail = t; } // keep the previous keys; a bad directory never replaces a good cache
    finally { s.inflight = undefined; }
  })();

  async function keyFor(tid, kid) {
    let s = states.get(tid);
    if (!s) states.set(tid, s = { keys: null, crypto: new Map() });
    const t = now();
    if (!s.keys) { if (s.inflight || s.lastFail === undefined || t - s.lastFail >= minRefetchMs) await refresh(tid, s); }
    else if (t - s.at >= cacheMs && (s.lastFail === undefined || t - s.lastFail >= minRefetchMs)) await refresh(tid, s);
    if (s.inflight) await s.inflight;
    if (!s.keys) fail('jwks_unavailable');
    let jwk = s.keys.get(kid);
    if (!jwk && (s.lastFetch === undefined || now() - s.lastFetch >= minRefetchMs)) { await refresh(tid, s); jwk = s.keys?.get(kid); }
    if (!jwk) fail('unknown_kid');
    let ck = s.crypto.get(kid);
    if (!ck) {
      try { ck = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']); } catch { fail('bad_sig'); }
      s.crypto.set(kid, ck);
    }
    return ck;
  }

  async function verify(token, { kind, nonce, requiredRoles } = {}) {
    if (kind !== 'id' && kind !== 'access') fail('bad_config');
    if (typeof token !== 'string') fail('bad_token');
    const parts = token.split('.');
    if (parts.length !== 3) fail('bad_token');
    const header = parseJson(parts[0]), payload = parseJson(parts[1]);
    if (!header || !payload) fail('bad_token');
    if (header.alg !== 'RS256') fail('bad_alg'); // before any key lookup: rejects none, HS*, every other algorithm
    if (typeof header.kid !== 'string' || !parts[2]) fail('bad_token');
    const sig = fromB64url(parts[2]);
    if (!sig || !sig.length) fail('bad_token');

    // The tenant comes from the token's own tid, then must be on the allow-list before any key is fetched.
    const tid = typeof payload.tid === 'string' ? payload.tid.toLowerCase() : '';
    if (!UUID.test(tid) || !allowed.has(tid)) fail('tenant_not_allowed');
    if (payload.iss !== `${AUTHORITY}/${tid}/v2.0`) fail('bad_iss');

    const ck = await keyFor(tid, header.kid);
    let ok = false;
    try { ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', ck, sig, enc.encode(parts[0] + '.' + parts[1])); } catch { ok = false; }
    if (!ok) fail('bad_sig');

    if (payload.ver !== '2.0') fail('bad_version');
    const tokenAud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!tokenAud.some(a => typeof a === 'string' && auds.some(c => sameAudience(a, c)))) fail('bad_aud');
    const s = nowMs(now) / 1000, num = v => typeof v === 'number' && Number.isFinite(v);
    if (!num(payload.exp) || s > payload.exp + SKEW_S) fail('expired');
    if ((payload.nbf !== undefined && (!num(payload.nbf) || payload.nbf > s + SKEW_S)) || (payload.iat !== undefined && (!num(payload.iat) || payload.iat > s + SKEW_S))) fail('not_yet_valid');
    const oid = typeof payload.oid === 'string' ? payload.oid.toLowerCase() : '';
    if (!UUID.test(oid)) fail('bad_claims');

    if (kind === 'id' && !(typeof nonce === 'string' && nonce && typeof payload.nonce === 'string' && payload.nonce.length === nonce.length && timingSafe(payload.nonce, nonce))) fail('bad_nonce');
    // An id token carries the sign-in nonce; an API access token never needs one. Refusing it keeps an id token from passing as an access
    // token when both share an audience (review L4).
    if (kind === 'access' && payload.nonce !== undefined) fail('bad_token');
    const roles = Array.isArray(payload.roles) ? payload.roles.filter(r => typeof r === 'string') : [];
    if (kind === 'access' && requiredRoles?.length && !requiredRoles.some(r => roles.includes(r))) fail('missing_role');
    const scp = typeof payload.scp === 'string' ? payload.scp.split(/\s+/).filter(Boolean) : [];
    const azp = typeof payload.azp === 'string' ? payload.azp : typeof payload.appid === 'string' ? payload.appid : null;
    // idtyp is the explicit marker; without it an access token that carries no delegated scope is treated as app-only.
    const appOnly = kind === 'access' && (payload.idtyp === 'app' || (payload.idtyp !== 'user' && !scp.length));
    return {
      tid, oid, subject: `${tid}:${oid}`,
      email: String(payload.email || payload.preferred_username || ''), name: String(payload.name || ''),
      roles, scp, azp, idtyp: typeof payload.idtyp === 'string' ? payload.idtyp : null, appOnly,
    };
  }
  return { verify };
}

// ---------------------------------------------------------------- 2. direct OIDC (code + PKCE S256)
export const randomToken = (bytes = 32) => toB64url(crypto.getRandomValues(new Uint8Array(bytes)));
export async function pkceChallenge(verifier) { return toB64url(await crypto.subtle.digest('SHA-256', enc.encode(verifier))); }
export async function pkcePair() { const codeVerifier = randomToken(32); return { codeVerifier, codeChallenge: await pkceChallenge(codeVerifier) }; }

const segmentOk = seg => seg === 'organizations' || (typeof seg === 'string' && UUID.test(seg));
const redirectOk = u => { try { const x = new URL(u); return x.protocol === 'https:' || (x.protocol === 'http:' && (x.hostname === 'localhost' || x.hostname === '127.0.0.1')); } catch { return false; } };
export const tokenUrl = tenantSegment => { if (!segmentOk(tenantSegment)) fail('bad_config'); return `${AUTHORITY}/${tenantSegment}/oauth2/v2.0/token`; };

export function authorizeUrl({ tenantSegment, clientId, redirectUri, state, nonce, codeChallenge, scopes = ['openid', 'profile', 'email', 'offline_access'] } = {}) {
  if (!segmentOk(tenantSegment) || !clientId || !redirectOk(redirectUri) || !state || !nonce || !codeChallenge) fail('bad_config');
  const q = { client_id: clientId, response_type: 'code', redirect_uri: redirectUri, response_mode: 'query', scope: scopes.join(' '), state, nonce, code_challenge: codeChallenge, code_challenge_method: 'S256' };
  return `${AUTHORITY}/${tenantSegment}/oauth2/v2.0/authorize?` + Object.entries(q).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
}

// Returns the id token string only. The caller verifies it with entraVerifier (kind 'id', the stored nonce).
export async function exchangeCode({ fetch: doFetch, tokenUrl: url, clientId, clientSecret, code, redirectUri, codeVerifier, timeoutMs } = {}) {
  if (typeof url !== 'string' || !url.startsWith('https://') || !clientId || !clientSecret || !code || !redirectUri || !codeVerifier) fail('bad_config');
  const body = new URLSearchParams({ client_id: clientId, client_secret: clientSecret, grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: codeVerifier }).toString();
  let idToken;
  try {
    // ATL-15: 10 s timeout, never retried (a code is single use), never switched off.
    const r = await egress('entra', 'token', url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body }, { fetch: doFetch, timeoutMs, log: false });
    if (r && r.ok) idToken = (await r.json())?.id_token;
  } catch { /* fall through to the single generic error: the cause could contain the secret */ }
  if (typeof idToken !== 'string' || idToken.split('.').length !== 3) fail('token_exchange_failed');
  return idToken;
}

// ---------------------------------------------------------------- 3. cookies
export const SESSION_COOKIE = 'atlas_session';
export const TRANSIENT_COOKIE = 'atlas_login';
const TRANSIENT_TTL_S = 600;

async function mac(secret, context, data) {
  if (typeof secret !== 'string' || secret.length < 32) fail('bad_config');
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toB64url(await crypto.subtle.sign('HMAC', key, enc.encode(context + ':' + data)));
}
async function seal(secret, context, obj) {
  const body = toB64url(enc.encode(JSON.stringify(obj)));
  return body + '.' + await mac(secret, context, body);
}
async function open(secret, context, cookie, now) {
  try {
    if (typeof cookie !== 'string') return null;
    const parts = cookie.split('.');
    if (parts.length !== 2) return null;
    const expected = await mac(secret, context, parts[0]);
    if (parts[1].length !== expected.length || !timingSafe(parts[1], expected)) return null;
    const p = parseJson(parts[0]);
    if (!p || typeof p.exp !== 'number' || nowMs(now) / 1000 >= p.exp) return null;
    return p;
  } catch { return null; }
}

export async function sealSession(secret, payload, { ttlSeconds = 28_800, now } = {}) {
  const iat = Math.floor(nowMs(now) / 1000);
  const { sub, tid, oid, email, name, roles } = payload || {};
  return seal(secret, 'atlas-session-v1', { sub, tid, oid, email, name, roles: Array.isArray(roles) ? roles : [], iat, exp: iat + ttlSeconds });
}
export async function openSession(secret, cookie, { now } = {}) {
  const p = await open(secret, 'atlas-session-v1', cookie, now);
  if (!p) return null;
  const { sub, tid, oid, email, name, roles, iat, exp } = p;
  return { sub, tid, oid, email, name, roles, iat, exp };
}

export async function sealTransient(secret, { state, nonce, codeVerifier } = {}, { now } = {}) {
  const iat = Math.floor(nowMs(now) / 1000);
  return seal(secret, 'atlas-transient-v1', { state, nonce, codeVerifier, iat, exp: iat + TRANSIENT_TTL_S });
}
// One use: returns the data together with the Set-Cookie value that deletes it. The caller must send `clear`
// on the callback response whether or not the data was valid. (Cookie-only: strict server-side single use would need state.)
export async function takeTransient(secret, cookieHeader, { now } = {}) {
  const p = await open(secret, 'atlas-transient-v1', readCookie(cookieHeader, TRANSIENT_COOKIE), now);
  const clear = clearCookieHeader(TRANSIENT_COOKIE);
  if (!p || typeof p.state !== 'string' || typeof p.nonce !== 'string' || typeof p.codeVerifier !== 'string') return { data: null, clear };
  return { data: { state: p.state, nonce: p.nonce, codeVerifier: p.codeVerifier }, clear };
}

const COOKIE_NAME = /^[A-Za-z0-9_]+$/, COOKIE_VALUE = /^[A-Za-z0-9._~-]*$/;
const ATTRS = 'Path=/; Secure; HttpOnly; SameSite=Lax';
export function cookieHeader(name, value, { maxAge } = {}) {
  if (!COOKIE_NAME.test(name || '') || !COOKIE_VALUE.test(value ?? '') || !Number.isInteger(maxAge) || maxAge < 0) fail('bad_config');
  return `__Host-${name}=${value}; Max-Age=${maxAge}; ${ATTRS}`;
}
export const clearCookieHeader = name => cookieHeader(name, '', { maxAge: 0 });
export function readCookie(header, name) {
  if (typeof header !== 'string') return null;
  const want = `__Host-${name}=`;
  for (const part of header.split(';')) { const c = part.trim(); if (c.startsWith(want)) return c.slice(want.length); }
  return null;
}
