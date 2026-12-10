// ATL-124a: who is calling the read API (/api/v1) and the MCP server (/mcp). BUILT, NOT WIRED: nothing imports this yet.
// Callers are Entra only (decision 2026-12-10: no ATLAS-issued API keys):
//   delegated  a signed-in person's access token (Copilot Studio, M365 Copilot, Claude). Carries `scp`; must contain ATLAS_API_SCOPE
//              (default Atlas.Read). Becomes the same user the page would build: role through elevatedRole, tenant = tid.
//   app-only   a registered app (client credentials). Must hold the app role ATLAS_API_APP_ROLE (default ATLAS.Api.Read). It is always
//              a plain `user` with no memberships: published stories only, masked. Admin/reviewer roles on an app token are ignored.
// Token validation itself (signature, issuer, audience, expiry) is entra.js entraVerifier; nothing here parses a JWT.
// Refusals are typed codes with no claim, token or name in them. Cookies are never read: no ambient credential, so no CSRF surface.
import { elevatedRole } from './authz.js';
import { entraMode } from './identity-mode.js';
import { EntraError } from './entra.js';

const csv = v => String(v ?? '').split(',').map(s => s.trim()).filter(Boolean);
const refuse = code => ({ ok: false, code });

export const HOUR_MS = 36e5;
// 120 calls per hour per caller (API and MCP share it). match is model-backed, so it also spends the page's own recommend budget (30 per hour).
export const LIMIT_ALL = Object.freeze({ bucket: 'api-v1', max: 120, windowMs: HOUR_MS });
export const LIMIT_MATCH = Object.freeze({ bucket: 'api-match', max: 30, windowMs: HOUR_MS });
// The library keeps the first 1,200 characters of a brief (Library.recommend); the API refuses more instead of cutting silently.
export const BRIEF_MAX = 1200;

export function callerFromToken(verified, env = {}) {
  if (!verified || typeof verified !== 'object' || !verified.tid || !verified.oid) return refuse('invalid_caller');
  if (!csv(env.ENTRA_TENANTS).map(t => t.toLowerCase()).includes(String(verified.tid).toLowerCase())) return refuse('tenant_not_allowed');
  const tenant = String(verified.tid).toLowerCase();
  if (verified.appOnly) {
    const role = env.ATLAS_API_APP_ROLE || 'ATLAS.Api.Read';
    if (!Array.isArray(verified.roles) || !verified.roles.includes(role)) return refuse('missing_role');
    if (typeof verified.azp !== 'string' || !verified.azp) return refuse('invalid_caller');
    // Whatever other app roles the token carries, an app is the least-privileged reader.
    // The limiter key carries the tenant: a multi-tenant client must not spend another tenant's quota (review L7).
    return { ok: true, key: `app:${tenant}:${verified.azp.toLowerCase()}`, user: { email: 'app:' + verified.azp.toLowerCase(), role: 'user', tenant, tenantEnforced: true, via: 'app' } };
  }
  const scope = env.ATLAS_API_SCOPE || 'Atlas.Read';
  // The page refuses a person without ENTRA_REQUIRED_ROLE (entraIdentity); a person calling through a client is refused the same way (review H1).
  if (env.ENTRA_REQUIRED_ROLE && !(Array.isArray(verified.roles) && verified.roles.includes(env.ENTRA_REQUIRED_ROLE))) return refuse('missing_role');
  if (!Array.isArray(verified.scp) || !verified.scp.includes(scope)) return refuse('insufficient_scope');
  const subject = String(verified.subject || `${tenant}:${verified.oid}`).toLowerCase();
  const mail = /^[^\s@]+@[^\s@]+$/.test(String(verified.email || '')) ? String(verified.email).toLowerCase() : '';
  const role = elevatedRole(env, { sub: subject, roles: verified.roles }) || 'user';
  // Same library identity the page forwards: the tid:oid subject under Entra, else the verified email.
  const email = entraMode(env) ? subject : (mail || subject);
  return { ok: true, key: subject, user: { email, mail, role, tenant, tenantEnforced: true, subject, via: 'delegated' } };
}

// ---- shared plumbing for api-v1.js and mcp.js
export function originOf(request, env = {}) {
  try { if (env.ORIGIN) return new URL(env.ORIGIN).origin; } catch { /* fall through to the request */ }
  return new URL(request.url).origin;
}
export const resourceMetadataUrl = (request, env) => `${originOf(request, env)}/.well-known/oauth-protected-resource`;

export const API_HEADERS = Object.freeze({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', Vary: 'Authorization' });
export const jsonResponse = (status, body, headers = {}) => new Response(status === 202 || status === 204 ? null : JSON.stringify(body), { status, headers: { ...API_HEADERS, ...headers } });

export function bearerOf(request) {
  const m = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') || '');
  return m ? m[1] : null;
}

// Returns { ok: true, caller: { user, key } } or { ok: false, response } (401 with the resource_metadata challenge, 403, or 503).
export async function authenticate(request, { verifier, env }) {
  const challenge = extra => `Bearer resource_metadata="${resourceMetadataUrl(request, env)}"${extra ? ', ' + extra : ''}`;
  const token = bearerOf(request);
  if (!token) return { ok: false, response: jsonResponse(401, { error: 'unauthorized' }, { 'WWW-Authenticate': challenge() }) };
  let verified;
  try { verified = await verifier.verify(token, { kind: 'access' }); } catch (e) {
    if (e instanceof EntraError && e.code === 'jwks_unavailable') return { ok: false, response: jsonResponse(503, { error: 'unavailable' }, { 'Retry-After': '30' }) };
    return { ok: false, response: jsonResponse(401, { error: 'invalid_token' }, { 'WWW-Authenticate': challenge('error="invalid_token"') }) };
  }
  const who = callerFromToken(verified, env);
  if (!who.ok) return { ok: false, response: jsonResponse(403, { error: who.code }, who.code === 'insufficient_scope' ? { 'WWW-Authenticate': challenge('error="insufficient_scope"') } : {}) };
  return { ok: true, caller: { user: who.user, key: who.key } };
}

// Spends the per-caller budgets through the injected limiter: ({ key, bucket, max, windowMs, now }) -> { ok, retryAfter }.
// Returns null when allowed, a 429 Response when over, a 503 when the limiter itself fails (the request is refused, not run).
export async function spend(rateLimit, key, limits, now) {
  try {
    for (const l of limits) {
      const r = await rateLimit({ key, bucket: l.bucket, max: l.max, windowMs: l.windowMs, now });
      if (!r?.ok) { const retryAfter = Math.max(1, Math.ceil(Number(r?.retryAfter) || 1)); return jsonResponse(429, { error: 'rate_limited', retryAfter }, { 'Retry-After': String(retryAfter) }); }
    }
    return null;
  } catch { return jsonResponse(503, { error: 'unavailable' }, { 'Retry-After': '30' }); }
}

// Library errors carry an HTTP status and a user-facing message. Only a short code leaves (and the message for a plain 400).
export function libraryFailure(e) {
  const status = Number(e?.status);
  if (status === 400) return { status: 400, error: 'invalid_request', message: String(e.message || '').slice(0, 200) };
  if (status === 404) return { status: 404, error: 'not_found' };
  if (status === 403) return { status: 403, error: 'forbidden' };
  if (status === 429) return { status: 429, error: 'rate_limited' };
  if (status === 503) return { status: 503, error: 'unavailable' };
  return { status: 500, error: 'internal' };
}
