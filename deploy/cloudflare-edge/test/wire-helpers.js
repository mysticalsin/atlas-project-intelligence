// Test-only helpers for the Worker wiring of ATL-125 (direct Entra sign-in) and ATL-124 (/api/v1 + MCP): a full Worker `handle` harness
// with a fake token endpoint, fake JWKS, a fake INTERVIEW limiter and a fake LIBRARY namespace backed by the real library routes.
import { handle } from '../src/app.js';
import { libraryRoutes } from '../src/library-routes.js';
import { sealSession, sealTransient, SESSION_COOKIE, TRANSIENT_COOKIE } from '../src/entra.js';
import { makeKey, sign, claims, TID, TID2, OID, CLIENT, NOW } from './entra-helpers.js';
import { seededLibrary } from './api-helpers.js';
import { sqlOf } from './hold.js';

export { TID, TID2, OID, CLIENT, NOW };
export const ORIGIN = 'https://atlas.example.test';
export const SECRET = 'test-session-secret-0123456789abcdef-not-real';
export const CLIENT_SECRET = 'test-client-secret-not-real';
export const PAGE = '<script id="atlas-runtime" type="application/json">{}</script><script>/* page */</script></body>';
export const KEY = await makeKey('wire-kid');
export const b64u = s => Buffer.from(s).toString('base64url');

// Fake network: JWKS for every tenant, and the token endpoint. `net.idToken` decides what the token endpoint returns.
export function network({ keys = [KEY], tokenStatus = 200 } = {}) {
  const net = { calls: [], bodies: [], idToken: null };
  net.fetch = async (url, init = {}) => {
    const u = String(url); net.calls.push(u);
    if (/\/discovery\/v2\.0\/keys$/.test(u)) return { ok: true, status: 200, json: async () => ({ keys: keys.map(k => k.jwk) }) };
    if (/\/oauth2\/v2\.0\/token$/.test(u)) { net.bodies.push(String(init.body || '')); return { ok: tokenStatus === 200, status: tokenStatus, json: async () => ({ id_token: net.idToken, access_token: 'must-never-be-kept', token_type: 'Bearer' }) }; }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return net;
}

export const allowLimit = () => { const calls = []; return { calls, idFromName: n => n, get: name => ({ fetch: async r => { calls.push({ name, body: JSON.parse(await r.clone().text()) }); return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }); } }) }; };
// A limiter DO that refuses with 429 once `after` calls were made.
export const tightLimit = after => { let n = 0; return { idFromName: x => x, get: () => ({ fetch: async () => (++n > after ? new Response('{"ok":false,"retryAfter":42}', { status: 429, headers: { 'content-type': 'application/json' } }) : new Response('{"ok":true}', { status: 200 })) }) }; };

export const directEnv = (over = {}) => ({
  ORIGIN, CSRF_SECRET: 'csrf-test-secret', LOG_SALT: 'synthetic-log-salt', IDENTITY_SOURCE: 'entra-direct', ENTRA_CLIENT_ID: CLIENT, ENTRA_CLIENT_SECRET: CLIENT_SECRET,
  SESSION_SECRET: SECRET, ENTRA_TENANTS: TID, INTERVIEW: allowLimit(), ...over,
});

export const idToken = (over = {}) => sign(KEY, claims({ nonce: 'N', ...over }));

export const run = (request, env, deps, page = PAGE) => handle(request, env, page, { entra: deps });
export const mkDeps = net => ({ fetch: net.fetch, now: () => NOW });
export const get = (path, { cookie, headers = {} } = {}) => new Request(ORIGIN + path, { headers: { ...(cookie ? { cookie } : {}), ...headers } });
export const post = (path, { cookie, headers = {}, body } = {}) => new Request(ORIGIN + path, { method: 'POST', headers: { ...(cookie ? { cookie } : {}), ...headers }, body });

export const setCookies = res => res.headers.getSetCookie();
export const cookieValue = (res, name) => { const c = setCookies(res).find(x => x.startsWith(`__Host-${name}=`)); return c ? c.split(';')[0].slice(`__Host-${name}=`.length) : null; };

export const sessionCookie = async (over = {}, secret = SECRET, opts = {}) => `__Host-${SESSION_COOKIE}=` + await sealSession(secret, { sub: `${TID}:${OID}`, tid: TID, oid: OID, email: 'ada@example.com', name: 'Ada Lovelace', roles: [], ...over }, { now: () => NOW, ...opts });
export const transientCookie = async (data = {}, secret = SECRET, opts = {}) => `__Host-${TRANSIENT_COOKIE}=` + await sealTransient(secret, { state: 'S', nonce: 'N', codeVerifier: 'V'.repeat(43), ...data }, { now: () => NOW, ...opts });

// ---- Library fake: a DO namespace whose objects answer through the real library routes. Records every request it receives.
export const ID = { pub1: 'a1'.repeat(16), pub2: 'b2'.repeat(16), draft1: 'c3'.repeat(16), other1: 'd4'.repeat(16) };
export async function hexLibrary() {
  const lib = await seededLibrary(), sql = sqlOf(lib);
  for (const [old, id] of Object.entries(ID)) sql.exec('UPDATE refs SET id = ? WHERE id = ?', id, old);
  lib.reindexAll();
  return lib;
}
export function libraryNamespace(lib, env) {
  const ns = { requests: [], names: [] };
  ns.idFromName = n => n;
  ns.get = name => ({ fetch: async request => { ns.names.push(name); ns.requests.push({ name, method: request.method, url: request.url, headers: Object.fromEntries(request.headers), body: request.method === 'POST' ? await request.clone().text() : '' }); return libraryRoutes(request, lib, { env }); } });
  return ns;
}
