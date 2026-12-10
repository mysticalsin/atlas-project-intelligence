// ATL-124 wiring: the Worker side of /api/v1/*, /mcp and /.well-known/oauth-protected-resource. The handlers (api-v1.js, mcp.js, oauth-metadata.js)
// do their own Entra bearer authentication and know nothing about Durable Objects; this file injects what they need:
//   verifier   one entraVerifier per isolate and configuration (entra-session.js verifierFor)
//   lib        an adapter that calls the tenant Library object over the SAME HTTP routes and x-atlas-* headers the page uses, so every access rule
//              (tenant, role, published-only for an app, masking) is the library's own and identical to the page
//   rateLimit  the per-caller counters in the limiter Durable Object; a failing limiter refuses the request
// These routes run before the Access / session identity check in every IDENTITY_SOURCE. Cookies are never read, no CORS header is ever set.
import { handleApiV1 } from './api-v1.js';
import { handleMcp } from './mcp.js';
import { handleOAuthMetadata } from './oauth-metadata.js';
import { libraryStub } from './library-stub.js';
import { tenantEnforced } from './authz.js';
import { blockedSubject } from './kill-switches.js';
import { nameClaims } from './profile.js';
import { csv, tenantList, verifierFor, DEFAULT_DEPS } from './entra-session.js';
import { entraMode } from './identity-mode.js';
import { deprovisionedSubject } from './scim.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STORY_ID = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const METADATA = '/.well-known/oauth-protected-resource';

export const isBearerRoute = pathname => pathname === METADATA || pathname === '/mcp' || pathname === '/mcp/' || pathname === '/api/v1' || pathname.startsWith('/api/v1/');
export const apiAudiences = env => { const a = csv(env?.ATLAS_API_AUDIENCE); return a.length ? a : csv(env?.ENTRA_CLIENT_ID); };

// Setting names that are missing (never values).
export function apiNeeds(env) {
  const needs = [], tenants = tenantList(env);
  // The API keys people on the Entra tid:oid; outside an Entra identity mode it would key them on an email claim (review L3).
  if (!entraMode(env)) needs.push('IDENTITY_SOURCE');
  if (!tenants.length || !tenants.every(t => UUID.test(t))) needs.push('ENTRA_TENANTS');
  if (!apiAudiences(env).length) needs.push('ATLAS_API_AUDIENCE');
  return needs;
}

const enc = new TextEncoder();
const toB64url = s => { let bin = ''; for (const b of enc.encode(s)) bin += String.fromCharCode(b); return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const refusal = (status, extra = {}) => Object.assign(new Error('library refusal'), { status, ...extra });

// `subjectKey(subject)` is the Worker's pseudonym of a subject (same function the page uses for the ATLAS_BLOCKED_SUBS kill switch; null: cannot be made).
function libraryAdapter(env, subjectKey, names, scimCtx = {}) {
  async function call(user, path, init = {}) {
    // The operator kill switch for a subject covers this path too.
    const key = await subjectKey(String(user.subject || user.email));
    if (key === null) throw refusal(503);
    if (blockedSubject(env, key)) throw refusal(403);
    if (await deprovisionedSubject(env, String(user.subject || ''), scimCtx)) throw refusal(403); // ATL-125b: a person SCIM deprovisioned is refused here too
    if (!env.LIBRARY) throw refusal(503);
    const stub = libraryStub(env, user.tenant); // LibraryRoutingError carries its own status; the tenant is the verified tid
    const headers = {
      'x-atlas-user': String(user.email).toLowerCase(), 'x-atlas-role': user.role, 'x-atlas-email': user.mail || '', 'x-atlas-tenant': user.tenant,
      'x-atlas-tenant-enforced': tenantEnforced(env) ? '1' : '0', 'x-atlas-idp': toB64url(JSON.stringify(nameClaims({ name: names.get(user.subject) || '' }))),
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
    };
    const res = await stub.fetch(new Request('https://atlas.internal' + path, { method: init.method || 'GET', headers, body: init.body }));
    let body = {}; try { body = await res.json(); } catch { body = {}; }
    if (!res.ok) throw refusal(res.status, { message: typeof body?.error === 'string' ? body.error : '' });
    return body;
  }
  return {
    list(user, f = {}) {
      const p = new URLSearchParams();
      if (typeof f.q === 'string' && f.q) p.set('q', f.q);
      if (f.limit !== undefined && f.limit !== null && f.limit !== '') p.set('limit', String(f.limit));
      if (typeof f.cursor === 'string' && f.cursor) p.set('cursor', f.cursor);
      return call(user, '/api/library' + (String(p) ? '?' + p : ''));
    },
    // Only a real story id reaches the library: an id like "export" or "admin" would be a different library route.
    get(user, id) { return typeof id === 'string' && STORY_ID.test(id) ? call(user, '/api/library/' + id) : Promise.reject(refusal(404)); },
    recommend: (user, body) => call(user, '/api/library/recommend', { method: 'POST', body: JSON.stringify({ query: body?.query }) }),
  };
}

// Counters live in the limiter object named api-limit:<caller key> (a tenant-scoped subject, or the calling app). Anything but a clear answer refuses the request.
function limiterAdapter(env) {
  return async ({ key, bucket, max, windowMs }) => {
    if (!env.INTERVIEW) throw new Error('limiter unavailable');
    const res = await env.INTERVIEW.get(env.INTERVIEW.idFromName('api-limit:' + String(key))).fetch(new Request('https://atlas.internal/api/limit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ checks: [{ bucket, max, windowMs }] }) }));
    if (res.status === 429) { const j = await res.json().catch(() => ({})); return { ok: false, retryAfter: Number(j.retryAfter || res.headers.get('retry-after') || 1) }; }
    if (!res.ok) throw new Error('limiter error');
    return { ok: true };
  };
}

// Returns a Response for a bearer route, or null for any other path.
export async function bearerRoutes(request, { env, deps = DEFAULT_DEPS, subjectKey, slog }) {
  const { pathname } = new URL(request.url);
  if (!isBearerRoute(pathname)) return null;
  const needs = apiNeeds(env);
  if (needs.length) return new Response(JSON.stringify({ error: 'not_configured', needs }), { status: 503, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  const names = new Map(); // subject -> name claim of the token verified in THIS request (for the same x-atlas-idp the page would send)
  const inner = verifierFor(deps, tenantList(env), apiAudiences(env));
  const verifier = { verify: async (token, opts) => { const v = await inner.verify(token, opts); if (v?.subject && v.name) names.set(String(v.subject).toLowerCase(), v.name); return v; } };
  const ctx = { verifier, env, lib: libraryAdapter(env, subjectKey, names, { deps, slog }), rateLimit: limiterAdapter(env), now: deps.now };
  const res = pathname === METADATA ? await handleOAuthMetadata(request, { env }) : pathname.startsWith('/api/v1') ? await handleApiV1(request, ctx) : await handleMcp(request, ctx);
  if (res && (res.status === 401 || res.status === 403)) slog.log('bearer_fail', 'API_BEARER:' + res.status, res.status);
  if (res && res.status === 429) slog.log('rate_limited', 'RATE:API', 429);
  return res;
}
