// ATL-125b part 1: SCIM 2.0 provisioning, so a leaver removed in Microsoft Entra is locked out of ATLAS the same day and their open
// invitations are closed. Two halves in one file, joined by the tenant Library object:
//   Worker half   scimRoutes (the /scim/v2/ endpoint) and deprovisionedSubject (the lockout check every authenticated path calls)
//   Store half    storeRoutes (system role, library word `scim`): the scim_users table, the audit line, the invitation close
//
// Authentication: `Authorization: Bearer <SCIM_TOKEN>`, Entra provisioning's "secret token" for a non-gallery app. UNVERIFIED: Entra also offers an
// OAuth client-credentials option for SCIM; it could replace the static token later (decision note ATL-125b-scim.md). The token is compared as
// SHA-256 digests in constant time, so neither its value nor its length leaks.
//
// Data minimisation: the store keeps ATLAS id, tenant, Entra objectId, userName, displayName, active, deleted, three timestamps. No emails, no
// name parts, no phone, no manager, no groups. A DELETE keeps only the objectId and the flags (the lockout needs them); the names are erased.
//
// Lockout (the decision to review): a person is refused only when the store SAYS deprovisioned. When the check cannot run (store error, bad
// answer) nobody is blocked on that account, an alert line is logged, and a person last known to be deprovisioned stays blocked (the last
// verdict is reused). So a store outage blocks nobody new; it never unblocks a known leaver. Verdicts are cached 60 s per isolate; a SCIM
// write refreshes the cache of the isolate that handled it at once.
import { entraMode } from './identity-mode.js';
import { TENANT_ID, tenantEnforced } from './authz.js';
import { timingSafe } from './timing-safe.js';
import { boundedText } from './bounded.js';
import { libraryStub } from './library-stub.js';
import { inboundOff } from './kill-switches.js';
import { tenantList } from './entra-session.js';
import { baseSecurityHeaders, DATA_CSP } from './security-headers.js';
import { auditKey, hmacHex } from './audit-chain.js';
import { OPEN_INVITATION_SQL } from './invitation.js';
import { REASONS } from './outreach.js';
import { limitOf, HOUR } from './ratelimit.js';
import { ipHash } from './security-log.js';
import { Library } from './library.js';

const enc = new TextEncoder();
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SUBJECT = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const ATLAS_ID = /^[0-9a-f]{32}$/;
const CTL = /[\u0000-\u001f\u007f]/;
const PREFIX = '/scim/v2';
const BODY_MAX = 65536, FILTER_MAX = 256, PAGE_MAX = 100, OPS_MAX = 20, NAME_MAX = 320, DISPLAY_MAX = 256, TOKEN_MIN = 32;
export const LOCKOUT_TTL_MS = 60000;
const CACHE_MAX = 5000;

const S = {
  user: 'urn:ietf:params:scim:schemas:core:2.0:User', list: 'urn:ietf:params:scim:api:messages:2.0:ListResponse', error: 'urn:ietf:params:scim:api:messages:2.0:Error',
  patch: 'urn:ietf:params:scim:api:messages:2.0:PatchOp', spc: 'urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig',
  resourceType: 'urn:ietf:params:scim:schemas:core:2.0:ResourceType', schema: 'urn:ietf:params:scim:schemas:core:2.0:Schema',
};

// ---- configuration ----
const on = v => /^(1|true|on|yes)$/i.test(String(v ?? '').trim());
export const scimTenant = env => String(env?.SCIM_TENANT ?? '').trim().toLowerCase();
// The endpoint exists only when SCIM_ENABLED is on AND an Entra identity mode is active; otherwise it is a plain 404.
export const scimOn = env => on(env?.SCIM_ENABLED) && entraMode(env);
// Setting names that are missing or unusable (never values).
export function scimNeeds(env) {
  const needs = [];
  if (!entraMode(env)) needs.push('IDENTITY_SOURCE');
  if (typeof env?.SCIM_TOKEN !== 'string' || env.SCIM_TOKEN.length < TOKEN_MIN) needs.push('SCIM_TOKEN');
  const t = scimTenant(env);
  if (!TENANT_ID.test(t) || !tenantList(env).includes(t)) needs.push('SCIM_TENANT');
  if (auditKey(env) === null) needs.push('LOG_SALT');
  return needs;
}
// The row of the admin integrations report. off: SCIM_ENABLED is not on. BLOCKED_EXTERNAL: enabled but a setting is missing. on: ready.
export function scimStatus(env) {
  if (!on(env?.SCIM_ENABLED)) return { status: 'off', needs: [] };
  const needs = scimNeeds(env);
  return needs.length ? { status: 'BLOCKED_EXTERNAL', needs } : { status: 'on', needs: [] };
}

// ---- responses ----
const H = extra => ({ ...baseSecurityHeaders(), 'Content-Security-Policy': DATA_CSP, 'Cache-Control': 'no-store', 'Content-Type': 'application/scim+json', ...extra });
const send = (body, status = 200, extra = {}) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: H(extra) });
const problem = (status, detail, scimType, extra = {}, headers = {}) => send({ schemas: [S.error], status: String(status), ...(scimType ? { scimType } : {}), detail, ...extra }, status, headers);
const NOT_FOUND = () => problem(404, 'Resource not found.');

// ---- parsing (pure, bounded) ----
// Only `eq` on userName or externalId, one comparison, a quoted value. Anything else is invalidFilter. Returns null (no filter parameter),
// {} (empty filter = no filter), { attr, value } or { error }.
export function parseFilter(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw);
  if (s.trim() === '') return {};
  if (s.length > FILTER_MAX) return { error: 'invalidFilter' };
  const m = /^\s*(userName|externalId)\s+eq\s+"((?:[^"\\]|\\["\\])*)"\s*$/i.exec(s);
  if (!m) return { error: 'invalidFilter' };
  return { attr: m[1].toLowerCase() === 'username' ? 'userName' : 'externalId', value: m[2].replace(/\\(["\\])/g, '$1') };
}
const bad = (error, detail) => ({ error, detail });
const userNameOf = v => (typeof v === 'string' && v.trim().length >= 1 && v.trim().length <= NAME_MAX && !CTL.test(v) ? v.trim() : null);
const displayNameOf = v => (typeof v === 'string' && v.length <= DISPLAY_MAX && !CTL.test(v) ? v.trim() : null);
// Entra sends "True" / "False" as strings in PATCH unless a tenant flag is set, so both forms are read.
const activeOf = v => (typeof v === 'boolean' ? v : typeof v === 'string' && /^(true|false)$/i.test(v.trim()) ? v.trim().toLowerCase() === 'true' : null);
const oidOf = v => (typeof v === 'string' && GUID.test(v.trim().toLowerCase()) ? v.trim().toLowerCase() : null);
const normKey = k => String(k).trim().toLowerCase().replace(/^urn:ietf:params:scim:schemas:core:2\.0:user:/, '');
const SETTERS = {
  active: (c, v) => { const a = activeOf(v); if (a === null) return bad('invalidValue', 'active must be true or false.'); c.active = a; return null; },
  displayname: (c, v) => { const d = displayNameOf(v); if (d === null) return bad('invalidValue', 'displayName must be text of at most 256 characters.'); c.displayName = d; return null; },
  username: (c, v) => { const u = userNameOf(v); if (u === null) return bad('invalidValue', 'userName must be 1 to 320 characters.'); c.userName = u; return null; },
  externalid: (c, v) => { const o = oidOf(v); if (o === null) return bad('invalidValue', 'externalId must be the Entra objectId (a GUID).'); c.externalId = o; return null; },
};
// RFC 7644 §3.5.2 subset: replace (add is read the same way) on active, displayName, userName, externalId, in Entra's two shapes:
// path form {op, path:'active', value} and value-object form {op, value:{active:false,...}}. Other attributes (emails, name.*, extensions) are
// accepted and ignored: they are not stored. remove clears displayName only; the others cannot be removed.
export function parsePatch(body) {
  const ops = body?.Operations;
  if (!Array.isArray(ops) || ops.length < 1 || ops.length > OPS_MAX) return bad('invalidSyntax', `Operations must hold 1 to ${OPS_MAX} operations.`);
  const changes = {};
  for (const op of ops) {
    if (!op || typeof op !== 'object' || Array.isArray(op)) return bad('invalidSyntax', 'Each operation must be an object.');
    const name = typeof op.op === 'string' ? op.op.trim().toLowerCase() : '';
    if (!['add', 'replace', 'remove'].includes(name)) return bad('invalidSyntax', 'op must be add, replace or remove.');
    const path = typeof op.path === 'string' && op.path.trim() ? op.path : null;
    if (name === 'remove') {
      if (!path) return bad('noTarget', 'remove needs a path.');
      const key = normKey(path);
      if (key === 'displayname') changes.displayName = '';
      else if (SETTERS[key]) return bad('mutability', `${path} cannot be removed.`);
      continue;
    }
    const pairs = path ? [[path, op.value]] : op.value && typeof op.value === 'object' && !Array.isArray(op.value) ? Object.entries(op.value) : null;
    if (!pairs) return bad('invalidValue', 'A path-less operation needs an object value.');
    for (const [k, v] of pairs) {
      const set = SETTERS[normKey(k)];
      const err = set ? set(changes, v) : null;
      if (err) return err;
    }
  }
  return { changes };
}
const pageNumber = (raw, dflt, min, max) => { const n = /^-?\d+$/.test(String(raw ?? '')) ? Number(raw) : dflt; return Math.min(max, Math.max(min, n)); };

// ---- resource shapes ----
const userResource = (env, u) => ({
  schemas: [S.user], id: u.id, externalId: u.oid, userName: u.userName, displayName: u.displayName, active: u.active,
  meta: { resourceType: 'User', created: u.createdAt, lastModified: u.updatedAt, location: `${String(env.ORIGIN || '')}${PREFIX}/Users/${u.id}` },
});
const attr = (name, description, extra = {}) => ({ name, type: 'string', multiValued: false, description, required: false, caseExact: false, mutability: 'readWrite', returned: 'default', uniqueness: 'none', ...extra });
const USER_SCHEMA = env => ({
  schemas: [S.schema], id: S.user, name: 'User', description: 'The ATLAS subset of the SCIM core User: only what ATLAS stores.',
  attributes: [
    attr('userName', 'The Entra user principal name.', { required: true, uniqueness: 'server' }),
    attr('displayName', 'The name shown in Entra.'),
    attr('externalId', 'The Entra objectId, which is the stable ATLAS person key (tenant id plus objectId).', { required: true, caseExact: true, mutability: 'immutable' }),
    attr('active', 'false when the person is deprovisioned: ATLAS refuses them everywhere.', { type: 'boolean' }),
  ],
  meta: { resourceType: 'Schema', location: `${String(env.ORIGIN || '')}${PREFIX}/Schemas/${S.user}` },
});
const SPC = env => ({
  schemas: [S.spc], patch: { supported: true }, bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 }, filter: { supported: true, maxResults: PAGE_MAX },
  changePassword: { supported: false }, sort: { supported: false }, etag: { supported: false },
  authenticationSchemes: [{ type: 'oauthbearertoken', name: 'Bearer token', description: 'A static secret token sent as Authorization: Bearer.', specUri: 'https://www.rfc-editor.org/info/rfc6750', primary: true }],
  meta: { resourceType: 'ServiceProviderConfig', location: `${String(env.ORIGIN || '')}${PREFIX}/ServiceProviderConfig` },
});
const RESOURCE_TYPE = env => ({
  schemas: [S.resourceType], id: 'User', name: 'User', endpoint: '/Users', description: 'A person provisioned from Microsoft Entra.', schema: S.user,
  meta: { resourceType: 'ResourceType', location: `${String(env.ORIGIN || '')}${PREFIX}/ResourceTypes/User` },
});
const listResponse = (resources, total, startIndex) => ({ schemas: [S.list], totalResults: total, startIndex, itemsPerPage: resources.length, Resources: resources });

// ---- the lockout cache and check (Worker half) ----
const cache = new Map();   // `${tid}:${oid}` -> { blocked, at }
const inflight = new Map(); // key -> Promise<boolean>
export const resetLockoutCache = () => { cache.clear(); inflight.clear(); };
function remember(key, blocked, at) {
  if (!cache.has(key) && cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, { blocked, at });
}
// A SCIM write on this isolate refreshes this isolate's verdict at once (other isolates catch up within LOCKOUT_TTL_MS).
export function noteVerdict(tenant, oid, blocked, now = Date.now) { remember(`${tenant}:${oid}`, !!blocked, now()); }

// Is this subject deprovisioned? `check(oid)` asks the tenant store and returns { deprovisioned: boolean } or throws.
// A store call that does not answer within timeoutMs counts as one that could not run, so a hung call never holds a page request or
// leaves a stuck in-flight entry for later requests to wait on.
export const CHECK_TIMEOUT_MS = 3000;
export async function subjectDeprovisioned({ env, sub, check, now = Date.now, slog, timeoutMs = CHECK_TIMEOUT_MS }) {
  if (!scimOn(env)) return false;
  const m = SUBJECT.exec(String(sub ?? '').toLowerCase());
  if (!m || m[1] !== scimTenant(env)) return false; // only the SCIM tenant is governed; app callers (app:<client>) and other tenants are not
  const key = `${m[1]}:${m[2]}`, hit = cache.get(key), at = now();
  if (hit && at - hit.at < LOCKOUT_TTL_MS) return hit.blocked;
  let pending = inflight.get(key);
  if (!pending) {
    pending = (async () => {
      let timer;
      try {
        const r = await Promise.race([check(m[2]), new Promise((_, no) => { timer = setTimeout(() => no(new Error('timeout')), timeoutMs); })]);
        if (!r || typeof r.deprovisioned !== 'boolean') throw new Error('bad answer');
        // swarm/once: a SCIM write this isolate handled while the check was in flight (noteVerdict) is newer than what the store said when
        // the check read it. Keep it: overwriting it with this answer would let a leaver in again for the TTL on the very isolate that
        // acknowledged the deprovision (and block a reactivated person the same way).
        const now = cache.get(key);
        if (now && now !== hit) return now.blocked;
        remember(key, r.deprovisioned, at);
        return r.deprovisioned;
      } catch {
        // The check could not run: block nobody on that account, say so, and keep a known leaver blocked (the verdict known now, which a SCIM
        // write during the check may have refreshed).
        try { slog?.log('internal_error', 'SCIM:CHECK_UNAVAILABLE', 503); } catch { /* logging never changes the decision */ }
        const now = cache.get(key);
        return now ? now.blocked : false;
      } finally { clearTimeout(timer); }
    })().finally(() => inflight.delete(key));
    inflight.set(key, pending);
  }
  return pending;
}

const forwardHeaders = (env, tenant) => ({ 'Content-Type': 'application/json', 'x-atlas-user': 'scim', 'x-atlas-role': 'system', 'x-atlas-email': '', 'x-atlas-idp': 'e30', 'x-atlas-tenant': tenant, 'x-atlas-tenant-enforced': tenantEnforced(env) ? '1' : '0' });
// One call to the SCIM tenant's Library object. Throws on a routing error or a transport failure.
async function storeFetch(env, tenant, path, method, payload) {
  if (!env.LIBRARY) throw new Error('no library');
  const res = await libraryStub(env, tenant).fetch(new Request('https://atlas.internal/api/library/scim/' + path, { method, headers: forwardHeaders(env, tenant), ...(method === 'POST' ? { body: JSON.stringify(payload ?? {}) } : {}) }));
  let body = {}; try { body = await res.json(); } catch { body = {}; }
  return { ok: res.ok, status: res.status, body };
}
// What every authenticated path calls (the page in app.js, delegated API and MCP callers in api-wiring.js).
export function deprovisionedSubject(env, sub, { deps, slog } = {}) {
  if (!scimOn(env)) return Promise.resolve(false); // no store call at all when SCIM is off
  return subjectDeprovisioned({ env, sub, slog, now: typeof deps?.now === 'function' ? deps.now : Date.now,
    check: async oid => { const r = await storeFetch(env, scimTenant(env), 'check?oid=' + oid, 'GET'); if (!r.ok) throw new Error('store'); return r.body; } });
}

// ---- follow-up 4: an interview already running when the person is deprovisioned ----
// The Interview object calls poke() on every client message. At most once per LOCKOUT_TTL_MS it runs the page's lockout check (same cache,
// same fail mode: a check that cannot run blocks nobody) and calls onBlocked once when the person is deprovisioned. The first check waits one
// interval, because the Worker checked this person when the socket was opened. No new signalling: it is the store call the page makes.
// Review fix: a check that does not answer within `timeoutMs` counts as one that could not run (nobody is blocked, SCIM:CHECK_UNAVAILABLE is
// logged), and `busy` is always reset, so a hung store call never stops the later checks.
export const WATCH_TIMEOUT_MS = 5000;
export function lockoutWatch({ env, sub, onBlocked, slog, now = Date.now, timeoutMs = WATCH_TIMEOUT_MS, check = (e, s, o) => deprovisionedSubject(e, s, o) }) {
  if (!scimOn(env)) return { poke: () => null };
  let last = now(), busy = false, done = false;
  const TIMEOUT = Symbol('timeout');
  return {
    poke() {
      if (done || busy || now() - last < LOCKOUT_TTL_MS) return null;
      busy = true; last = now();
      let timer;
      return (async () => {
        try {
          const verdict = await Promise.race([check(env, sub, { slog, deps: { now } }), new Promise(r => { timer = setTimeout(() => r(TIMEOUT), timeoutMs); })]);
          if (verdict === TIMEOUT) { try { slog?.log('internal_error', 'SCIM:CHECK_UNAVAILABLE', 503); } catch { /* logging never changes the decision */ } }
          else if (verdict === true && !done) { done = true; onBlocked(); }
        } catch { /* the check reports its own failure; nobody is blocked for it */ }
        finally { clearTimeout(timer); busy = false; }
      })();
    },
  };
}

// ---- the failed-bearer throttle (Worker half, follow-up 3) ----
// Counted in the INTERVIEW object named `scim:<salted hash of CF-Connecting-IP>` (the /api/limit fixed window of src/ratelimit.js), failures only.
// Review fix: the bearer is compared first. A valid bearer is never throttled and never reaches the limiter (Entra's provisioning service shares
// egress addresses, so failures by anyone else must not hold up leaver lockouts). Only a failed bearer consumes the limiter; over the limit the
// answer is 429 instead of 401. Fail mode: when the limiter cannot answer (no binding, an error, any other status) the answer stays 401 and one
// alert line is logged. The throttle reduces noise; the 32+ character secret is the control.
async function bearerLimit(env, name, slog) {
  try {
    if (!env.INTERVIEW) throw new Error('no limiter');
    const checks = [{ bucket: 'scim-bearer', max: limitOf(env, 'SCIM_BEARER_FAIL_HOUR'), windowMs: HOUR }];
    const res = await env.INTERVIEW.get(env.INTERVIEW.idFromName(name)).fetch(new Request('https://atlas.internal/api/limit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ checks }) }));
    if (res.status === 429) { let j = {}; try { j = await res.json(); } catch { j = {}; } return { limited: true, retryAfter: Math.max(1, Math.trunc(Number(j.retryAfter)) || 1) }; }
    if (!res.ok) throw new Error('limiter status');
    return { limited: false };
  } catch {
    try { slog.log('internal_error', 'SCIM:LIMIT_UNAVAILABLE', 503); } catch { /* logging never changes the decision */ }
    return { limited: false };
  }
}

// ---- the endpoint (Worker half) ----
async function digest(text) { return [...new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text)))].map(b => b.toString(16).padStart(2, '0')).join(''); }
async function authorized(request, env) {
  const m = /^Bearer[ \t]+(\S+)$/i.exec(request.headers.get('Authorization') || '');
  if (!m) return false;
  const [a, b] = await Promise.all([digest(m[1]), digest(env.SCIM_TOKEN)]);
  return timingSafe(a, b);
}
async function readJson(request) {
  const type = String(request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/scim+json' && type !== 'application/json') return { response: problem(415, 'Send application/scim+json.') };
  const text = await boundedText(request, BODY_MAX);
  if (text === null) return { response: problem(413, 'The request is larger than 64 KB.') };
  let value; try { value = JSON.parse(text); } catch { return { response: problem(400, 'The body is not valid JSON.', 'invalidSyntax') }; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { response: problem(400, 'The body must be a JSON object.', 'invalidSyntax') };
  return { value };
}
const MESSAGE = { uniqueness: 'userName or externalId is already used by another user.', mutability: 'externalId (the Entra objectId) cannot be changed.' };
const fromStore = r => {
  if (r.status === 404) return NOT_FOUND();
  const t = r.body?.scimType;
  return problem(r.status === 409 ? 409 : 400, MESSAGE[t] || 'The request was refused.', t);
};
const allow = (...m) => problem(405, 'Method not allowed.', undefined, {}, { Allow: m.join(', ') });

// Returns the Response for any path under /scim/v2.
export async function scimRoutes(request, { env, slog, now = Date.now }) {
  const url = new URL(request.url);
  if (!scimOn(env)) return new Response('Not found.', { status: 404, headers: { ...baseSecurityHeaders(), 'Content-Type': 'text/plain; charset=utf-8' } });
  if (inboundOff(env)) { slog.log('inbound_off', 'INBOUND_OFF', 503); return problem(503, 'This integration is switched off.'); }
  const needs = scimNeeds(env);
  // Review fix: this answer is given before the bearer check, so it names no setting. The operator reads the names (never values) in the
  // security log, one line each; an admin sees them in the integrations report.
  if (needs.length) { for (const name of needs) slog.log('internal_error', 'CONFIG:SCIM:' + name, 503); return problem(503, 'SCIM is not configured.'); }
  if (!await authorized(request, env)) {
    slog.log('bearer_fail', 'SCIM_BEARER_INVALID', 401);
    const client = 'scim:' + ((await ipHash(env, request.headers.get('cf-connecting-ip') || '')) || 'anon');
    const gate = await bearerLimit(env, client, slog); // counts this failure; a success is never counted
    if (gate.limited) {
      slog.log('rate_limited', 'RATE:SCIM_BEARER', 429, { bucket: 'scim-bearer' });
      return problem(429, 'Too many failed authentications. Retry later.', undefined, {}, { 'Retry-After': String(gate.retryAfter) });
    }
    return problem(401, 'Unauthorized.', undefined, {}, { 'WWW-Authenticate': 'Bearer realm="ATLAS SCIM"' });
  }

  const tenant = scimTenant(env), method = request.method;
  const parts = url.pathname.slice(PREFIX.length).replace(/\/$/, '').split('/').slice(1);
  const [resource, id] = parts;
  const call = async (path, verb, payload) => {
    try { return await storeFetch(env, tenant, path, verb, payload); }
    catch { slog.log('internal_error', 'SCIM:STORE_UNAVAILABLE', 503); return null; }
  };
  const unavailable = () => problem(503, 'The ATLAS store could not be reached. Retry later.');

  if (['ServiceProviderConfig', 'ResourceTypes', 'Schemas'].includes(resource) && parts.length <= 2) {
    if (method !== 'GET') return allow('GET');
    const one = resource === 'ServiceProviderConfig' ? SPC(env) : resource === 'ResourceTypes' ? RESOURCE_TYPE(env) : USER_SCHEMA(env);
    if (resource === 'ServiceProviderConfig') return parts.length === 1 ? send(one) : NOT_FOUND();
    const key = resource === 'ResourceTypes' ? 'User' : S.user;
    if (parts.length === 2) return id === key ? send(one) : NOT_FOUND();
    return send(listResponse([one], 1, 1));
  }
  if (resource === 'Groups') return method === 'GET' && parts.length === 1 ? send(listResponse([], 0, 1)) : NOT_FOUND();
  if (resource !== 'Users' || parts.length > 2) return NOT_FOUND();

  if (parts.length === 1) {
    if (method === 'GET') {
      const f = parseFilter(url.searchParams.get('filter'));
      if (f?.error) return problem(400, 'Only: userName eq "value" or externalId eq "value".', 'invalidFilter');
      const startIndex = pageNumber(url.searchParams.get('startIndex'), 1, 1, 1000000), count = pageNumber(url.searchParams.get('count'), PAGE_MAX, 0, PAGE_MAX);
      const r = await call('list', 'POST', { attr: f?.attr, value: f?.value, startIndex, count });
      if (!r) return unavailable();
      if (!r.ok) return fromStore(r);
      return send(listResponse(r.body.items.map(u => userResource(env, u)), r.body.total, startIndex));
    }
    if (method !== 'POST') return allow('GET', 'POST');
    const parsed = await readJson(request); if (parsed.response) return parsed.response;
    const b = parsed.value, userName = userNameOf(b.userName), oid = oidOf(b.externalId);
    const displayName = b.displayName === undefined ? '' : displayNameOf(b.displayName), active = b.active === undefined ? true : activeOf(b.active);
    if (userName === null) return problem(400, 'userName is required (1 to 320 characters).', 'invalidValue');
    if (oid === null) return problem(400, 'externalId is required and must be the Entra objectId (a GUID).', 'invalidValue');
    if (displayName === null) return problem(400, 'displayName must be text of at most 256 characters.', 'invalidValue');
    if (active === null) return problem(400, 'active must be true or false.', 'invalidValue');
    const r = await call('create', 'POST', { userName, displayName, oid, active });
    if (!r) return unavailable();
    if (!r.ok) return fromStore(r);
    noteVerdict(tenant, oid, !r.body.user.active, now);
    return send(userResource(env, r.body.user), 201, { Location: userResource(env, r.body.user).meta.location });
  }

  if (!ATLAS_ID.test(id)) return NOT_FOUND();
  if (method === 'GET') {
    const r = await call('get', 'POST', { id });
    if (!r) return unavailable();
    return r.ok ? send(userResource(env, r.body.user)) : fromStore(r);
  }
  if (method === 'DELETE') {
    const r = await call('delete', 'POST', { id });
    if (!r) return unavailable();
    if (!r.ok) return fromStore(r);
    noteVerdict(tenant, r.body.oid, true, now);
    return send(null, 204);
  }
  if (method !== 'PUT' && method !== 'PATCH') return allow('GET', 'PUT', 'PATCH', 'DELETE');
  const parsed = await readJson(request); if (parsed.response) return parsed.response;
  let changes;
  if (method === 'PATCH') {
    const p = parsePatch(parsed.value);
    if (p.error) return problem(400, p.detail, p.error);
    changes = p.changes;
  } else {
    const b = parsed.value, userName = userNameOf(b.userName), oid = b.externalId === undefined ? undefined : oidOf(b.externalId);
    const displayName = b.displayName === undefined ? '' : displayNameOf(b.displayName), active = b.active === undefined ? undefined : activeOf(b.active);
    if (userName === null) return problem(400, 'userName is required (1 to 320 characters).', 'invalidValue');
    if (oid === null) return problem(400, 'externalId must be the Entra objectId (a GUID).', 'invalidValue');
    if (displayName === null) return problem(400, 'displayName must be text of at most 256 characters.', 'invalidValue');
    if (active === null) return problem(400, 'active must be true or false.', 'invalidValue');
    changes = { userName, displayName, ...(oid !== undefined ? { externalId: oid } : {}), ...(active !== undefined ? { active } : {}) };
  }
  const r = await call('update', 'POST', { id, changes });
  if (!r) return unavailable();
  if (!r.ok) return fromStore(r);
  noteVerdict(tenant, r.body.user.oid, !r.body.user.active, now);
  return send(userResource(env, r.body.user));
}

// ======================= Store half: runs inside the tenant LibraryStore object, system role only =======================
// Library word `scim` (library-routes.js, system block). Every query carries the tenant from the verified x-atlas-tenant header (the Worker
// sets it from SCIM_TENANT, never from the request), so one tenant's SCIM can never read or change another tenant's rows.
//   GET  scim/check?oid=<guid>                    -> { deprovisioned }
//   POST scim/list | get | create | update | delete
const TABLE = `CREATE TABLE IF NOT EXISTS scim_users (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, oid TEXT NOT NULL, user_name TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1, deleted INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  deactivated_at TEXT)`;
// deactivated_at (follow-up 5 review): when `active` last flipped to false; NULL while active. The admin erasure's grace period counts from it.
const ensured = new WeakSet();
function ensure(lib) {
  if (ensured.has(lib)) return;
  lib.schema(() => {
    lib.exec(TABLE);
    const cols = lib.rows("SELECT name FROM pragma_table_info('scim_users')").map(r => r.name);
    if (cols.length && !cols.includes('deactivated_at')) Library.migrate(lib, 'scim-users-deactivated-at'); // additive: an older leaver reads as no time
    lib.exec('CREATE UNIQUE INDEX IF NOT EXISTS scim_users_tenant_oid ON scim_users(tenant, oid)');
    lib.exec('CREATE INDEX IF NOT EXISTS scim_users_name_lc ON scim_users(tenant, lower(user_name))');
  });
  ensured.add(lib);
}
const tableReady = (lib, name) => !!lib.rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", name)[0];
const view = r => ({ id: r.id, oid: r.oid, userName: r.user_name, displayName: r.display_name, active: Number(r.active) === 1, createdAt: r.created_at, updatedAt: r.updated_at });
const refuse = (status, scimType) => ({ status, body: { error: scimType, scimType } });
const byId = (lib, tenant, id) => lib.rows('SELECT * FROM scim_users WHERE tenant = ? AND id = ? AND deleted = 0', tenant, id)[0];
const byOid = (lib, tenant, oid) => lib.rows('SELECT * FROM scim_users WHERE tenant = ? AND oid = ?', tenant, oid)[0];
const nameTaken = (lib, tenant, userName, exceptId) => !!lib.rows('SELECT id FROM scim_users WHERE tenant = ? AND deleted = 0 AND lower(user_name) = ? AND id <> ?', tenant, userName.toLowerCase(), exceptId)[0];

// One audit line per change: the operation, the ATLAS id and the subject pseudonym (the first 16 characters of the page's subject key). Never a name.
function audit(lib, env, action, row, tenant, extra = '') {
  const key = auditKey(env), subj = key == null ? '' : hmacHex(key, `${tenant}:${row.oid}`).slice(0, 16);
  lib.log('library', 'scim', action, `id=${row.id} subj=${subj}${extra}`);
}
// The addresses an invitation to this person can carry: their userName and the email of their profile (the address they signed in with).
function addressesOf(lib, tenant, oid, userName) {
  const out = new Set();
  if (userName) out.add(userName.toLowerCase());
  if (tableReady(lib, 'profiles')) {
    for (const r of lib.rows("SELECT email FROM profiles WHERE lower(subject) = ? AND lower(COALESCE(tenant, '')) = ? LIMIT 3", `${tenant}:${oid}`, tenant)) if (r.email) out.add(String(r.email).toLowerCase());
  }
  return [...out].slice(0, 4);
}
// Closes the person's open invitations and dismisses their pending outreach, the same two statuses the Teams decline and the reviewer's dismiss use.
// Only this tenant's rows. Returns how many invitations were closed. Runs inside a recorded block.
function closeInvitations(lib, tenant, addresses) {
  let closed = 0;
  const outreach = tableReady(lib, 'outreach');
  for (const a of addresses) {
    lib.exec(`UPDATE invitations SET status = 'dismissed' WHERE lower(COALESCE(tenant, '')) = ? AND lower(email) = ? AND ${OPEN_INVITATION_SQL}`, tenant, a);
    closed += Number(lib.rows('SELECT changes() AS n')[0]?.n || 0);
    if (outreach) lib.exec("UPDATE outreach SET status = 'dismissed', reason = ? WHERE lower(COALESCE(tenant, '')) = ? AND lower(to_email) = ? AND status IN ('pending_approval', 'blocked_external', 'failed')", REASONS.closed, tenant, a);
  }
  return closed;
}

function createUser(lib, env, tenant, b) {
  const userName = userNameOf(b.userName), displayName = b.displayName === undefined ? '' : displayNameOf(b.displayName), oid = oidOf(b.oid), active = b.active === undefined ? true : activeOf(b.active);
  if (userName === null || displayName === null || oid === null || active === null) return refuse(400, 'invalidValue');
  const existing = byOid(lib, tenant, oid);
  if (existing && !Number(existing.deleted)) return refuse(409, 'uniqueness');
  if (nameTaken(lib, tenant, userName, existing?.id ?? '')) return refuse(409, 'uniqueness');
  return lib.recorded(() => {
    const now = lib.now();
    let id;
    if (existing) { // the same person comes back after a DELETE: the record is revived
      id = existing.id;
      lib.exec('UPDATE scim_users SET user_name = ?, display_name = ?, active = ?, deleted = 0, updated_at = ?, deactivated_at = ? WHERE id = ? AND tenant = ?', userName, displayName, active ? 1 : 0, now, active ? null : now, id, tenant);
    } else {
      id = lib.newId();
      lib.exec('INSERT INTO scim_users (id, tenant, oid, user_name, display_name, active, deleted, created_at, updated_at, deactivated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)', id, tenant, oid, userName, displayName, active ? 1 : 0, now, now, active ? null : now);
    }
    const row = lib.rows('SELECT * FROM scim_users WHERE id = ?', id)[0];
    const closed = active ? 0 : closeInvitations(lib, tenant, addressesOf(lib, tenant, oid, userName));
    audit(lib, env, 'scim create', row, tenant, existing ? ' revived=1' : '');
    if (!active) audit(lib, env, 'scim deactivate', row, tenant, ` closed=${closed}`);
    return { body: { user: view(row) }, status: 201 };
  });
}

// `changes` holds only the attributes the caller set (PATCH) or all of them (PUT); an absent `active` never changes it.
function updateUser(lib, env, tenant, id, changes) {
  const row = byId(lib, tenant, id);
  if (!row) return refuse(404, 'notFound');
  const c = changes && typeof changes === 'object' ? changes : {};
  if (c.externalId !== undefined && oidOf(c.externalId) !== row.oid) return refuse(400, 'mutability'); // the objectId is the person: it never moves
  const userName = c.userName === undefined ? row.user_name : userNameOf(c.userName);
  const displayName = c.displayName === undefined ? row.display_name : displayNameOf(c.displayName);
  const active = c.active === undefined ? Number(row.active) === 1 : activeOf(c.active);
  if (userName === null || displayName === null || active === null) return refuse(400, 'invalidValue');
  if (userName.toLowerCase() !== String(row.user_name).toLowerCase() && nameTaken(lib, tenant, userName, row.id)) return refuse(409, 'uniqueness');
  const was = Number(row.active) === 1, renamed = userName !== row.user_name || displayName !== row.display_name;
  if (!renamed && active === was) return { body: { user: view(row) } };
  return lib.recorded(() => {
    const now = lib.now(), since = active ? null : was ? now : row.deactivated_at; // set when active flips to false, cleared when it flips back
    lib.exec('UPDATE scim_users SET user_name = ?, display_name = ?, active = ?, updated_at = ?, deactivated_at = ? WHERE id = ? AND tenant = ?', userName, displayName, active ? 1 : 0, now, since ?? null, row.id, tenant);
    const next = lib.rows('SELECT * FROM scim_users WHERE id = ?', row.id)[0];
    if (renamed) audit(lib, env, 'scim update', next, tenant);
    if (was && !active) audit(lib, env, 'scim deactivate', next, tenant, ` closed=${closeInvitations(lib, tenant, addressesOf(lib, tenant, row.oid, userName))}`);
    if (!was && active) audit(lib, env, 'scim reactivate', next, tenant);
    return { body: { user: view(next) } };
  });
}

// DELETE keeps the objectId and the deactivated flag (the lockout needs them) and erases the names.
function deleteUser(lib, env, tenant, id) {
  const row = byId(lib, tenant, id);
  if (!row) return refuse(404, 'notFound');
  return lib.recorded(() => {
    const closed = closeInvitations(lib, tenant, addressesOf(lib, tenant, row.oid, row.user_name));
    const now = lib.now();
    lib.exec("UPDATE scim_users SET user_name = '', display_name = '', active = 0, deleted = 1, updated_at = ?, deactivated_at = COALESCE(deactivated_at, ?) WHERE id = ? AND tenant = ?", now, now, row.id, tenant);
    audit(lib, env, 'scim delete', row, tenant, ` closed=${closed}`);
    return { body: { oid: row.oid } };
  });
}

function listUsers(lib, tenant, b) {
  const startIndex = pageNumber(b.startIndex, 1, 1, 1000000), count = pageNumber(b.count, PAGE_MAX, 0, PAGE_MAX);
  let where = 'tenant = ? AND deleted = 0', args = [tenant];
  // An erased userName is '' and is never a match (a filter for "" finds nothing); no match is a 0-result list, never an invented one.
  if (b.attr === 'userName') { where += " AND user_name != '' AND lower(user_name) = ?"; args = [tenant, String(b.value ?? '').toLowerCase()]; }
  else if (b.attr === 'externalId') { where += ' AND oid = ?'; args = [tenant, String(b.value ?? '').toLowerCase()]; }
  const total = Number(lib.rows(`SELECT COUNT(*) AS n FROM scim_users WHERE ${where}`, ...args)[0].n);
  const items = count ? lib.rows(`SELECT * FROM scim_users WHERE ${where} ORDER BY created_at, id LIMIT ? OFFSET ?`, ...args, count, startIndex - 1).map(view) : [];
  return { body: { items, total } };
}

// ---- follow-up 1: the daily jobs do not re-invite a leaver ----
// The six-month scan, the staffing due dates (maintenance.js), the staffing CSV import and the webhook trigger (outreach.js) ask this before each
// invitation. A person whose SCIM record in SCIM_TENANT says deprovisioned is skipped, matched by the same two keys the close uses: the userName,
// and the sign-in address of the profile row of their tid:oid (the only key left after DELETE erased the names). Only while SCIM is on and only
// for invitations of SCIM_TENANT. null: nothing to check.
// Review fix: the keys are read once per run, two statements whatever the number of candidates, into a Set of at most `max` keys per statement.
// Past that bound each candidate is answered by the same statements narrowed to its key (index lookups, remembered). The profile join uses the
// index expressions of library.js (lower(trim(subject)), lower(trim(email))), so no statement scans profiles. A key that an active, non-deleted
// record holds as its userName (a rehire, a recycled UPN) is not suppressed: an invitation to it is for that active person.
const GONE = '(s.active != 1 OR s.deleted = 1)';
const SUPPRESS_MAX = 20000;
const notHeldByActive = k => `NOT EXISTS (SELECT 1 FROM scim_users a WHERE a.tenant = s.tenant AND a.active = 1 AND a.deleted = 0 AND lower(a.user_name) = ${k})`;
const SUPPRESS_KEYS = [
  { key: 'lower(s.user_name)', text: `SELECT DISTINCT lower(s.user_name) AS k FROM scim_users s WHERE s.tenant = ? AND ${GONE} AND s.user_name != ''` },
  { key: 'lower(trim(p.email))', profiles: true, text: `SELECT DISTINCT lower(trim(p.email)) AS k FROM scim_users s
    JOIN profiles p ON lower(trim(p.subject)) = s.tenant || ':' || s.oid AND s.oid = substr(lower(trim(p.subject)), 38)
    WHERE s.tenant = ? AND ${GONE} AND trim(COALESCE(p.email, '')) != '' AND lower(trim(COALESCE(p.tenant, ''))) = s.tenant` },
].map(q => ({ ...q, text: `${q.text} AND ${notHeldByActive(q.key)}` }));
export function invitationSuppressor(lib, env, tenant, { max = SUPPRESS_MAX } = {}) {
  const t = String(tenant || '').trim().toLowerCase();
  if (!scimOn(env) || !t || t !== scimTenant(env) || !tableReady(lib, 'scim_users')) return null;
  const profiles = tableReady(lib, 'profiles') && lib.profilesReady(); // creates the profile indexes the join relies on
  const queries = SUPPRESS_KEYS.filter(q => profiles || !q.profiles), norm = v => String(v || '').trim().toLowerCase();
  const keys = new Set();
  let bounded = true;
  for (const q of queries) {
    const rows = lib.rows(`${q.text} LIMIT ?`, t, max + 1);
    if (rows.length > max) { bounded = false; break; }
    for (const r of rows) keys.add(norm(r.k));
  }
  if (bounded) return address => { const a = norm(address); return !!a && keys.has(a); };
  keys.clear();
  const seen = new Map();
  return address => {
    const a = norm(address);
    if (!a) return false;
    if (!seen.has(a)) {
      if (seen.size >= SUPPRESS_MAX) seen.clear();
      seen.set(a, queries.some(q => !!lib.rows(`${q.text} AND ${q.key} = ? LIMIT 1`, t, a)[0]));
    }
    return seen.get(a);
  };
}

// ---- follow-up 2: subject rights ----
// The record is part of the person's export. Erasure keeps the tombstone (ATLAS id, objectId, active, deleted, the timestamps): deleting the row
// would un-block a leaver, and for an active person it would turn Entra's later PATCH active=false on the id it holds into a 404. Review fix: while
// the record is active and not deleted the userName is kept too, because Entra finds the record by `userName eq` before it patches; with no match it
// POSTs a create, which is a 409 on the existing objectId, so the deactivation would never land and the leaver would never be locked out. Only the
// displayName is erased then. Once deprovisioned or deleted, the userName is erased as well (the objectId tombstone keeps the lockout).
// The decision note (ATL-125b-scim.md) records why.
const ownOid = (user, tenant) => { const m = SUBJECT.exec(String(user?.email || '').trim().toLowerCase()); return m && m[1] === String(tenant || '').toLowerCase() ? m[2] : null; };
export function scimRecordFor(lib, user, tenant) {
  const oid = ownOid(user, tenant);
  const r = oid && tableReady(lib, 'scim_users') ? byOid(lib, String(tenant).toLowerCase(), oid) : null;
  return r ? { id: r.id, objectId: r.oid, userName: r.user_name, displayName: r.display_name, active: Number(r.active) === 1, deleted: Number(r.deleted) === 1, createdAt: r.created_at, updatedAt: r.updated_at, deactivatedAt: r.deactivated_at ?? null } : null;
}
// Runs inside the caller's erasure transaction. Returns 1 when a name was erased, else 0.
export function eraseScimRecordFor(lib, user, { tenant } = {}) {
  const t = String(tenant || '').toLowerCase(), oid = ownOid(user, t);
  const r = oid && tableReady(lib, 'scim_users') ? byOid(lib, t, oid) : null;
  if (!r) return 0;
  const matchable = Number(r.active) === 1 && Number(r.deleted) !== 1; // Entra still matches this record by userName: keep it (security purpose)
  if (r.display_name === '' && (matchable || r.user_name === '')) return 0;
  if (matchable) lib.exec("UPDATE scim_users SET display_name = '' WHERE id = ? AND tenant = ?", r.id, t);
  else lib.exec("UPDATE scim_users SET user_name = '', display_name = '' WHERE id = ? AND tenant = ?", r.id, t);
  return 1;
}

export function storeRoutes(ctx) {
  const { parts, method, user, lib, env, url } = ctx, body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
  if (user.role !== 'system') return { status: 403, body: { error: 'forbidden' } };
  const tenant = String(user.tenant || '').toLowerCase();
  if (!TENANT_ID.test(tenant)) return { status: 403, body: { error: 'A verified tenant is required.' } };
  const op = parts[1];
  if (parts.length !== 2) return { status: 404, body: { error: 'Not found.' } };
  if (method === 'GET' && op === 'check') {
    const oid = oidOf(url.searchParams.get('oid'));
    if (!oid) return { status: 400, body: { error: 'oid must be a GUID.' } };
    if (!tableReady(lib, 'scim_users')) return { body: { deprovisioned: false } }; // never provisioned: nothing to refuse, nothing written
    const r = byOid(lib, tenant, oid);
    return { body: { deprovisioned: !!r && (Number(r.active) !== 1 || Number(r.deleted) === 1) } };
  }
  if (method === 'GET' && op === 'subject') return leaverSubject(lib, tenant, oidOf(url.searchParams.get('oid')));
  if (method !== 'POST') return { status: 404, body: { error: 'Not found.' } };
  if (op === 'dsar-audit') return leaverAuditRow(lib, env, tenant, body);
  ensure(lib);
  if (op === 'list') return listUsers(lib, tenant, body);
  if (op === 'get') { const r = ATLAS_ID.test(String(body.id)) ? byId(lib, tenant, body.id) : null; return r ? { body: { user: view(r) } } : refuse(404, 'notFound'); }
  if (op === 'create') return createUser(lib, env, tenant, body);
  if (op === 'update') return ATLAS_ID.test(String(body.id)) ? updateUser(lib, env, tenant, body.id, body.changes) : refuse(404, 'notFound');
  if (op === 'delete') return ATLAS_ID.test(String(body.id)) ? deleteUser(lib, env, tenant, body.id) : refuse(404, 'notFound');
  return { status: 404, body: { error: 'Not found.' } };
}

// ---- follow-up 5: an admin runs the export or erasure of a leaver ----
// A deprovisioned person is refused on /api/me/* like everywhere else, so an admin runs their export or erasure (POST /api/admin/subject-rights/*,
// app.js). These are its two store calls and its request parsing. The route acts only on an objectId this store holds as deprovisioned or deleted.
// Store half: the state of one objectId and, only for a leaver, the sign-in address of their profile row (the address their own erasure would use).
// Review fix (address reuse): when that address now belongs to someone else in this tenant (another person's profile row, an active record's userName,
// or any other SCIM record's userName), no address is given: the leaver's rows are then reached by tid:oid only, and `addressShared` says so. A recycled
// mailbox must never let one person's erasure or export reach another person's invitations, outreach or stories.
// `inactiveMs`: how long ago `active` flipped to false, on this store's clock (the one that stamped it); null when no time was recorded.
function leaverSubject(lib, tenant, oid) {
  if (!oid) return { status: 400, body: { error: 'oid must be a GUID.' } };
  const r = tableReady(lib, 'scim_users') ? byOid(lib, tenant, oid) : null;
  if (!r) return { body: { state: 'unknown' } };
  if (Number(r.active) === 1 && Number(r.deleted) !== 1) return { body: { state: 'active' } }; // never an address for an active person
  const p = tableReady(lib, 'profiles') ? lib.rows("SELECT email FROM profiles WHERE lower(subject) = ? AND lower(COALESCE(tenant, '')) = ? AND COALESCE(email, '') != '' LIMIT 1", `${tenant}:${oid}`, tenant)[0] : null;
  const mail = p ? String(p.email) : '', shared = !!mail && addressHeldByOther(lib, tenant, oid, mail);
  const since = Date.parse(r.deactivated_at ?? ''), inactiveMs = Number.isFinite(since) ? Math.max(0, Date.parse(lib.now()) - since) : null;
  return { body: { state: Number(r.deleted) === 1 ? 'deleted' : 'deprovisioned', mail: shared ? '' : mail, addressShared: shared, inactiveMs } };
}
// Index lookups only (profiles_email_lc, scim_users_name_lc).
function addressHeldByOther(lib, tenant, oid, mail) {
  const a = mail.trim().toLowerCase();
  if (tableReady(lib, 'profiles') && lib.rows("SELECT 1 AS x FROM profiles WHERE lower(trim(email)) = ? AND lower(COALESCE(tenant, '')) = ? AND lower(trim(subject)) != ? LIMIT 1", a, tenant, `${tenant}:${oid}`)[0]) return true;
  return !!lib.rows("SELECT 1 AS x FROM scim_users WHERE tenant = ? AND lower(user_name) = ? AND user_name != '' AND (oid != ? OR (active = 1 AND deleted = 0)) LIMIT 1", tenant, a, oid)[0];
}
// Store half: the hash-chained audit row. Actor and target are pseudonyms (the first 16 characters of the subject key), plus counts; never content.
// An erasure row carries the whole outcome as numbers and 0/1 flags (review fix): this store's held items, erased flag, auditPending, auditRefused, whether
// rows by address were skipped, and the second store's (`s2=1`, then its erased flag, rows, held items, auditPending, auditRefused) or `s2=0` when none.
const PSEUDO = /^[0-9a-f]{16}$/;
const count = v => { const x = Number(v); return Number.isInteger(x) && x >= 0 ? x : null; };
const flag = v => (v === true ? 1 : v === false ? 0 : null);
function eraseDetail(b) {
  const head = [['held', count(b.held)], ['erased', flag(b.erased)], ['auditPending', flag(b.auditPending)], ['auditRefused', flag(b.auditRefused)], ['addrSkipped', flag(b.addrSkipped)]];
  const s = b.s2, tail = s === null ? [['s2', 0]] : s && typeof s === 'object'
    ? [['s2', 1], ['s2erased', flag(s.erased)], ['s2n', count(s.n)], ['s2held', count(s.held)], ['s2auditPending', flag(s.auditPending)], ['s2auditRefused', flag(s.auditRefused)]] : [['s2', null]];
  const parts = [...head, ...tail];
  return parts.every(([, v]) => v !== null) ? parts.map(([k, v]) => ` ${k}=${v}`).join('') : null;
}
function leaverAuditRow(lib, env, tenant, b) {
  const oid = oidOf(b.oid), key = auditKey(env), n = count(b.n), extra = b.action === 'erase' ? eraseDetail(b) : '';
  if (!oid || !['export', 'erase'].includes(b.action) || !PSEUDO.test(String(b.by)) || n === null || extra === null || key == null) return { status: 400, body: { error: 'Bad audit row.' } };
  const subj = hmacHex(key, `${tenant}:${oid}`).slice(0, 16);
  lib.recorded(() => lib.log('privacy', 'admin:' + b.by, b.action === 'erase' ? 'admin subject erasure' : 'admin subject export', `subj=${subj} n=${n}${extra}`));
  return { body: { ok: true } };
}
// Worker half. The body: { objectId (GUID), cursor (export, optional), confirm: true (erase, required) }.
export function leaverRequest(text, action) {
  let b; try { b = JSON.parse(text); } catch { b = null; }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'The body must be a JSON object.', code: 'BAD_BODY' };
  const oid = oidOf(b.objectId);
  if (!oid) return { error: 'objectId must be a GUID.', code: 'BAD_OBJECT_ID' };
  if (action === 'erase' && b.confirm !== true) return { error: 'Erasure needs confirm: true.', code: 'CONFIRM_REQUIRED' };
  const cursor = action === 'export' && b.cursor != null ? b.cursor : '';
  if (typeof cursor !== 'string' || cursor.length > 4000) return { error: 'That export cursor is not valid.', code: 'BAD_CURSOR' };
  return { oid, cursor };
}
// Review fix: a deprovisioned (not deleted) person is erased only ADMIN_ERASE_GRACE_DAYS (default 30, 0 to 3650; anything else is the default) after
// the deactivation, so a mistaken removal in Entra can still be undone; with no recorded time the wait has not passed. Export never waits, nor does a
// deleted record. Returns null when the erasure may run, else { graceDays }.
export const ADMIN_ERASE_GRACE_DAYS = 30;
export function eraseGraceDays(env) {
  const raw = String(env?.ADMIN_ERASE_GRACE_DAYS ?? '').trim(), n = Number(raw);
  return raw !== '' && Number.isInteger(n) && n >= 0 && n <= 3650 ? n : ADMIN_ERASE_GRACE_DAYS;
}
export function eraseWait(env, leaver) {
  if (leaver.state === 'deleted') return null;
  const days = eraseGraceDays(env);
  return leaver.inactiveMs !== null && leaver.inactiveMs >= days * 86400000 ? null : { graceDays: days };
}
// The outcome of an erasure answer (rightsRun's body) as the audit row records it: counts and flags only, never content or a reason text.
const total = c => Object.values(c && typeof c === 'object' ? c : {}).reduce((a, v) => a + (Number(v) || 0), 0);
const heldOf = v => (Array.isArray(v) ? v.length : 0);
export function eraseOutcome(b) {
  const key = ['sealedStore', 'tenantStore'].find(k => typeof b?.[k + 'Erased'] === 'boolean'), s = key && b[key] && typeof b[key] === 'object' ? b[key] : {};
  return { n: total(b?.counts), held: heldOf(b?.pendingReview), erased: b?.libraryErased === true, auditPending: b?.auditPending === true, auditRefused: !!b?.auditRefused,
    s2: key ? { erased: b[key + 'Erased'] === true, n: total(s.counts), held: heldOf(s.pendingReview), auditPending: s.auditPending === true, auditRefused: !!s.auditRefused } : null };
}
// The SCIM state of one objectId: { state: unknown | active | deprovisioned | deleted, mail, addressShared, inactiveMs }. Throws when the store cannot
// answer within timeoutMs or answers anything else; the route then refuses (fail closed, unlike the page lockout check).
export async function leaverState(env, oid, { timeoutMs = CHECK_TIMEOUT_MS } = {}) {
  let timer;
  try {
    const r = await Promise.race([storeFetch(env, scimTenant(env), 'subject?oid=' + oid, 'GET'), new Promise((_, no) => { timer = setTimeout(() => no(new Error('timeout')), timeoutMs); })]);
    if (!r.ok || !['unknown', 'active', 'deprovisioned', 'deleted'].includes(r.body?.state)) throw new Error('store');
    const ms = r.body.inactiveMs;
    return { state: r.body.state, mail: typeof r.body.mail === 'string' ? r.body.mail : '', addressShared: r.body.addressShared === true,
      inactiveMs: typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? ms : null };
  } finally { clearTimeout(timer); }
}
// Writes the audit row in the SCIM tenant store. true when written; never throws.
export async function leaverAudit(env, row) {
  try { return (await storeFetch(env, scimTenant(env), 'dsar-audit', 'POST', row)).ok; } catch { return false; }
}
// Rows in an export answer, for the audit count: every list, plus the profile and SCIM record when present. Content is never read.
export function exportRows(o) {
  let n = 0;
  for (const [k, v] of Object.entries(o || {})) {
    if (k === 'notCovered') continue;
    if (Array.isArray(v)) n += v.length;
    else if (k === 'sealedStore') n += exportRows(v);
    else if ((k === 'profile' || k === 'scim') && v && typeof v === 'object') n += 1;
  }
  return n;
}
