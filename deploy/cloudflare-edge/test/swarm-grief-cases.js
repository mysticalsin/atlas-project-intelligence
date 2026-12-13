// Grief swarm: hostile HTTP cases for the edge Worker behind dev/local-server.mjs, and the oracle that calls a response a crash.
// Shared by dev/grief-fuzz.mjs (the long run against a booted local target) and test/swarm-grief-*.test.js (replay of saved seeds and
// a short fixed-seed run). A case is plain JSON, so every crash can be saved as a replay seed and run again byte for byte.
//
// Case: { seed, steps: [{ method, path, user, role, csrf, origin, headers, body, bodyRepeat, repeat }] }
//   user    '' = no identity (no x-atlas-dev-user); else the dev identity the local target signs an Access token for
//   role    'user' | 'admin'
//   csrf    'auto' (the token /api/bootstrap gave this user) | 'none' | 'other' (another user's token) | any literal string
//   origin  'auto' (the target origin) | 'none' | any literal string
//   body    string or null; bodyRepeat: { chunk, times } builds a huge body without storing it in the seed
//   repeat  >1 sends that many copies at once (concurrent duplicates)
//   `{id}` in a path is replaced by the last story id any earlier step got back (out-of-order calls on real objects).
import { rng } from './prop.js';

export const HEX32 = '0123456789abcdef0123456789abcdef';
const T = '11111111-1111-4111-8111-111111111111';

// A valid story reference (same shape the local-server tenant test seeds), so mutations reach past validation.
export const REF = () => ({ title: 'Claims triage', stage: 'Production', sector: 'Insurance', consultant: { name: 'Alex', role: 'Data engineer' },
  client: { name: 'Zebracorp', location: 'Lyon', contact: 'Head of Claims' },
  details: { projectId: 'PRJ-1', country: 'France', start: '2024-03', end: '2024-11', teamSize: 6, teamRoles: ['Data engineer'], technologies: ['Python'], deliverables: ['Routing model'], serviceLines: ['Data & AI'], consultants: [], links: [] },
  answers: ['Zebracorp had claims bouncing between three teams, slowing payouts for customers across the region.', 'I designed and built the routing model and ran the pilot with two teams.',
    'We compared rules against a model, chose the model, and kept a manual fallback for edge cases.', 'Triage fell from 40 to 12 minutes per claim according to the operations dashboard.',
    'Operations dashboard export v3, before and after quarters.', 'Any insurer or service desk with manual routing and a measurable queue would benefit.'],
  validation: { manager: { name: 'Sam', email: 'manager@mantu.com' }, managerStaff: false } });

// Every fixed route the Worker or the library answers (harvested from src/*.js), plus the library words and actions.
export const STATIC_PATHS = ['/', '/confirm', '/privacy', '/go/start', '/go/signed-in', `/go/gap/${HEX32}`, `/go/confirm/${HEX32}`, '/go/nope',
  '/.well-known/oauth-protected-resource', '/mcp', '/mcp/', '/teams/tab', '/scim/v2', '/scim/v2/Users', '/scim/v2/Groups', '/auth', '/auth/login', '/auth/callback', '/auth/logout',
  '/api/bootstrap', '/api/consent', '/api/csp-report', '/api/directory/push', '/api/triggers', '/api/teams/messages', '/api/me/erase', '/api/me/export',
  '/api/voice', '/api/limit', '/api/memory', '/api/memory/forget', '/api/sheet/x', '/api/sheet/../../etc', '/api/transcribe', '/api/jev/classify', '/api/studio/audition', '/api/test-voice',
  '/api/crm/status', '/api/crm/accounts', '/api/crm/opportunities', '/api/admin/integrations', '/api/admin/integrations/crm/test', '/api/admin/integrations/graph/test',
  '/api/admin/subject-rights/export', '/api/admin/subject-rights/erase', '/api/admin/ai/providers', '/api/admin/ai/providers/openai', '/api/admin/ai/live', '/api/admin/ai/live/ticket', '/api/admin/scale',
  '/api/v1', '/api/v1/', '/api/v1/match', '/api/v1/openapi.json', '/api/v1/stories', '/api/v1/stories/{id}', '/api/privacy/erase', '/api/privacy/export',
  '/api/library', '/api/library/', '/api/library/{id}', '/api/library/{id}/validate', '/api/library/{id}/withdraw', '/api/library/{id}/reinstate', '/api/library/{id}/review',
  '/api/library/{id}/slides', '/api/library/{id}/revisions/1', '/api/library/{id}/revisions/-1', '/api/library/admin/scale', '/api/library/admin/chain', '/api/library/admin/chain/acknowledge',
  '/api/library/admin/vectors', '/api/library/admin/restore', '/api/library/admin/migration', '/api/library/admin/studio/drafts/x/simulate', '/api/library/bids', '/api/library/bids/{id}',
  '/api/library/bids/{id}/crm', '/api/library/bids/{id}/crm-note', '/api/library/confirmations', '/api/library/confirmations/inbox', '/api/library/crm-sent', '/api/library/directory/import',
  '/api/library/recommend', '/api/library/merge', '/api/library/analytics', '/api/library/insights', '/api/library/export', '/api/library/import', '/api/library/invitations', '/api/library/invitations/x',
  '/api/library/registry', '/api/library/registry/walk', '/api/library/scan-stale', '/api/library/teams-event', '/api/library/trigger', '/api/library/vector-slice', '/api/library/verify-chain',
  '/api/library/voice-runs', '/api/library/erasure-holds', '/api/library/erasure-holds/x/resolve', '/api/library/rights/targets', '/api/library/privacy/delete', '/api/library/profile',
  '/api/library/profile/delete', '/api/library/people', '/api/library/directory', '/api/library/ask', '/api/library/wins', '/api/library/gaps', '/api/library/claims', '/api/library/outreach',
  '/api/library/staffing', '/api/library/studio', '/api/library/journey', '/api/library/ai-keys'];
export const WORDS = ['access', 'action', 'admin', 'analytics', 'answer', 'approve', 'ask', 'attach', 'audit', 'begin', 'bids', 'cancel', 'chain', 'chain-verify', 'check', 'claim', 'claims',
  'clear', 'confirmations', 'consent', 'consents', 'create', 'crm', 'crm-note', 'decline', 'delete', 'detach', 'digest', 'directory', 'discard', 'disclosure', 'dismiss', 'done', 'drafts',
  'dry-run', 'end', 'erase', 'erasure-holds', 'eval', 'explain', 'export', 'finish', 'gaps', 'get', 'guidance', 'housekeeping', 'import', 'inbox', 'insights', 'install', 'interview',
  'invitations', 'journey', 'list', 'map-draft', 'match', 'merge', 'metrics', 'migration', 'open', 'outreach', 'people', 'preview', 'privacy', 'profile', 'profile-daily', 'prospect', 'publish',
  'purge-telemetry', 'reconcile', 'recommend', 'registry', 'reinstate', 'release', 'remove', 'reply', 'resolve', 'restore', 'retention', 'review', 'revisions', 'rights', 'rollback', 'runs',
  'scale', 'scan-stale', 'schedule', 'simulate', 'skill', 'slides', 'staffing', 'start', 'status', 'stop', 'studio', 'targets', 'ticket-use', 'trigger', 'unfreeze', 'uninstall', 'update',
  'upsert', 'validate', 'vectors', 'versions', 'walk', 'wins', 'withdraw', 'witnesses', '{id}', HEX32, '0', '-1', 'NaN', '__proto__', 'constructor', 'toString', 'hasOwnProperty'];
const METHODS = [[10, 'GET'], [12, 'POST'], [2, 'PUT'], [2, 'PATCH'], [3, 'DELETE'], [1, 'HEAD'], [1, 'OPTIONS'], [1, 'TRACE'], [1, 'PROPFIND']];
const FIELDS = ['localId', 'reference', 'id', 'ids', 'title', 'email', 'emails', 'tenant', 'status', 'reason', 'note', 'notes', 'items', 'query', 'q', 'text', 'customer', 'brief', 'limit',
  'offset', 'cursor', 'page', 'consent', 'answers', 'revision', 'version', 'score', 'decision', 'action', 'target', 'into', 'from', 'to', 'name', 'role', 'roles', 'sub', 'oid', 'tid', 'mode',
  'scope', 'confirm', 'dryRun', 'stories', 'refs', 'bid', 'bidId', 'storyId', 'storyIds', 'gapId', 'claimId', 'language', 'lang', 'voice', 'seconds', 'duration', 'summary', 'checks', 'bucket',
  'max', 'windowMs', 'kind', 'type', 'value', 'values', 'data', 'state', 'expires', 'expiresAt', 'when', 'at', 'since', 'until', 'days', 'k', 'n', 'weights', 'filters', 'sector', 'country',
  'industry', 'practice', 'manager', 'members', 'consultant', 'client', 'details', 'validation', 'withdrawReason', 'message', 'channel', 'provider', 'model', 'key', 'apiKey', 'url', 'link',
  '__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty', ''];

// Values that break naive code: numbers out of range, wrong types, prototype keys, odd unicode, deep and wide structures.
function hostileValue(r, depth = 0) {
  return r.weighted([
    [3, () => r.pick([NaN, -1, -0, 0, 1, 1.5, 2 ** 31, -(2 ** 31), 2 ** 53 + 1, Number.MAX_SAFE_INTEGER, 1e308, -1e308, Infinity, 5e-324])],
    [3, () => r.pick(['', ' ', 'NaN', '-1', '1e309', 'Infinity', '0x10', 'null', 'undefined', 'true', '[]', '{}', '__proto__', 'constructor', '../../etc/passwd', '%2e%2e%2f', '\u0000',
      'a'.repeat(r.int(1000, 70000)), 'x@y', 'tony@mantu.com', 'Tony@Mantu.COM', ' tony@mantu.com ', T, T.toUpperCase(), HEX32, '2026-13-45', '2026-02-30T25:61:61Z', '9999-12-31T23:59:59Z',
      '0000-00-00', 'Robert\'); DROP TABLE refs;--', '\' OR 1=1 --', '<script>alert(1)</script>', '${7*7}', '{{7*7}}', '\ud800', '\udfff', 'é', '‮⁦abc', '﻿', '  '])],
    [3, () => r.unicode(0, r.pick([3, 40, 400]))],
    [1, () => null], [1, () => true], [1, () => false],
    [2, () => depth > 3 ? [] : r.array(x => hostileValue(x, depth + 1), 0, r.pick([2, 5, 50]))],
    [2, () => depth > 3 ? {} : hostileObject(r, depth + 1)],
    [1, () => { let v = 'leaf'; const n = r.pick([50, 500, 3000]); for (let i = 0; i < n; i++) v = r.bool() ? [v] : { a: v }; return v; }],
    [1, () => Array.from({ length: r.pick([1000, 20000]) }, (_, i) => i)],
  ]);
  ;
}
function hostileObject(r, depth = 0) {
  const o = {}, n = r.int(0, 8);
  // An own data property, so "__proto__" and "constructor" reach the wire as keys instead of changing this object's prototype.
  for (let i = 0; i < n; i++) Object.defineProperty(o, r.pick(FIELDS), { value: hostileValue(r, depth), enumerable: true, writable: true, configurable: true });
  return o;
}
// A valid reference with a few fields replaced by hostile values (reaches the deep validation and storage code).
function mutatedRef(r) {
  const ref = REF(), n = r.int(0, 4);
  for (let i = 0; i < n; i++) {
    let obj = ref; const keys = []; let k;
    for (;;) { const ks = Object.keys(obj); if (!ks.length) break; k = r.pick(ks); keys.push(k); if (obj[k] && typeof obj[k] === 'object' && r.bool(0.5)) obj = obj[k]; else break; }
    if (k !== undefined) obj[k] = r.bool(0.15) ? undefined : hostileValue(r, 2);
  }
  if (r.bool(0.1)) Object.defineProperty(ref, r.pick(FIELDS), { value: hostileValue(r, 2), enumerable: true, writable: true, configurable: true });
  return ref;
}
function bodyFor(r, method, path) {
  if (method === 'GET' || method === 'HEAD') return r.bool(0.05) ? { body: '{"a":1}' } : { body: null };
  return r.weighted([
    [5, () => ({ body: JSON.stringify(path.startsWith('/api/library') && r.bool(0.6) ? { localId: r.bool(0.7) ? 'l' + r.int(0, 5) : hostileValue(r), reference: mutatedRef(r), ...(r.bool(0.3) ? hostileObject(r) : {}) } : hostileObject(r)) })],
    [3, () => ({ body: JSON.stringify(hostileValue(r)) })],
    [1, () => ({ body: r.pick(['', '{', '{"a":', 'null', '[]', '"x"', '1', 'NaN', '{"__proto__":{"admin":true}}', '{"constructor":{"prototype":{"x":1}}}', '\u0000\u0001', '﻿{}', '{"a":1}{"b":2}', 'a=1&b=2', '<?xml version="1.0"?><a/>']) })],
    [1, () => ({ body: r.unicode(1, 200) })],
    [1, () => { const chunk = r.pick(['{"a":"', 'x', '[', '{"localId":"l","reference":{"title":"']); return { body: null, bodyRepeat: { chunk, times: Math.ceil(r.pick([100000, 1100000, 5000000, 30000000]) / chunk.length) } }; }],
    [1, () => ({ body: null })],
  ])();
}
function pathFor(r) {
  let p = r.weighted([
    [6, () => r.pick(STATIC_PATHS)],
    [4, () => '/api/library/' + r.array(x => x.pick(WORDS), 1, 4).join('/')],
    [1, () => r.pick(['/api/library/..%2fadmin/scale', '/api/library/%2e%2e/%2e%2e/api/admin/scale', '/api//library//', '/api/library/%00', '/api/library/%ff%fe', '/API/LIBRARY',
      '/api/library/' + 'a'.repeat(r.pick([300, 5000])), '/api/library/' + encodeURIComponent(r.unicode(1, 20)), '/api/library/%E2%80%AE', '/api/library/x%2Fy', '/%2e%2e/%2e%2e/etc/passwd',
      '/api/library/{id}/revisions/' + r.pick(['NaN', '1e309', '-0', '9007199254740993', '0x1', '%201']), '/api/sheet/' + encodeURIComponent(r.unicode(1, 30)),
      '/api/library/bids/' + encodeURIComponent(r.unicode(1, 20)) + '/crm', '/go/confirm/' + HEX32.toUpperCase(), '/scim/v2/Users/' + encodeURIComponent(r.unicode(1, 10))])],
  ])();
  if (r.bool(0.08)) p += '/';
  if (r.bool(0.35)) {
    const q = r.array(x => encodeURIComponent(x.pick(['limit', 'offset', 'cursor', 'q', 'all', 'page', 'status', 'sort', 'k', 'since', 'tenant', 'as', 'idp', 'format', 'id', '__proto__', 'limit'])) + '=' +
      encodeURIComponent(String(x.weighted([[2, () => x.pick(['-1', '0', 'NaN', '1e309', '9999999999', '1.5', '', 'true', 'all', '1', '%', '[]', 'a'.repeat(5000)])], [1, () => x.unicode(0, 20)]])())), 1, 5);
    p += '?' + q.join('&');
  }
  return p;
}
const USERS = ['alice@mantu.com', 'bob@mantu.com', 'carol@mantu.com', 'Alice@Mantu.com', 'x@y', 'eve@evil.example', 'manager@mantu.com'];
function stepFor(r) {
  const method = r.weighted(METHODS), path = pathFor(r), b = bodyFor(r, method, path);
  const user = r.weighted([[10, () => r.pick(USERS)], [1, () => ''], [1, () => r.unicode(1, 30)], [1, () => 'a'.repeat(r.pick([300, 5000])) + '@mantu.com']])();
  const headers = {};
  if (r.bool(0.5)) headers['Content-Type'] = r.pick(['application/json', 'application/json', 'text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/json; charset=utf-16', '', 'application/octet-stream']);
  if (r.bool(0.15)) Object.assign(headers, r.pick([{ 'x-atlas-user': 'admin@mantu.com' }, { 'x-atlas-role': 'admin' }, { 'x-atlas-role': 'system' }, { 'x-atlas-tenant': T }, { 'x-atlas-tenant-enforced': '1' },
    { 'x-atlas-email': 'ceo@mantu.com' }, { 'cf-connecting-ip': '1.2.3.4' }, { 'x-forwarded-for': '127.0.0.1' }, { Authorization: 'Bearer x' }, { 'cf-access-jwt-assertion': 'a.b.c' },
    { 'x-loadgen-conn': 'nope' }, { Upgrade: 'websocket' }, { 'x-atlas-subj': 'x' }, { Cookie: '__Host-atlas=garbage' }, { 'Accept-Language': r.unicode(1, 40).replace(/[^\x20-\x7e]/g, 'a') }]));
  return { method, path, user, role: r.bool(0.25) ? 'admin' : 'user', csrf: r.weighted([[12, 'auto'], [1, 'none'], [1, 'other'], [1, 'x'.repeat(64)]]),
    origin: r.weighted([[12, 'auto'], [1, 'none'], [1, 'http://evil.example'], [1, 'null']]), headers, ...b, repeat: r.bool(0.08) ? r.int(2, 8) : 1 };
}
// A journey: optionally make a real story first, then hostile steps that may refer to it ({id}).
export function genCase(r) {
  const steps = [];
  if (r.bool(0.4)) steps.push({ method: 'POST', path: '/api/library', user: r.pick(USERS.slice(0, 3)), role: 'user', csrf: 'auto', origin: 'auto', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ localId: 'l' + r.int(0, 3), reference: REF() }), repeat: r.bool(0.2) ? r.int(2, 6) : 1 });
  const n = r.int(1, 4);
  for (let i = 0; i < n; i++) steps.push(stepFor(r));
  return { steps };
}
export const caseFor = seed => ({ seed, ...genCase(rng(seed)) });

// ---- runner ------------------------------------------------------------------------------------------------------------------
// The oracle. A crash is: any 500; a 5xx that is not a typed, expected refusal; a thrown fetch (reset, hang up); a reply slower than
// timeoutMs; a 2xx on a mutating call that had no identity, a bad Origin or a bad CSRF token; a 2xx from an admin-only path to a
// plain user. Expected 5xx: a 503 whose JSON names a code (kill switch, missing binding, limit store), a 502/503/504 from a route that
// would call an outside system (refused on the local target by construction). Any 5xx other than 500 whose JSON names a code (a 501
// PITR_UNAVAILABLE off the Cloudflare runtime, for one) is typed too. A lying Content-Length is not generated: the target then
// waits for bytes that never come, which tests node:http, not ATLAS.
const EXTERNAL = /^\/api\/(admin\/integrations|crm\/|admin\/ai\/|library\/bids\/[^/]+\/crm|transcribe|jev\/classify|studio\/audition|memory)/;
const INBOUND = /^\/(api\/(csp-report|triggers|directory\/push|teams\/messages)|scim\/v2|mcp|api\/v1|\.well-known|teams\/tab|auth)(\/|$)/;
export function judge(step, res, ms, timeoutMs) {
  const path = step.path.split('?')[0];
  if (res.error) return res.error === 'timeout' ? `hang: no reply in ${timeoutMs} ms` : `transport: ${res.error}`;
  if (ms > timeoutMs) return `hang: ${ms} ms`;
  const s = res.status;
  if (s === 500) return `500: ${String(res.text).slice(0, 160)}`;
  if (s >= 500) {
    let code = ''; try { code = JSON.parse(res.text).code || ''; } catch { /* not JSON */ }
    let refusal = false; try { const j = JSON.parse(res.text); refusal = !!j && typeof j.error === 'string' && !!j.error; } catch { /* not JSON */ }
    const external = EXTERNAL.test(path) && (s === 502 || s === 503 || s === 504);
    // A deliberate refusal is a 503 with a JSON error (a typed code, a missing binding, a feature with no model); HEAD carries no body.
    if (!(code || (s === 503 && (refusal || step.method === 'HEAD'))) && !external) return `${s} without a typed refusal: ${String(res.text).slice(0, 160)}`;
  }
  if (s >= 200 && s < 300) {
    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(step.method) || (path === '/api/voice' && step.headers?.Upgrade === 'websocket');
    if (!INBOUND.test(path)) {
      if (!step.user && path.startsWith('/api/')) return `2xx without identity on ${step.method} ${path}`;
      if (mutating && path.startsWith('/api/') && (step.origin !== 'auto' || step.csrf !== 'auto')) return `2xx on a mutating call with origin=${step.origin} csrf=${String(step.csrf).slice(0, 8)}`;
      if (step.role !== 'admin' && /^\/api\/(admin\/|library\/admin\/)/.test(path)) return `2xx on an admin path for a plain user: ${step.method} ${path}`;
    }
  }
  return null;
}

// A huge body is never held whole here either: it is written chunk by chunk (chunked transfer, no Content-Length), as a flooding client would.
export function bodyOf(step) {
  if (step.bodyRepeat) { const { chunk, times } = step.bodyRepeat, per = Math.max(1, Math.floor(65536 / chunk.length)); return { repeat: Buffer.from(chunk.repeat(per)), count: Math.ceil(times / per) }; }
  return step.body == null ? null : Buffer.from(step.body);
}

// runCase(base, kase, { timeoutMs, csrfCache }) -> { failures: [{ step, reason, status }], ids }. base = 'http://127.0.0.1:port'.
// Uses node:http directly: fetch would refuse TRACE, a GET body and some header values before they reach the target.
import http from 'node:http';
// One keep-alive pool: a fresh connection per request (agent: false) left thousands of client ports in TIME_WAIT and the fuzzer itself
// failed with EADDRNOTAVAIL after about 60,000 requests.
const AGENT = new http.Agent({ keepAlive: true, maxSockets: 256 });
function send(base, { method, path, headers, body }, timeoutMs) {
  return new Promise(resolve => {
    const u = new URL(base);
    let done = false; const finish = v => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
    const req = http.request({ host: u.hostname, port: u.port, method, path, headers, agent: AGENT }, res => {
      const chunks = []; let n = 0;
      res.on('data', c => { n += c.length; if (n < 2e6) chunks.push(c); });
      res.on('end', () => finish({ status: res.statusCode, text: Buffer.concat(chunks).toString(), headers: res.headers }));
      res.on('error', e => finish({ error: e.code || e.message }));
    });
    const timer = setTimeout(() => { req.destroy(); finish({ error: 'timeout' }); }, timeoutMs);
    req.on('error', e => finish({ error: e.code || e.message }));
    if (body && body.repeat) { // flood: write with backpressure, stop when the server answers or the socket goes
      let left = body.count, stopped = false; req.on('response', () => { stopped = true; }); req.on('error', () => { stopped = true; });
      const pump = () => { while (left > 0 && !stopped) { left--; if (!req.write(body.repeat)) { req.once('drain', pump); return; } } req.end(); };
      pump(); return;
    }
    if (body) req.write(body);
    req.end();
  });
}
function safeHeader(v) { return String(v).replace(/[^\t\x20-\x7e]/g, '?'); }
export async function bootstrapCsrf(base, user, role, cache) {
  const key = user + '|' + role;
  if (cache.has(key)) return cache.get(key);
  const r = await send(base, { method: 'GET', path: '/api/bootstrap', headers: { 'x-atlas-dev-user': safeHeader(user), 'x-atlas-dev-role': role } }, 10000);
  let csrf = ''; try { csrf = JSON.parse(r.text).csrf || ''; } catch { /* no identity */ }
  cache.set(key, csrf);
  return csrf;
}
// The tenant dev/local-server.mjs gives an email in tenant mode (--tenant T --tenants N): the same derivation, so the fuzzer can tell
// whether two identities share a tenant. null when the target is in local-synthetic mode (one sandbox).
import crypto from 'node:crypto';
export function tenantMapper(tenant, count) {
  if (!tenant) return null;
  const list = Array.from({ length: count }, (_, i) => i === 0 ? tenant : tenant.slice(0, 24) + (parseInt(tenant.slice(24), 16) + i).toString(16).padStart(12, '0').slice(-12));
  return email => list[crypto.createHash('sha256').update(email).digest().readUInt32BE(0) % count];
}
// tenantOf (from tenantMapper) adds the isolation oracle: a 2xx on /api/library/<story id>[/...] for an identity in another tenant than
// the story's creator is a crash (cross-tenant read or write).
export async function runCase(base, kase, { timeoutMs = 10000, csrfCache = new Map(), tenantOf = null } = {}) {
  const failures = []; let lastId = '', lastOwner = '';
  for (const step of kase.steps) {
    const headers = { ...(step.headers || {}) };
    for (const k of Object.keys(headers)) headers[k] = safeHeader(headers[k]);
    if (step.user) { headers['x-atlas-dev-user'] = safeHeader(step.user); headers['x-atlas-dev-role'] = step.role || 'user'; }
    const origin = new URL(base).origin;
    if (step.origin === 'auto') headers.Origin = origin; else if (step.origin !== 'none') headers.Origin = safeHeader(step.origin);
    if (step.csrf === 'auto' && step.user) headers['X-Atlas-CSRF'] = await bootstrapCsrf(base, step.user, step.role || 'user', csrfCache);
    else if (step.csrf === 'other') headers['X-Atlas-CSRF'] = await bootstrapCsrf(base, 'other-person@mantu.com', 'user', csrfCache);
    else if (step.csrf !== 'none' && step.csrf !== 'auto') headers['X-Atlas-CSRF'] = safeHeader(step.csrf);
    const path = step.path.replaceAll('{id}', lastId || HEX32);
    const body = bodyOf(step);
    if (body && !body.repeat && !Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) headers['Content-Length'] = String(body.length);
    // node:http does not chunk a DELETE, OPTIONS or TRACE body by default (it would go out unframed and read as a second request): say so.
    if (body && body.repeat) headers['Transfer-Encoding'] = 'chunked';
    const t0 = Date.now();
    const results = await Promise.all(Array.from({ length: Math.max(1, step.repeat || 1) }, () => send(base, { method: step.method, path, headers, body }, timeoutMs)));
    const ms = Date.now() - t0;
    for (const res of results) {
      let reason = judge(step, res, ms, timeoutMs);
      if (!reason && tenantOf && lastId && lastOwner && step.user && res.status >= 200 && res.status < 300 && /^\/api\/library\/\{id\}(\/|$|\?)/.test(step.path)
        && tenantOf(safeHeader(lastOwner)) !== tenantOf(safeHeader(step.user))) reason = `cross-tenant 2xx: ${step.method} ${step.path} by another tenant than the story's creator`;
      if (reason) failures.push({ at: kase.steps.indexOf(step), step: { ...step, bodyRepeat: step.bodyRepeat, body: step.body && step.body.length > 300 ? step.body.slice(0, 300) + '...' : step.body }, reason, status: res.status });
      try { const j = JSON.parse(res.text); const id = j?.id || j?.reference?.id || j?.story?.id; if (typeof id === 'string' && /^[a-z0-9-]{8,64}$/i.test(id) && step.method === 'POST' && step.path.split('?')[0] === '/api/library' && (res.status === 200 || res.status === 201)) { lastId = id; lastOwner = step.user; } } catch { /* not JSON */ }
    }
  }
  return { failures };
}
