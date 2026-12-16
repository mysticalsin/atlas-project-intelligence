// ATLAS edge application logic (Worker routes, Access verification, Workers AI adapters). Platform-free for Node tests.
// Identity comes ONLY from a verified Cloudflare Access JWT (fail closed). Speech and models run on
// Workers AI through the AI binding, so no provider key exists in this code or in the browser.
import { CHAT_TOOLS, SPEAKING_LIMIT_S } from './policy.generated.js';
import { Session, MAX_SECONDS } from './session.js';
import { wav, to16k } from './speech.js';
import { scoringConfigured } from './scoring-backend.js';
import { classify, projectState } from './classify.js';
import { bankId, memoryConfigured } from './memory.js';
import { sheetRoutes } from './sheet.js';
import { detectedLanguage, NATIVE_VOICES, normalize } from './languages.js';
import { email as validEmail, inList } from './util.js';
import { flags } from './features.js';
import { teamsRoutes } from './teams-routes.js';
import { CONFIRM_HTML } from './confirm-page.js';
import { nameClaims, pushConfig } from './profile.js';
import { elevatedRole, privilegeReadiness, productionDemoConflict, TENANT_ID, tenantEnforced, tenantOf, tokenRoles } from './authz.js';
import { acceptedSubjectDelete, libraryParts } from './library-routes.js';
import { cspMode, htmlCspHeaders, inlineScriptHashes, runtimeBlock, withoutMetaCsp, PAGE_SCRIPT_HASHES } from './csp.js';
import { RETENTION } from './policy.generated.js';
import { baseSecurityHeaders, DATA_CSP, secure } from './security-headers.js';
import { aiOff, assertAiOn, blockedSubject, externalOff, inboundOff, readOnly, securityFlags, AI_OFF_MESSAGE, BLOCKED_MESSAGE, EXTERNAL_OFF_MESSAGE, INBOUND_OFF_MESSAGE, INTERVIEW_PAUSED_MESSAGE, READ_ONLY_MESSAGE } from './kill-switches.js';
import { limitOf } from './ratelimit.js';
import { graphTestPlan } from './graph.js'; // ATL-125b
import { keyHeader } from './inbound-keys.js'; // ATL-23
import { crmReadPlan, crmTestPlan, crmTenantRefusal, integrationsReport } from './connectors/routes.js';
import { crmPublicStatus, crmOutcomePlan, crmNoteSendPlan, writeOff as crmWriteOff } from './connectors/routes.js'; // ATL-122/123
import { VOICE_ALLOWLIST, productionTalker, sandboxTalker } from './interaction.js';
import { announceFlags, ipHash, requestLog, secEvent, errorReason, errorFingerprint } from './security-log.js';
import { boundedBytes, boundedText } from './bounded.js';
import { cspReport } from './csp-report.js';
import { renderNoticeHtml } from './privacy.js';
import { timingSafe } from './timing-safe.js';
import { auditKey } from './audit-chain.js';
import { assertTalkerCanCarry, gateCap } from './talker-capacity.js';
import { scaleReport } from './scale-telemetry.js';
import { queuedFrame } from './voice-gate-core.js';
import { entraDirect, entraMode } from './identity-mode.js';
import { DEFAULT_DEPS, authRoutes, configRefusal, directMissing, loginRedirect, sessionIdentity, wantsHtmlPage } from './entra-session.js';
import { bearerRoutes, isBearerRoute } from './api-wiring.js';
import { deprovisionedSubject, scimRoutes, scimOn, scimNeeds, scimTenant, leaverRequest, leaverState, leaverAudit, exportRows, eraseWait, eraseOutcome } from './scim.js';
import { libraryStub, libraryRouting, registryStub, globalStub, tenantObjectStub, LibraryRoutingError } from './library-stub.js';
import { switchedEnv, loadSwitches, switchRoutes, SWITCHES_PATH } from './switches.js';
import { aiProviderRoutes, providerKey, vaultOperator, useLiveTicket } from './ai-keys.js'; // ATL-130
import { liveRoutes, isLiveRoute } from './ai-live.js'; // ATL-130
import { egress } from './egress.js'; // ATL-15

const enc = new TextEncoder();
// One voice for everyone: @cf/deepgram/aura-2-en "harmonia" (Deepgram: empathetic, clear, calm, confident).
// Transcription is part of the interview; consent covers it and reuse of reviewed notes for future projects.
const b64url = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const toB64url = s => { let bin = ''; for (const b of enc.encode(s)) bin += String.fromCharCode(b); return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
let certs = { at: 0, keys: [] };

export async function verifyAccess(request, env, fetcher = fetch) {
  if (entraDirect(env)) return null; // entra-direct: the identity is the signed session cookie only; the Access header is never read
  const token = request.headers.get('cf-access-jwt-assertion');
  if (!token || !env.ACCESS_AUD || !env.ACCESS_TEAM_DOMAIN) return null;
  const [h, p, s] = token.split('.');
  if (!h || !p || !s) return null;
  const header = JSON.parse(new TextDecoder().decode(b64url(h))), payload = JSON.parse(new TextDecoder().decode(b64url(p)));
  if (header.alg !== 'RS256') return null;
  if (Date.now() - certs.at > 600000 || !certs.keys.some(k => k.kid === header.kid)) {
    try {
      const r = await fetcher(`https://${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`);
      const keys = r.ok ? (await r.json()).keys : null;
      if (Array.isArray(keys) && keys.length) certs = { at: Date.now(), keys };
    } catch { /* keep the previous keys; a bad directory must not replace a good cache or authenticate anyone */ }
  }
  const jwk = certs.keys.find(k => k.kid === header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  if (!await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(s), enc.encode(h + '.' + p))) return null;
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud], now = Date.now() / 1000;
  if (!aud.includes(env.ACCESS_AUD) || payload.iss !== `https://${env.ACCESS_TEAM_DOMAIN}` || !(payload.exp > now) || (payload.nbf && payload.nbf > now + 60) || !payload.sub) return null;
  const roles = tokenRoles({ roles: Array.isArray(payload.custom?.roles) ? payload.custom.roles : [] });
  return entraIdentity(payload, env) ?? (entraMode(env) ? null : { sub: payload.sub, email: payload.email || 'Access service identity', roles });
}

// Microsoft Entra ID (Windows / Microsoft 365 sign-in) through Cloudflare Access. BUILT, NOT ENABLED:
// active only when IDENTITY_SOURCE='entra'. Access must be configured with the Entra connector and to pass
// the OIDC claims `tid` and `oid` (see entra/README.md). The person's key is `tid:oid`, the same scheme as
// the Python gateway's Entra mode, so private continuity maps 1:1. Only allow-listed tenants are admitted.
export function entraIdentity(payload, env) {
  if (!entraMode(env)) return null;
  const c = payload.custom || {}, tenants = String(env.ENTRA_TENANTS || '').toLowerCase().split(',').map(t => t.trim()).filter(Boolean);
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!uuid.test(c.tid || '') || !uuid.test(c.oid || '') || !tenants.includes(c.tid.toLowerCase())) return null;
  const roles = Array.isArray(c.roles) ? c.roles.filter(r => typeof r === 'string') : [];
  if (env.ENTRA_REQUIRED_ROLE && !roles.includes(env.ENTRA_REQUIRED_ROLE)) return null;
  return { sub: `${c.tid.toLowerCase()}:${c.oid.toLowerCase()}`, email: payload.email || c.preferred_username || 'Microsoft account', roles };
}

// Sign-in name claims (WOW_ZERO_CONFIG §5.5): name, given_name and family_name from the Access JWT `custom` object,
// each at most 100 characters (name composed from the other two when absent). Called only AFTER verifyAccess has
// accepted this same token, whose return value stays unchanged. Absent claims give {} (PIN sign-in today).
export function signinClaims(request) {
  try { return nameClaims(JSON.parse(new TextDecoder().decode(b64url((request.headers.get('cf-access-jwt-assertion') || '').split('.')[1] || ''))).custom); }
  catch { return {}; }
}

// The re-sign-in landing page (§3.7): opened in a popup, it tells the waiting tab and closes. No data, no token.
export const SIGNED_IN_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ATLAS</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#15151c;color:#e8e8f0;font:15px/1.5 Arial,sans-serif;padding:16px;box-sizing:border-box}</style></head>
<body><p>You're signed in. This window closes by itself.</p>
<script>try{new BroadcastChannel('atlas-auth').postMessage('ok')}catch(e){}setTimeout(function(){window.close()},400)</script></body></html>`;

function csrfOk(header, csrf) {
  const a = String(header || ''), b = String(csrf || '');
  if (!a || a.length !== b.length) return false;
  return timingSafe(a, b);
}

async function hmac(secret, value) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(value)));
}

function connectOrigin(env) {
  return String(env.ORIGIN || '').replace(/^https:\/\//, 'wss://').replace(/^http:\/\//, 'ws://');
}
function headers(env, extra = {}) {
  return { ...baseSecurityHeaders(), 'Content-Security-Policy': DATA_CSP, ...extra };
}
const json = (env, body, status = 200, extra = {}) => new Response(JSON.stringify(body), { status, headers: headers(env, { 'Content-Type': 'application/json', ...extra }) });
// ATL-109: the person-derived lease id (never an email or a subject) and the queued reply. Over a WebSocket the browser gets one typed
// frame and a 1013 close reason 'queued'; where no socket can be made, a JSON 429 with the same fields.
const gateId = async name => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('voice-gate:' + name))), b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
function queuedResponse(env, { position, etaMinutes }) {
  if (typeof WebSocketPair === 'function') {
    const f = queuedFrame({ position, etaMinutes }), [client, server] = Object.values(new WebSocketPair());
    server.accept(); server.send(JSON.stringify(f.message)); server.close(f.code, f.reason);
    return new Response(null, { status: 101, webSocket: client });
  }
  return json(env, { error: 'All interview lines are busy.', code: 'queued', queued: true, position, etaMinutes }, 429, { 'Retry-After': '30' });
}
const VOICE_PAGE = { scriptBlob: true, workerBlob: true, mediaBlob: true, fontSelf: true, trustedTypes: 'atlas-html', connectSelf: true };
const QUIET_PAGE = { connectSelf: false, scriptBlob: false, imgSrc: false, fontSelf: false, workerBlob: false, mediaBlob: false, trustedTypes: 'none', formAction: "'none'" };
async function htmlResponse(env, body, opts = {}) {
  const { hashes = null, reportOnlyStrip = false, connect = '', ...caps } = opts;
  const use = hashes || await inlineScriptHashes(body);
  const policy = htmlCspHeaders(env, { hashes: use, connect, ...caps });
  const upgrade = String(env.ORIGIN || '').startsWith('https:') ? '; upgrade-insecure-requests' : '';
  if (policy['Content-Security-Policy']) policy['Content-Security-Policy'] += upgrade;
  const html = reportOnlyStrip && cspMode(env) === 'report-only' ? withoutMetaCsp(body) : body;
  return new Response(html, { headers: headers(env, { 'Content-Type': 'text/html; charset=utf-8', ...policy }) });
}
async function consumeLimit(env, slog, name, checks) {
  const unavailable = () => json(env, { error: 'The request could not be limited, so it was not run.', code: 'LIMIT_UNAVAILABLE' }, 503);
  if (!env.INTERVIEW) return unavailable();
  try {
    const res = await env.INTERVIEW.get(env.INTERVIEW.idFromName(String(name))).fetch(new Request('https://atlas.internal/api/limit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ checks }) }));
    if (res.status === 429) {
      const j = await res.json().catch(() => ({}));
      const retry = Number(j.retryAfter || res.headers.get('retry-after') || 1);
      const bucket = checks[0]?.bucket || 'limit';
      slog.log('rate_limited', 'RATE:' + String(bucket).toUpperCase().replace(/-/g, '_'), 429, { bucket });
      return json(env, { error: 'Too many requests. Please wait a little and try again.', retryAfter: retry }, 429, { 'Retry-After': String(retry) });
    }
    if (!res.ok) return unavailable();
    return null;
  } catch { return unavailable(); }
}
async function subjectPseudonym(env, sub) {
  if (env.LOG_SALT) return (await hmac(env.LOG_SALT, sub)).slice(0, 32);
  if (String(env.DATA_MODE || '').toLowerCase() === 'production') return null;
  if (env.CSRF_SECRET) return (await hmac('subject-v1:' + env.CSRF_SECRET, sub)).slice(0, 32);
  return '';
}
const NOT_COVERED = [
  { store: 'interview-checkpoint', exported: false, erased: false, reason: 'The Interview Durable Object was not opened. Its checkpoint was not exported or erased.' },
  { store: 'interview-consent', exported: false, erased: false, reason: 'Consent state on the Interview object was not exported or erased.' },
  { store: 'interview-memory', exported: false, erased: false, reason: 'Private memory on the Interview object was not exported or erased.' },
];
// Spoken Ask audio: 0.1 s to 32 s of 16-bit mono PCM at 24 kHz (the UI records at most 30 s).
const AUDIO_MIN = 4800, AUDIO_MAX = 1536000;
const HOUR_MS = 36e5;

// Early check before LIBRARY.get for the cron and both bearer ingresses. The Library constructor is the
// refusal for every other open. This stays so those three paths do not construct the object.
function rejectUnkeyedAudit(env) {
  if (auditKey(env) != null) return null;
  return json(env, { error: 'LOG_SALT is not set.', code: 'LOG_SALT' }, 503);
}
// The cron and the two bearer ingresses share one configured tenant. A caller header or JSON
// field is never the tenant. When isolation is on, a missing or malformed ATLAS_SYSTEM_TENANT
// stops the request before the durable object. The local demo stays on the blank sandbox.
function systemScope(env) {
  const enforced = tenantEnforced(env);
  const tenant = String(env.ATLAS_SYSTEM_TENANT || '').trim().toLowerCase();
  if (!enforced) return { ok: true, tenant: '', flag: '0' };
  if (!TENANT_ID.test(tenant)) return { ok: false, status: 503, body: { error: 'ATLAS_SYSTEM_TENANT is missing or not a verified tenant id. This ingress will not run, and no tenant was taken from the request.' } };
  return { ok: true, tenant, flag: '1' };
}
function callerNamedTenant(request, raw) {
  const named = [];
  const header = String(request.headers.get('x-atlas-tenant') || '').trim().toLowerCase();
  if (header) named.push(header);
  try {
    const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.tenant === 'string' && parsed.tenant.trim()) named.push(parsed.tenant.trim().toLowerCase());
  } catch { /* not JSON: there is no tenant field to accept */ }
  return named;
}
function continuityScope(env, sub, tenant) {
  if (!tenantEnforced(env)) return { ok: true, objectName: String(sub), tenant: '' };
  const tid = String(tenant || '').trim().toLowerCase();
  if (!TENANT_ID.test(tid)) return { ok: false };
  return { ok: true, objectName: `${tid}:${sub}`, tenant: tid };
}
function systemForwardHeaders(user, scope, idem = null) {
  return { 'Content-Type': 'application/json', 'x-atlas-user': user, 'x-atlas-role': 'system', 'x-atlas-email': '', 'x-atlas-idp': 'e30', 'x-atlas-tenant': scope.tenant, 'x-atlas-tenant-enforced': scope.flag,
    ...(idem ? { 'Idempotency-Key': idem.key } : {}) };
}
// ATL-23: an Idempotency-Key refusal made inside the library object (reuse, in progress, a bad key) is logged here as a code and a status, then passed on unchanged.
async function relayInbound(res, env, slog) {
  if (res.status !== 400 && res.status !== 409) return new Response(res.body, { status: res.status, headers: headers(env, { 'Content-Type': 'application/json' }) });
  const text = await res.text();
  let code = ''; try { code = String(JSON.parse(text)?.code || ''); } catch { /* not JSON: nothing to log */ }
  if (/^IDEMPOTENCY_[A-Z_]+$/.test(code)) slog.log('inbound_reject', code, res.status);
  return new Response(text, { status: res.status, headers: headers(env, { 'Content-Type': 'application/json' }) });
}
// ATL-23: the two inbound docks need an Idempotency-Key. The refusal is logged as a code and a status only, never the key or the payload.
function idempotencyRefusal(request, env, slog) {
  const k = keyHeader(request);
  if (k.key !== undefined) return { key: k.key };
  slog.log('inbound_reject', k.code, 400);
  return { response: json(env, { error: k.message, code: k.code }, 400) };
}

const noopLog = { log() {}, identify() {}, async flush() {} };
// ATL-107: every LibraryStore call goes through libraryStub (src/library-stub.js). A routing refusal (unknown LIBRARY_ROUTING, no verified
// tenant in tenant mode) is answered here as a JSON 503 or 403 and logged as a config line; the library is never opened.
async function libraryFetch(env, tenant, request, slog = noopLog) {
  let stub;
  try { stub = libraryStub(env, tenant); }
  catch (e) {
    if (!(e instanceof LibraryRoutingError)) throw e;
    slog.log('internal_error', 'CONFIG:' + e.code, e.status);
    return json(env, { error: e.message, code: e.code }, e.status);
  }
  return stub.fetch(request);
}
// ATL-108 review (F4, F5, F6): while a tenant copy and the sealed global object both exist, a person's rows can sit in BOTH. `otherStore` names the object
// that the routing does NOT serve, when it may hold this person: tenant routing -> the sealed global object ('sealedStore'); global routing -> the tenant
// object, but only when the global object has a migration run for the tenant, i.e. the copy started ('tenantStore'). null: no other object to reach.
// { unknown: true }: the global object could not say whether a copy exists, so the answer says the other object was not reached (never silently skipped).
async function otherStore(env, tenant) {
  let routing; try { routing = libraryRouting(env); } catch { return null; }
  if (routing === 'tenant') return { key: 'sealedStore', stub: globalStub(env) };
  try {
    const r = await globalStub(env).fetch(new Request('https://atlas.internal/api/library/rights/targets', { method: 'POST', body: JSON.stringify({ tenant }),
      headers: systemForwardHeaders('atlas-rights', { tenant, flag: tenantEnforced(env) ? '1' : '0' }) }));
    if (!r.ok) return { key: 'tenantStore', unknown: true, reason: 'TENANT_STORE_UNKNOWN' };
    return (await r.json()).tenantCopy === true ? { key: 'tenantStore', stub: tenantObjectStub(env, tenant) } : null;
  } catch { return { key: 'tenantStore', unknown: true, reason: 'TENANT_STORE_UNKNOWN' }; }
}
// One call to the other object. Never throws; a failure becomes a reason code. { ok, status, body, reason }.
async function viaStore(stub, request) {
  try {
    const g = await stub.fetch(request);
    let body = {}; try { body = await g.json(); } catch { body = {}; }
    if (g.ok) return { ok: true, status: g.status, body };
    return { ok: false, status: g.status, body, reason: g.status === 429 ? 'OTHER_STORE_RATE_LIMITED' : 'OTHER_STORE_ERROR' };
  } catch { return { ok: false, status: 502, body: {}, reason: 'OTHER_STORE_UNREACHABLE' }; }
}
// flagsOf: the bootstrap feature flags (tests pass flags with D1 approved to exercise /api/transcribe before it flips).
export async function handle(request, env, page, opts = {}) {
  env = await switchedEnv(env, { waitUntil: opts.waitUntil }); // ATL-46: env OR the stored kill switches, read once per TTL per isolate (a stale value answers at once, the refresh runs in waitUntil); every check below sees the effective values
  const slog = opts.log ? requestLog(request, env, opts.log) : noopLog;
  if (opts.log) await announceFlags(env, securityFlags(env), opts.log);
  try { return secure(await route(request, env, page, { waitUntil: opts.waitUntil || (p => p), flagsOf: opts.flagsOf || flags, slog, entra: opts.entra || DEFAULT_DEPS, livePair: opts.livePair })); }
  catch (e) {
    let salt = false; try { salt = e?.status === 503 && e?.code === 'LOG_SALT'; } catch { /* a hostile thrown object */ }
    if (salt) return secure(json(env, { error: e.message, code: 'LOG_SALT' }, 503));
    slog.log('internal_error', errorReason(e), 500, { fp: errorFingerprint(e) }); // class and fingerprint only, never the message
    return secure(new Response('Something went wrong.', { status: 500, headers: { 'content-type': 'text/plain; charset=utf-8' } }));
  }
  finally { await slog.flush(); }
}
async function route(request, env, page, { waitUntil, flagsOf, slog, entra, livePair }) {
  {
    const url = new URL(request.url);
    if (!env.ORIGIN || url.origin !== env.ORIGIN) return new Response('Host is not the configured ATLAS origin.', { status: 403, headers: headers(env) });
    if (!env.CSRF_SECRET) return new Response('Deployment is not configured (CSRF_SECRET).', { status: 500, headers: headers(env) });
    if (url.pathname === '/api/csp-report' && request.method === 'POST') {
      const hashed = await ipHash(env, request.headers.get('cf-connecting-ip') || '');
      if (hashed == null) return json(env, { error: 'Deployment is not configured (LOG_SALT).', code: 'LOG_SALT' }, 503);
      const name = 'csp:' + (hashed || 'anon');
      return cspReport(request, slog, (bucket, max, windowMs) => consumeLimit(env, slog, name, [{ bucket, max, windowMs }]));
    }
    // ATL-125: direct Entra sign-in routes, only under IDENTITY_SOURCE=entra-direct (in every other mode /auth/* is not a route). They run before
    // the identity check and the read-only gate: signing in or out writes nothing. An incomplete configuration signs nobody in.
    if (entraDirect(env) && (url.pathname === '/auth' || url.pathname.startsWith('/auth/'))) {
      const missing = directMissing(env);
      if (missing.length) { slog.log('internal_error', 'CONFIG:ENTRA_DIRECT', 503); return configRefusal(missing); }
      return authRoutes(request, { env, deps: entra, identityOf: p => entraIdentity(p, env), slog });
    }
    const mutating = (request.method !== 'GET' && request.method !== 'HEAD') || request.headers.get('Upgrade') === 'websocket';
    // ATL-46: the one write read-only mode does not refuse is the switch route itself, so an operator can always turn read-only off again. It still needs a verified admin
    // of the operator tenant and the CSRF check below; every other write stays refused.
    const switchWrite = request.method === 'PUT' && url.pathname.replace(/\/$/, '') === SWITCHES_PATH;
    if (readOnly(env) && mutating && !switchWrite) { slog.log('kill_switch', 'READ_ONLY', 503); return json(env, { error: READ_ONLY_MESSAGE, code: 'READ_ONLY' }, 503, { 'Retry-After': '300' }); }
    const inboundPath = (url.pathname === '/api/triggers' && request.method === 'POST') || (url.pathname === '/api/directory/push' && request.method === 'POST') || (url.pathname === '/api/teams/messages' && request.method === 'POST') || (url.pathname === '/teams/tab' && request.method === 'GET');
    if (inboundOff(env) && inboundPath) { slog.log('inbound_off', 'INBOUND_OFF', 503); return json(env, { error: INBOUND_OFF_MESSAGE, code: 'INBOUND_OFF' }, 503); }
    // Before triggers, directory push, voice, memory, or the library. A production flag must not
    // disable tenant checks or turn on the local persona switch.
    const demoConflict = productionDemoConflict(env);
    // SCIM serves tenant data too and is dispatched below, so it is refused the same way.
    if (demoConflict && (url.pathname.startsWith('/api/') || url.pathname === '/scim/v2' || url.pathname.startsWith('/scim/v2/'))) return json(env, demoConflict, 503);
    // ---- ATL-125b SCIM 2.0 provisioning (begin). Before the identity check: Entra calls it with its own bearer token (Access bypass on /scim/v2/* only).
    // A 404 unless SCIM_ENABLED=1 in an Entra identity mode. The read-only switch above already refuses its writes (Entra retries).
    if (url.pathname === '/scim/v2' || url.pathname.startsWith('/scim/v2/')) return scimRoutes(request, { env, slog, now: entra.now });
    // ---- ATL-125b (end)
    // Project-management system trigger: its own bearer secret (Access bypass on this path only; see docs/INTEGRATIONS.md).
    if (url.pathname === '/api/triggers' && request.method === 'POST') {
      const secret = env.TRIGGER_SECRET || '', given = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      if (!secret || !env.LIBRARY || given.length !== secret.length || !timingSafe(given, secret)) { slog.log('bearer_fail', 'BEARER_INVALID', 401); return json(env, { error: 'Unauthorized.' }, 401); }
      if (Number(request.headers.get('Content-Length') || 0) > 16384) { slog.log('body_too_large', 'BODY_TOO_LARGE', 413); return json(env, { error: 'Request too large.' }, 413); }
      const raw = await boundedText(request, 16384); // the declared length can be absent (chunked) or wrong: read at most the cap
      if (raw === null) { slog.log('body_too_large', 'BODY_TOO_LARGE', 413); return json(env, { error: 'Request too large.' }, 413); }
      const scope = systemScope(env);
      if (!scope.ok) return json(env, scope.body, scope.status);
      if (callerNamedTenant(request, raw).some(t => t !== scope.tenant)) return json(env, { error: 'A system ingress uses only the configured tenant. The tenant on this request was not accepted.' }, 403);
      const unkeyed = rejectUnkeyedAudit(env);
      if (unkeyed) return unkeyed;
      const idem = idempotencyRefusal(request, env, slog);
      if (idem.response) return idem.response;
      const fwd = new Request(new URL('/api/library/trigger', request.url), { method: 'POST', body: raw, headers: systemForwardHeaders('pm-system', scope, { key: idem.key }) });
      return relayInbound(await libraryFetch(env, scope.tenant, fwd, slog), env, slog);
    }
    // DNA push (WOW_ZERO_CONFIG §5.4): the same pattern as /api/triggers, with its own bearer secret (Access bypass on
    // this path only). Production deployments only; forwarded as role `system` to the directory import (source dna).
    if (url.pathname === '/api/directory/push' && request.method === 'POST') {
      const secret = env.DIRECTORY_PUSH_SECRET || '', given = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      if (!secret || !env.LIBRARY || given.length !== secret.length || !timingSafe(given, secret)) { slog.log('bearer_fail', 'BEARER_INVALID', 401); return json(env, { error: 'Unauthorized.' }, 401); }
      const push = pushConfig(env);
      if (push.status !== 'on') return json(env, { error: 'DNA push is not connected.', ...push }, 503);
      const bytes = Number(request.headers.get('Content-Length') || 0) > 262144 ? null : await boundedBytes(request, 262144);
      if (!bytes) return json(env, { error: 'Request too large.' }, 413);
      const scope = systemScope(env);
      if (!scope.ok) return json(env, scope.body, scope.status);
      if (callerNamedTenant(request, bytes).some(t => t !== scope.tenant)) return json(env, { error: 'A system ingress uses only the configured tenant. The tenant on this request was not accepted.' }, 403);
      const unkeyed = rejectUnkeyedAudit(env);
      if (unkeyed) return unkeyed;
      const idem = idempotencyRefusal(request, env, slog);
      if (idem.response) return idem.response;
      const fwd = new Request(new URL('/api/library/directory/import', request.url), { method: 'POST', body: bytes, headers: systemForwardHeaders('dna-push', scope, { key: idem.key }) });
      return relayInbound(await libraryFetch(env, scope.tenant, fwd, slog), env, slog);
    }
    // Teams bot endpoint and launcher tab (pre-Access, like /api/triggers): exactly these two; every other
    // /api/teams/* path falls through to the signed-in handling. BLOCKED_EXTERNAL until Teams is connected.
    if ((url.pathname === '/api/teams/messages' && request.method === 'POST') || (url.pathname === '/teams/tab' && request.method === 'GET')) return teamsRoutes(request, env, { waitUntil, slog });
    // ATL-124: the read API, the MCP server and the OAuth metadata do their own Entra bearer authentication, in every identity mode, and never read a cookie.
    if (isBearerRoute(url.pathname)) {
      const res = await bearerRoutes(request, { env, deps: entra, subjectKey: sub => subjectPseudonym(env, sub), slog });
      if (res) return res;
    }
    // Identity comes from the verified Access token only (entra-direct: the signed session cookie only). ?as= and &idp= are not read here.
    let who = null;
    if (entraDirect(env)) {
      const missing = directMissing(env);
      if (missing.length) { slog.log('internal_error', 'CONFIG:ENTRA_DIRECT', 503); return configRefusal(missing); }
      try { who = await sessionIdentity(request, { env, deps: entra, identityOf: p => entraIdentity(p, env) }); } catch { who = null; }
    } else {
      try { who = await verifyAccess(request, env); } catch { who = null; }
    }
    if (!who) {
      slog.log('authn_fail', entraDirect(env) ? 'SESSION_MISSING' : 'ACCESS_JWT_MISSING', 401);
      if (entraDirect(env) && wantsHtmlPage(request)) return loginRedirect(request);
      return new Response('Sign in to use ATLAS.', { status: 401, headers: headers(env) });
    }
    // Access email only: an Entra deployment must grant admin through an app role, never a username fallback.
    const elevated = elevatedRole(env, who);
    const admin = elevated === 'admin';
    // Elevated roles come from the verified token (or ATLAS_ADMIN_SUBJECTS). ADMIN_EMAILS and REVIEWER_EMAILS do not grant them.
    // External confirmers remain an explicit server email allow-list, and only when no elevated role matched.
    const role = elevated || (entraMode(env) ? 'user' : (inList(who.email, env.EXTERNAL_EMAILS) ? 'external' : 'user'));
    const tenant = tenantOf(who);
    const tenantFlag = tenantEnforced(env) ? '1' : '0';
    const csrf = await hmac(env.CSRF_SECRET, who.sub), subjectKey = await subjectPseudonym(env, who.sub);
    if (subjectKey === null) return json(env, { error: 'This deployment cannot record a subject pseudonym until LOG_SALT is set.', code: 'LOG_SALT' }, 503);
    slog.identify(subjectKey, role);
    if (blockedSubject(env, subjectKey)) { slog.log('subject_blocked', 'BLOCKED', 403); return json(env, { error: BLOCKED_MESSAGE, code: 'BLOCKED' }, 403); }
    // ---- ATL-125b SCIM lockout (begin): a person Entra deprovisioned (active=false or deleted) gets the same BLOCKED answer as the kill switch.
    // Cached 60 s per isolate; when the store cannot answer nobody is blocked on that account and an alert line is written (src/scim.js).
    if (await deprovisionedSubject(env, who.sub, { deps: entra, slog })) { slog.log('subject_blocked', 'SCIM_DEPROVISIONED', 403); return json(env, { error: BLOCKED_MESSAGE, code: 'BLOCKED' }, 403); }
    // ---- ATL-125b (end)
    if (externalOff(env) && (role === 'external' || url.pathname === '/confirm' || url.pathname.startsWith('/api/library/confirmations'))) {
      slog.log('kill_switch', 'EXTERNAL_OFF', 403); return json(env, { error: EXTERNAL_OFF_MESSAGE, code: 'EXTERNAL_OFF' }, 403);
    }
    const sameOrigin = request.headers.get('Origin') === env.ORIGIN;
    const csrfHeader = request.headers.get('X-Atlas-CSRF');
    const sessionGuard = () => {
      if (!sameOrigin) { slog.log('origin_fail', 'ORIGIN_MISMATCH', 403); return json(env, { error: 'Invalid request origin or session token.' }, 403); }
      if (!csrfHeader) { slog.log('csrf_fail', 'CSRF_MISSING', 403); return json(env, { error: 'Invalid request origin or session token.' }, 403); }
      if (!csrfOk(csrfHeader, csrf)) { slog.log('csrf_fail', 'CSRF_MISMATCH', 403); return json(env, { error: 'Invalid request origin or session token.' }, 403); }
      return null;
    };
    async function spend(bucket, max) {
      // The counter lives on who.sub, not the tenant-scoped interview object. It stores counts only, never story content.
      // A missing binding or a Durable Object error refuses the request. It does not run it.
      return consumeLimit(env, slog, who.sub, [{ bucket, max, windowMs: HOUR_MS }]);
    }
    // Forwarded identity: the library identity (Entra: stable tid:oid; Access: the verified email) and the verified
    // email when it is a valid address (else empty). Always overwritten on every forward.
    const libraryUser = String(entraMode(env) ? who.sub : who.email || who.sub).toLowerCase(), mail = validEmail(who.email);
    const identity = { name: who.email, mode: entraMode(env) ? 'entra' : 'access', subjectKey };
    if (role === 'external') {
      // External confirmers (F3) reach only /confirm, a reduced bootstrap and /api/library/confirmations/*.
      if (url.pathname === '/' && request.method === 'GET') return new Response(null, { status: 303, headers: headers(env, { Location: '/confirm' }) });
      if (url.pathname === '/api/bootstrap' && request.method === 'GET') return json(env, { csrf, identity, email: mail, libraryRole: 'external', features: { claims: flagsOf(env).claims } });
      if (request.method === 'GET') { // a confirmation link (WOW_ZERO_CONFIG §3.9) also reaches an external confirmer
        const m = /^\/go\/confirm\/([a-f0-9]{32})$/.exec(url.pathname);
        if (m) return new Response(null, { status: 302, headers: headers(env, { Location: '/confirm#' + m[1] }) });
      }
      if (!(url.pathname === '/confirm' && request.method === 'GET') && !url.pathname.startsWith('/api/library/confirmations/')) { slog.log('external_denied', 'EXTERNAL_ROLE_PATH', 403); return json(env, { error: 'Not available to external confirmers.' }, 403); }
    }
    // Links that survive an interactive sign-in (§3.9): /go/start, /go/{gap,invitation,bid,library,confirm}/<32 hex>.
    // Anything else under /go/ goes home. The ids are random, non-secret and grant nothing without sign-in (a recorded
    // deviation from WOW rule 7); no token ever goes in a path, and nothing here logs the path.
    if (request.method === 'GET' && url.pathname === '/go/signed-in') return htmlResponse(env, SIGNED_IN_HTML, { hashes: await inlineScriptHashes(SIGNED_IN_HTML), ...QUIET_PAGE, enforceStrict: true });
    if (request.method === 'GET' && url.pathname.startsWith('/go/')) {
      const m = /^\/go\/(?:(start)|(gap|invitation|bid|library|confirm)\/([a-f0-9]{32}))$/.exec(url.pathname);
      const to = !m ? '/' : m[1] ? '/#start' : m[2] === 'confirm' ? '/confirm#' + m[3] : '/#' + m[2] + '/' + m[3];
      return new Response(null, { status: 302, headers: headers(env, { Location: to }) });
    }
    if (url.pathname === '/confirm' && request.method === 'GET') return htmlResponse(env, CONFIRM_HTML, { hashes: await inlineScriptHashes(CONFIRM_HTML), ...QUIET_PAGE, connectSelf: true, enforceStrict: true });
    if (url.pathname === '/privacy' && request.method === 'GET') {
      const notice = renderNoticeHtml(RETENTION);
      return htmlResponse(env, notice, { hashes: await inlineScriptHashes(notice), ...QUIET_PAGE, reportOnlyStrip: true, enforceStrict: true });
    }
    if (url.pathname === '/' && request.method === 'GET') {
      const block = runtimeBlock({ subjectKey, authMode: identity.mode, name: who.email });
      let body = page.replace(/<script id="atlas-runtime" type="application\/json">[\s\S]*?<\/script>/, block)
        .replace("connect-src 'self';", "connect-src 'self' " + connectOrigin(env) + ';');
      const end = body.lastIndexOf('</body>'); // the page embeds an earlier '</body>' inside a script string
      // The test banner stays until Tony sets DATA_MODE=production on an approved deployment (WOW_ZERO_CONFIG §0.7, §11).
      if (env.DATA_MODE !== 'production' && end >= 0) body = body.slice(0, end) + '<div style="position:fixed;left:12px;bottom:10px;z-index:99;font:11px/1.4 Arial;letter-spacing:.06em;color:#A9A9BC;background:#15151cdd;border:1px solid #2a2a36;border-radius:14px;padding:4px 10px">TEST DEPLOYMENT · SYNTHETIC DATA ONLY</div>' + body.slice(end);
      return htmlResponse(env, body, { hashes: PAGE_SCRIPT_HASHES, connect: connectOrigin(env), reportOnlyStrip: true, ...VOICE_PAGE });
    }
    if (url.pathname === '/api/bootstrap' && request.method === 'GET') {
      // One voice for everyone, advertised only as 'atlas': the real voice and provider stay server-side.
      return json(env, { provider: 'workers', providerLabel: 'ATLAS voice', protocol: 'atlas-personaplex-pcm-v1', csrf,
        identity, model: 'ATLAS conversational voice', admin, ...(admin && env.LIBRARY ? { studioSandbox: true } : {}), // ATL-68: the page may open a Studio sandbox interview (the route re-checks the role); it needs the library for the draft
        voices: ['atlas'], defaultVoice: 'atlas', captureRequired: true, codecAvailable: true, busy: false, capacity: 1, maxSeconds: MAX_SECONDS, speakingSeconds: SPEAKING_LIMIT_S,
        memory: memoryConfigured(env), wiki: false, jev: scoringConfigured(env), jevClassify: scoringConfigured(env), library: !!env.LIBRARY, libraryRole: role, sheet: true, transcription: true, structuredNotes: true, liveLedger: true, playbackAck: true,
        ...(readOnly(env) ? { readOnly: true } : {}), ...(aiOff(env) ? { aiOff: true } : {}),
        ...(admin && vaultOperator(env, tenant) ? { securityFlags: securityFlags(env), switchAdmin: true } : {}), // ATL-46: the effective non-default settings by name, and the Kill switches tab, for admins of the operator tenant only (the route checks the same rule)
        readiness: env.DATA_MODE === 'production' ? 'production' : 'edge-deployment-test-data-only', privilege: privilegeReadiness(env), email: mail, features: flagsOf(env) });
    }
    if (url.pathname === '/api/consent' && request.method === 'POST') {
      const refused = sessionGuard(); if (refused) return refused;
      const scope = continuityScope(env, who.sub, tenant);
      if (!scope.ok) return json(env, { error: 'A verified tenant is required.' }, 403);
      if (!env.INTERVIEW) return json(env, { error: 'The interview store is not configured on this deployment.' }, 404);
      const consentBody = await boundedText(request, 16384); // a few purpose flags; a chunked flood is never read whole
      if (consentBody === null) { slog.log('body_too_large', 'BODY_TOO_LARGE', 413); return json(env, { error: 'Request too large.' }, 413); }
      const fwd = new Request('https://atlas.internal/api/consent', { method: 'POST', body: consentBody, headers: { 'content-type': 'application/json', 'x-atlas-user': libraryUser, 'x-atlas-role': role, 'x-atlas-email': mail, 'x-atlas-tenant': scope.tenant, 'x-atlas-tenant-enforced': tenantFlag, 'x-atlas-subj': subjectKey } });
      const res = await env.INTERVIEW.get(env.INTERVIEW.idFromName(scope.objectName)).fetch(fwd);
      return new Response(res.body, { status: res.status, headers: headers(env, { 'Content-Type': 'application/json' }) });
    }
    // One pipeline for a subject's export or erasure (ATL-125b follow-up 5): `ident` is the verified caller on /api/me/*, or, on the admin route, a leaver the
    // SCIM tenant store says is deprovisioned. Same forwards, same stores, same answer either way. Returns { status, body }.
    const rightsRun = async ({ action, routing, cursor, eraseBody, ident }) => {
      // ATL-108: in tenant routing the export pages through the tenant object first, then the sealed global object. The cursor is 't:<store cursor>' or
      // 'g:<store cursor>' (opaque, at most 4000 characters); the store validates its own part, and the identity headers are always the verified ones.
      const sealedSplit = action === 'export' && routing === 'tenant';
      let source = 'tenant', inner = cursor;
      if (sealedSplit && cursor) {
        const m = /^([tg]):([A-Za-z0-9_-]{1,3990})$/.exec(cursor); // never empty after the prefix: 't:' or 'g:' would be a first page on the later-page allowance
        if (!m) return { body: { error: 'That export cursor is not valid.' }, status: 400 };
        source = m[1] === 'g' ? 'sealedStore' : 'tenant'; inner = m[2];
      }
      const forwardOnce = (c = inner) => new Request('https://atlas.internal/api/privacy/' + action + (c ? '?cursor=' + encodeURIComponent(c.slice(0, 4000)) : ''), { method: action === 'erase' ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-atlas-user': ident.user, 'x-atlas-role': ident.role, 'x-atlas-email': ident.mail, 'x-atlas-tenant': tenant, 'x-atlas-tenant-enforced': tenantFlag, 'x-atlas-subj': ident.subj }, body: action === 'erase' ? eraseBody : undefined });
      const fwd = forwardOnce();
      // ATL-108: one read of the sealed global object for this same person. Never throws; a failure becomes an explicit flag with a reason code.
      const readSealed = async c => {
        try {
          const g = await globalStub(env).fetch(forwardOnce(c));
          let body = {}; try { body = await g.json(); } catch { body = {}; }
          if (g.ok) return { ok: true, body };
          return { ok: false, status: g.status, reason: g.status === 429 ? 'SEALED_STORE_RATE_LIMITED' : 'SEALED_STORE_ERROR', body };
        } catch { return { ok: false, status: 502, reason: 'SEALED_STORE_UNREACHABLE', body: {} }; }
      };
      const sealedPart = r => {
        if (!r.ok) return { sealedStoreIncluded: false, sealedStoreReason: r.reason };
        const { nextCursor, ...rest } = r.body;
        return { sealedStoreIncluded: true, sealedStore: { ...rest, source: 'sealedStore' }, ...(nextCursor ? { nextCursor: 'g:' + nextCursor } : {}) };
      };
      if (sealedSplit && source === 'sealedStore') {
        const r = await readSealed(inner);
        if (!r.ok && r.status === 400) return { body: r.body, status: 400 }; // a cursor the store refuses is refused to the caller
        const head = r.ok ? { schema: r.body.schema, exportedAt: r.body.exportedAt, subject: r.body.subject } : { schema: 'atlas.subject-export.v1' };
        return { body: { ...head, continued: true, source: 'sealedStore', ...sealedPart(r), complete: false, notCovered: NOT_COVERED }, status: 200 };
      }
      const res = await libraryFetch(env, tenant, fwd, slog);
      let payload = {};
      try { payload = await res.json(); } catch { payload = {}; }
      if (!res.ok) return { body: payload, status: res.status };
      if (sealedSplit) {
        const { nextCursor, ...tenantPart } = payload;
        // Tenant pages first; when the tenant object is done the sealed object's first page rides in the same answer, in its own section.
        const tail = nextCursor ? { nextCursor: 't:' + nextCursor } : sealedPart(await readSealed(''));
        return { body: { ...tenantPart, source: 'tenant', ...tail, complete: false, notCovered: NOT_COVERED }, status: 200 };
      }
      if (action === 'erase') {
        // ATL-108: the person's rows can sit in a second object (tenant routing: the sealed global object, a migrated copy it keeps or a fresh start's pilot
        // data; global routing: the tenant object once the copy started). The same erasure, with the same verified identity, is sent to it. The answer is
        // reported separately and faithfully (F5): `<key>Erased` is true only when that object erased everything with nothing held for the DPO and no audit
        // part pending or refused; the object's own pendingReview, auditPending and auditRefused are passed through. A failure is reported, never hidden.
        const other = await otherStore(env, tenant);
        let extra = {};
        if (other?.unknown) extra = { [other.key + 'Erased']: false, [other.key + 'Reason']: other.reason };
        else if (other) {
          const r = await viaStore(other.stub, forwardOnce());
          if (!r.ok) extra = { [other.key + 'Erased']: false, [other.key + 'Reason']: r.reason };
          else {
            const b = r.body, pendingReview = Array.isArray(b.pendingReview) ? b.pendingReview : [], auditPending = b.auditPending === true, auditRefused = b.auditRefused || null;
            extra = { [other.key + 'Erased']: b.erased === true && !pendingReview.length && !auditPending && !auditRefused,
              [other.key]: { erased: b.erased === true, at: b.at, counts: b.counts || {}, pendingReview, auditPending, auditRefused, ...(b.note ? { note: b.note } : {}) } };
          }
        }
        return { body: { ...payload, complete: false, erased: false, libraryErased: payload.erased === true, ...extra, notCovered: NOT_COVERED }, status: 200 };
      }
      return { body: { ...payload, complete: false, notCovered: NOT_COVERED }, status: 200 };
    };
    if ((url.pathname === '/api/me/erase' && request.method === 'POST') || (url.pathname === '/api/me/export' && request.method === 'GET')) {
      if (!TENANT_ID.test(tenant)) return json(env, { error: 'A verified tenant is required.' }, 403);
      const refused = sessionGuard(); if (refused) return refused;
      if (!env.LIBRARY) return json(env, { error: 'The reference library is not configured on this deployment.' }, 404);
      const action = url.pathname.endsWith('/erase') ? 'erase' : 'export';
      // F10: a bad LIBRARY_ROUTING is the same JSON refusal libraryFetch gives, decided before any rate allowance is spent or any object is opened.
      let routing;
      try { routing = libraryRouting(env); }
      catch (e) {
        if (!(e instanceof LibraryRoutingError)) throw e;
        slog.log('internal_error', 'CONFIG:' + e.code, e.status);
        return json(env, { error: e.message, code: e.code }, e.status);
      }
      let eraseBody;
      if (action === 'erase') {
        eraseBody = await boundedText(request, 16384); // { confirmed: true }; a chunked flood is never read whole
        if (eraseBody === null) { slog.log('body_too_large', 'BODY_TOO_LARGE', 413); return json(env, { error: 'Request too large.' }, 413); }
        let confirmed = false;
        try { confirmed = JSON.parse(eraseBody).confirmed === true; } catch { confirmed = false; }
        if (!confirmed) return json(env, { error: 'Erasure needs the confirmation the Worker checks.' }, 400);
      }
      const cursor = action === 'export' ? url.searchParams.get('cursor') || '' : ''; // ATL-106: a paged export; the later pages have their own allowance
      const limited = await spend(action === 'erase' ? 'me-erase' : cursor ? 'me-export-page' : 'me-export', action === 'erase' ? 3 : cursor ? 200 : 5);
      if (limited) return limited;
      const out = await rightsRun({ action, routing, cursor, eraseBody, ident: { user: libraryUser, role, mail, subj: subjectKey } });
      return json(env, out.body, out.status);
    }
    if (url.pathname === '/api/voice') {
      if (aiOff(env)) return json(env, { error: INTERVIEW_PAUSED_MESSAGE, code: 'AI_OFF' }, 503);
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket upgrade.', { status: 426, headers: headers(env) });
      if (request.headers.get('Origin') !== env.ORIGIN) return new Response('Invalid voice origin', { status: 403 });
      const forward = new Request(request, { headers: new Headers(request.headers) });
      forward.headers.set('x-atlas-admin', admin ? '1' : '0'); // always overwritten: a browser can never claim admin
      // ATL-68: a Studio sandbox interview. Only a verified admin may name a draft, and the two headers the Interview object trusts are set here
      // alone: copies a browser sent are always removed first. The id is not a secret (admin-only, tenant-scoped in the library) and is shape-checked.
      forward.headers.delete('x-atlas-studio-draft'); forward.headers.delete('x-atlas-studio-consultant');
      if (url.searchParams.has('studio')) {
        if (!admin) { slog.log('access_denied', 'STUDIO_SANDBOX:ROLE', 403); return json(env, { error: 'The Studio sandbox is for administrators only.', code: 'STUDIO_ADMIN_ONLY' }, 403); }
        const draft = url.searchParams.get('studio'), as = url.searchParams.get('as') || 'admin';
        if (!/^[0-9a-f]{32}$/.test(draft) || !['consultant', 'admin'].includes(as)) return json(env, { error: 'The sandbox request is not valid.', code: 'STUDIO_BAD_REQUEST' }, 400);
        forward.headers.set('x-atlas-studio-draft', draft); forward.headers.set('x-atlas-studio-consultant', as === 'consultant' ? '1' : '0');
      }
      forward.headers.set('x-atlas-user', libraryUser); forward.headers.set('x-atlas-role', role); forward.headers.set('x-atlas-email', mail); forward.headers.set('x-atlas-tenant', tenant); forward.headers.set('x-atlas-tenant-enforced', tenantFlag);
      const scope = continuityScope(env, who.sub, tenant);
      if (!scope.ok) return json(env, { error: 'A verified tenant is required before this interview can open. The subject-only object was not read.' }, 403);
      // ATL-110: with the voice gate bound, a default talker whose account limit cannot carry the gate cap is refused before any object is touched.
      if (env.VOICE_GATE) { try { assertTalkerCanCarry(env.TALKER_MODEL, env); } catch (e) { return json(env, { error: 'Interviews cannot start: the configured talker model cannot carry the configured number of interviews. Nothing you wrote has been lost.', code: 'TALKER_CAPACITY', model: e.model }, 503); } }
      forward.headers.set('x-atlas-bank', await bankId(env, who.sub, scope.tenant)); // server-derived; the browser never picks a bank
      forward.headers.set('x-atlas-csrf', csrf); // set by the Worker only; the DO is not reachable otherwise
      // ATL-109: the gate is asked BEFORE the socket is upgraded. Above the cap the person waits (honest position and estimate); no
      // interview is started that the account limits cannot serve. Sandbox sessions count too: they use the same account limits.
      if (env.VOICE_GATE) {
        const gate = body => env.VOICE_GATE.get(env.VOICE_GATE.idFromName('gate')).fetch(new Request('https://atlas.internal/' + body.op, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }));
        const leaseId = await gateId(scope.objectName);
        let lease; try { const r = await gate({ op: 'acquire', id: leaseId, tenant: tenant || '', sandbox: !!admin, cap: gateCap(env) }); if (!r.ok) throw new Error('gate'); lease = await r.json(); }
        catch { return json(env, { error: 'Interview lines cannot be checked right now, so no interview was started. Nothing you wrote has been lost. Please try again in a minute.', code: 'GATE_UNAVAILABLE' }, 503); }
        if (!lease.admitted) return queuedResponse(env, lease);
        forward.headers.set('x-atlas-lease', lease.token); forward.headers.set('x-atlas-lease-id', leaseId);
        const giveBack = () => gate({ op: 'release', id: leaseId, token: lease.token }).catch(() => {});
        try { const res = await env.INTERVIEW.get(env.INTERVIEW.idFromName(scope.objectName)).fetch(forward); if (res.status !== 101) await giveBack(); return res; }
        catch (e) { await giveBack(); throw e; }
      }
      return env.INTERVIEW.get(env.INTERVIEW.idFromName(scope.objectName)).fetch(forward);
    }
    if (url.pathname.startsWith('/api/sheet/') && request.method === 'POST') {
      if (aiOff(env)) return json(env, { error: AI_OFF_MESSAGE, code: 'AI_OFF' }, 503);
      const refused = sessionGuard(); if (refused) return refused;
      const sheetPath = url.pathname.slice('/api/sheet/'.length);
      if (!['ingest', 'draft', 'visuals'].includes(sheetPath)) return json(env, { error: 'Not found.' }, 404);
      const sheetCap = 12 * 1024 * 1024;
      if (Number(request.headers.get('Content-Length') || 0) > sheetCap) { slog.log('body_too_large', 'BODY_TOO_LARGE', 413); return json(env, { error: 'The file is larger than 10 MB.' }, 413); }
      const sheetBytes = await boundedBytes(request, sheetCap);
      if (!sheetBytes) { slog.log('body_too_large', 'BODY_TOO_LARGE', 413); return json(env, { error: 'The file is larger than 10 MB.' }, 413); }
      if (sheetPath === 'ingest') {
        if (!sheetBytes.length) return json(env, { error: 'The file is empty.' }, 400);
      } else {
        try { JSON.parse(new TextDecoder().decode(sheetBytes)); } catch { return json(env, { error: 'Invalid JSON.' }, 400); }
      }
      const limited = await spend('sheet', limitOf(env, 'SHEET_HOUR')); if (limited) return limited;
      const sheetHeaders = new Headers(request.headers); sheetHeaders.delete('content-length');
      const sheetRequest = new Request(request.url, { method: 'POST', headers: sheetHeaders, body: sheetBytes });
      // PDF metadata (author, producer, title) is never extracted (D2, WOW_ZERO_CONFIG §4): text only.
      const ai = workersAI(env), res = await sheetRoutes(sheetRequest, sheetPath, { complete: (m, n) => ai.complete(m, n),
        toMarkdown: f => env.AI.toMarkdown(f, { conversionOptions: { pdf: { metadata: false } } }) });
      return new Response(res.body, { status: res.status, headers: headers(env, { 'Content-Type': 'application/json' }) });
    }
    if (url.pathname === '/api/memory' || url.pathname.startsWith('/api/memory/')) {
      if (request.method !== 'GET') { const refused = sessionGuard(); if (refused) return refused; }
      if (Number(request.headers.get('Content-Length') || 0) > 131072) return json(env, { error: 'Request too large.' }, 413);
      // The declared length can be absent (chunked) or wrong: read at most 128 KiB of the body actually sent, then forward those bytes.
      const memBodyless = request.method === 'GET' || request.method === 'HEAD', memBytes = memBodyless ? null : await boundedBytes(request, 131072);
      if (!memBodyless && !memBytes) return json(env, { error: 'Request too large.' }, 413);
      const memHeaders = new Headers(request.headers); memHeaders.delete('content-length');
      const forward = new Request(request.url, { method: request.method, headers: memHeaders, body: memBodyless ? undefined : memBytes });
      const scope = continuityScope(env, who.sub, tenant);
      if (!scope.ok) return json(env, { error: 'A verified tenant is required before memory can open. The subject-only bank was not read.' }, 403);
      forward.headers.set('x-atlas-bank', await bankId(env, who.sub, scope.tenant)); forward.headers.set('x-atlas-role', role); forward.headers.set('x-atlas-tenant', tenant); forward.headers.set('x-atlas-tenant-enforced', tenantFlag);
      const res = await env.INTERVIEW.get(env.INTERVIEW.idFromName(scope.objectName)).fetch(forward);
      return new Response(res.body, { status: res.status, headers: headers(env, { 'Content-Type': 'application/json' }) });
    }
    // ATL-125b BEGIN: the Microsoft Graph connection test. Admin only, POST only, origin + CSRF, 10 per hour per admin. One token fetch (never
    // the cache) and one read of the admin's own record; {ok, ms} or {ok:false, code}. Needs a verified tenant under enforcement.
    if (url.pathname === '/api/admin/integrations/graph/test') {
      if (request.method !== 'POST') return json(env, { error: 'Not found.' }, 404);
      if (role !== 'admin' || (tenantFlag === '1' && !TENANT_ID.test(tenant))) { slog.log('access_denied', 'FORBIDDEN', 403); return json(env, { error: 'Integrations are only for a verified admin.' }, 403); }
      const refused = sessionGuard(); if (refused) return refused;
      const plan = graphTestPlan(env, who.sub);
      if (plan.refuse) return json(env, plan.refuse.body, plan.refuse.status, { 'Cache-Control': 'no-store' });
      const limited = await spend('graph-test', limitOf(env, 'GRAPH_TEST_HOUR')); if (limited) return limited;
      const out = await plan.run({ tokens: new Map(), log: line => console.log(JSON.stringify(line)) });
      return json(env, out.body, out.status, { 'Cache-Control': 'no-store', ...out.headers });
    }
    // ATL-125b END
    // ATL-125b follow-up 5 BEGIN: an admin runs the export or erasure of a LEAVER. A deprovisioned person is refused on /api/me/* like everywhere else,
    // so their right goes through an admin. Admin only, POST only, origin + CSRF, RL_ADMIN_DSAR_HOUR per admin (later pages of an export: 200 per
    // hour, as on /api/me/export). Only the admin's own verified tenant when it is SCIM_TENANT, and only an objectId that store holds as deprovisioned
    // or deleted: an active person uses self-service (409), an unknown one is 404, a store that cannot answer is 503 (fail closed). Erasure of a
    // deprovisioned (not deleted) person waits ADMIN_ERASE_GRACE_DAYS after the deactivation (409 grace_period) and re-reads the state just before it runs. The answer is
    // rightsRun's with the leaver's identity, nothing more. A hash-chained audit row (pseudonyms and counts, never content) is written before an
    // export is released (no row, no export) and after an erasure. handoff/decisions/ATL-125b-scim.md, follow-up 5.
    if (url.pathname === '/api/admin/subject-rights/export' || url.pathname === '/api/admin/subject-rights/erase') {
      if (request.method !== 'POST') return json(env, { error: 'Not found.' }, 404);
      if (role !== 'admin' || !TENANT_ID.test(tenant)) { slog.log('access_denied', 'FORBIDDEN', 403); return json(env, { error: 'Only a verified admin can run this.' }, 403); }
      const refused = sessionGuard(); if (refused) return refused;
      if (!scimOn(env)) return json(env, { error: 'SCIM provisioning is not on, so there is no leaver to act for.', code: 'SCIM_OFF' }, 404);
      if (scimNeeds(env).length) { slog.log('internal_error', 'ADMIN_DSAR:SCIM_NOT_CONFIGURED', 503); return json(env, { error: 'SCIM is not configured.', code: 'SCIM_NOT_CONFIGURED' }, 503); }
      if (tenant !== scimTenant(env)) { slog.log('access_denied', 'ADMIN_DSAR:TENANT', 403); return json(env, { error: 'Only an admin of the SCIM tenant can act for its leavers.', code: 'SCIM_TENANT' }, 403); }
      const action = url.pathname.endsWith('/erase') ? 'erase' : 'export';
      let routing;
      try { routing = libraryRouting(env); }
      catch (e) {
        if (!(e instanceof LibraryRoutingError)) throw e;
        slog.log('internal_error', 'CONFIG:' + e.code, e.status);
        return json(env, { error: e.message, code: e.code }, e.status);
      }
      const raw = await boundedText(request, 8192);
      if (raw === null) { slog.log('body_too_large', 'BODY_TOO_LARGE', 413); return json(env, { error: 'Request too large.' }, 413); }
      const ask = leaverRequest(raw, action);
      if (ask.error) return json(env, { error: ask.error, code: ask.code }, 400);
      const limited = await spend(ask.cursor ? 'admin-dsar-page' : 'admin-dsar', ask.cursor ? 200 : limitOf(env, 'ADMIN_DSAR_HOUR'));
      if (limited) return limited;
      // The state decides; an erasure reads it a second time just before it runs (review fix), so a person reactivated meanwhile is not erased.
      const readLeaver = async () => {
        let l;
        try { l = await leaverState(env, ask.oid); }
        catch { slog.log('internal_error', 'SCIM:CHECK_UNAVAILABLE', 503); return { refused: json(env, { error: 'The SCIM record could not be read, so nothing was run.', code: 'SCIM_UNAVAILABLE' }, 503) }; }
        if (l.state === 'unknown') { slog.log('access_denied', 'ADMIN_DSAR:SUBJECT_UNKNOWN', 404); return { refused: json(env, { error: 'No SCIM record has that objectId.', code: 'SUBJECT_UNKNOWN' }, 404) }; }
        if (l.state === 'active') { slog.log('access_denied', 'ADMIN_DSAR:SUBJECT_ACTIVE', 409); return { refused: json(env, { error: 'That person is active and uses self-service (/api/me/export, /api/me/erase).', code: 'SUBJECT_ACTIVE' }, 409) }; }
        const wait = action === 'erase' ? eraseWait(env, l) : null;
        if (wait) { slog.log('access_denied', 'ADMIN_DSAR:GRACE_PERIOD', 409); return { refused: json(env, { error: `A deprovisioned person is erased only ${wait.graceDays} days after the deactivation (ADMIN_ERASE_GRACE_DAYS); export is available now.`, code: 'grace_period', graceDays: wait.graceDays }, 409) }; }
        return { leaver: l };
      };
      let state = await readLeaver();
      if (state.refused) return state.refused;
      const sub = `${tenant}:${ask.oid}`, leaverKey = await subjectPseudonym(env, sub);
      if (!leaverKey) return json(env, { error: 'This deployment cannot record a subject pseudonym until LOG_SALT is set.', code: 'LOG_SALT' }, 503);
      const row = n => ({ action, by: subjectKey.slice(0, 16), oid: ask.oid, n });
      // When another person now holds the leaver's address, no address is forwarded (rows by tid:oid only) and the answer says rows by address were skipped.
      const identOf = l => ({ user: sub, role: 'user', mail: validEmail(l.mail), subj: leaverKey });
      if (action === 'export') {
        const out = await rightsRun({ action, routing, cursor: ask.cursor, eraseBody: undefined, ident: identOf(state.leaver) });
        if (out.status !== 200) return json(env, out.body, out.status);
        const n = exportRows(out.body);
        if (!await leaverAudit(env, row(n))) { slog.log('internal_error', 'ADMIN_DSAR:AUDIT_UNAVAILABLE', 503); return json(env, { error: 'The audit row could not be written, so the export was not released.', code: 'AUDIT_UNAVAILABLE' }, 503); }
        slog.log('admin_subject_rights', 'ADMIN_DSAR_EXPORT', 200, { n });
        return json(env, { ...out.body, addressRowsSkipped: state.leaver.addressShared }, 200);
      }
      state = await readLeaver();
      if (state.refused) return state.refused;
      const out = await rightsRun({ action, routing, cursor: '', eraseBody: JSON.stringify({ confirmed: true }), ident: identOf(state.leaver) });
      if (out.status !== 200) return json(env, out.body, out.status);
      const { n, ...outcome } = eraseOutcome(out.body);
      const audited = await leaverAudit(env, { ...row(n), ...outcome, addrSkipped: state.leaver.addressShared });
      if (!audited) slog.log('internal_error', 'ADMIN_DSAR:AUDIT_UNAVAILABLE', 503); // the erasure already ran: it is reported, with the missing row said
      slog.log('admin_subject_rights', 'ADMIN_DSAR_ERASE', 200, { n });
      return json(env, { ...out.body, addressRowsSkipped: state.leaver.addressShared, ...(audited ? {} : { adminAuditWritten: false }) }, 200);
    }
    // ATL-125b follow-up 5 END
    // ATL-120/121: CRM connectors. The admin Integrations status and connection test (admin only), and two read routes for presales,
    // reviewer and admin. A verified tenant is required under enforcement. Not connected is a 503 BLOCKED_EXTERNAL that costs no
    // rate-limit count; the counter is per person and spent before the single provider call. Normalised items only, never a raw record.
    if (url.pathname === '/api/admin/integrations' || url.pathname === '/api/admin/integrations/crm/test' || url.pathname === '/api/crm/accounts' || url.pathname === '/api/crm/opportunities') {
      const test = url.pathname === '/api/admin/integrations/crm/test', adminRoute = url.pathname.startsWith('/api/admin/');
      if (request.method !== (test ? 'POST' : 'GET')) return json(env, { error: 'Not found.' }, 404);
      if (!(adminRoute ? role === 'admin' : ['admin', 'presales', 'reviewer'].includes(role)) || (tenantFlag === '1' && !TENANT_ID.test(tenant))) { slog.log('access_denied', 'FORBIDDEN', 403); return json(env, { error: adminRoute ? 'Integrations are only for a verified admin.' : 'The CRM is for pre-sales, reviewers and admins.' }, 403); }
      if (test) { const refused = sessionGuard(); if (refused) return refused; }
      if (url.pathname === '/api/admin/integrations') return json(env, integrationsReport(env), 200, { 'Cache-Control': 'no-store' });
      const wrongTenant = crmTenantRefusal(env, tenant);
      if (wrongTenant) { slog.log('access_denied', 'CRM_TENANT', wrongTenant.status); return json(env, wrongTenant.body, wrongTenant.status, { 'Cache-Control': 'no-store' }); }
      const plan = test ? crmTestPlan(env) : crmReadPlan(url.pathname.endsWith('/accounts') ? 'accounts' : 'opportunities', url, env);
      if (plan.refuse) return json(env, plan.refuse.body, plan.refuse.status, { 'Cache-Control': 'no-store' });
      const limited = test ? await spend('crm-test', limitOf(env, 'CRM_TEST_HOUR')) : await spend('crm', limitOf(env, 'CRM_HOUR')); if (limited) return limited;
      const out = await plan.run({ log: line => console.log(JSON.stringify(line)) }); // one metric line per provider call: provider, op, status, ms, retries
      return json(env, out.body, out.status, { 'Cache-Control': 'no-store', ...out.headers });
    }
    // ---- ATL-122/123 begin: CRM status, the bid's opportunity outcome, and the approved CRM note. -------------------------------------------------
    // /api/crm/status is config only (no CRM call, no rate-limit count). The two bid routes need the bid, which lives in the library object, so they
    // read it there with the caller's own verified identity (the library's bid access rules decide, not this Worker). The write is the only place
    // addOpportunityNote is reached: a signed-in presales, reviewer or admin, origin and CSRF, CRM_WRITE_ENABLED=1, the CRM tenant gate, a digest
    // that must equal the note the library rebuilds now and must not be the bid's last recorded send, the crm-write bucket, one call, never retried, one
    // audit line (no note text), and after a success one durable record in the library (system word crm-sent). The read-back and the note are for the
    // bid author's view only (403 not_author otherwise).
    // No API or MCP caller, and no tool, has a path here: those ingresses do not route to this block and the sign-in above is a person's.
    const crmBid = /^\/api\/library\/bids\/([^/]+)\/(crm|crm-note)\/?$/.exec(url.pathname);
    if (url.pathname === '/api/crm/status' || crmBid) {
      const writing = crmBid?.[2] === 'crm-note';
      if (request.method !== (writing ? 'POST' : 'GET')) return json(env, { error: 'Not found.' }, 404);
      if (!['admin', 'presales', 'reviewer'].includes(role) || (tenantFlag === '1' && !TENANT_ID.test(tenant))) { slog.log('access_denied', 'FORBIDDEN', 403); return json(env, { error: 'The CRM is for pre-sales, reviewers and admins.' }, 403); }
      if (writing) { const refused = sessionGuard(); if (refused) return refused; }
      if (writing && env.CRM_WRITE_ENABLED !== '1') return json(env, crmWriteOff().body, 503, { 'Cache-Control': 'no-store' });
      const wrongCrmTenant = crmTenantRefusal(env, tenant);
      if (wrongCrmTenant) { slog.log('access_denied', 'CRM_TENANT', wrongCrmTenant.status); return json(env, wrongCrmTenant.body, wrongCrmTenant.status, { 'Cache-Control': 'no-store' }); }
      if (!crmBid) return json(env, crmPublicStatus(env), 200, { 'Cache-Control': 'no-store' });
      const libraryAs = (path, method, body) => {
        const h = new Headers({ 'Content-Type': 'application/json' });
        h.set('x-atlas-user', libraryUser); h.set('x-atlas-role', role); h.set('x-atlas-email', mail); h.set('x-atlas-tenant', tenant); h.set('x-atlas-tenant-enforced', tenantFlag);
        h.set('x-atlas-idp', toB64url(JSON.stringify(entraDirect(env) ? nameClaims({ name: who.name }) : signinClaims(request))));
        return libraryFetch(env, tenant, new Request(new URL(path, request.url), { method, headers: h, body }), slog);
      };
      const asked = async res => { let b = {}; try { b = await res.json(); } catch { b = {}; } return b; };
      const relay = async res => { const b = await asked(res); return json(env, { error: typeof b.error === 'string' ? b.error.slice(0, 300) : 'The bid could not be read.', ...(typeof b.code === 'string' && /^[A-Za-z_]{1,40}$/.test(b.code) ? { code: b.code } : {}) }, res.status >= 400 ? res.status : 502, { 'Cache-Control': 'no-store' }); };
      const bidPath = '/api/library/bids/' + crmBid[1];
      if (!writing) {
        const res = await libraryAs(bidPath, 'GET');
        if (!res.ok) return relay(res);
        const bid = await asked(res);
        // Review fix: the opportunity (and so its name) is for the author view only; a reviewer's masked view of someone else's bid stops here.
        if (bid.view !== 'author') return json(env, { error: 'Only the bid author can read its CRM opportunity.', code: 'not_author' }, 403, { 'Cache-Control': 'no-store' });
        const ref = bid.opportunityRef;
        if (!ref || typeof ref.provider !== 'string' || typeof ref.id !== 'string') return json(env, { error: 'This bid has no CRM opportunity.', code: 'no_opportunity' }, 404, { 'Cache-Control': 'no-store' });
        const plan = crmOutcomePlan(ref, env);
        if (plan.refuse) return json(env, plan.refuse.body, plan.refuse.status, { 'Cache-Control': 'no-store' });
        const limited = await spend('crm', limitOf(env, 'CRM_HOUR')); if (limited) return limited;
        const out = await plan.run({ log: line => console.log(JSON.stringify(line)) });
        return json(env, out.body, out.status, { 'Cache-Control': 'no-store', ...out.headers });
      }
      // The browser sends the digest of the note it was shown and nothing else: the text, the stories and the reference are rebuilt by the library now.
      const raw = await boundedText(request, 1024);
      let sent; try { sent = raw == null ? null : JSON.parse(raw); } catch { sent = null; }
      if (raw == null) return json(env, { error: 'Request too large.' }, 413);
      const digest = sent && typeof sent === 'object' && !Array.isArray(sent) && typeof sent.digest === 'string' && /^[0-9a-f]{64}$/.test(sent.digest) ? sent.digest : '';
      if (!digest) return json(env, { error: 'Send the digest of the note you approved.' }, 400);
      const built = await libraryAs(bidPath + '/crm-note/preview', 'POST', '{}');
      if (!built.ok) return relay(built);
      const note = await asked(built), opp = note.opportunity;
      if (typeof note.text !== 'string' || !note.text || typeof note.digest !== 'string' || !Array.isArray(note.storyIds) || typeof opp?.provider !== 'string' || typeof opp?.id !== 'string')
        return json(env, { error: 'The note could not be prepared.' }, 502, { 'Cache-Control': 'no-store' });
      // Review fix: a note the CRM already accepted (its digest is recorded on the bid) is not sent twice. No CRM call, no rate-limit spend.
      if (note.sent && typeof note.sent === 'object' && note.sent.digest === digest) return json(env, { error: 'This note was already sent to the CRM.', code: 'already_sent' }, 409, { 'Cache-Control': 'no-store' });
      if (note.digest !== digest) return json(env, { error: 'The shortlist changed after you prepared the note. Prepare it again and check it.', code: 'stale' }, 409, { 'Cache-Control': 'no-store' });
      const plan = crmNoteSendPlan({ provider: opp.provider, id: opp.id }, note.text, env);
      if (plan.refuse) return json(env, plan.refuse.body, plan.refuse.status, { 'Cache-Control': 'no-store' });
      // swarm/once: the send lock (bids.js crm-sent/claim), taken in the library object before the CRM call, so two approvals of one note
      // never both reach the CRM: 409 sending or already_sent is relayed, and an object that cannot answer sends nothing (503 crm_lock). The lock
      // is released only when the CRM certainly stored nothing (plan `stored: 'no'`, or the rate limit refused); otherwise its lease ends it.
      const lockCall = (op, payload) => libraryFetch(env, tenant, new Request(new URL('/api/library/crm-sent/' + op, request.url), { method: 'POST',
        headers: systemForwardHeaders('crm-write', { tenant, flag: tenantFlag }), body: JSON.stringify({ bidId: crmBid[1], ...payload }) }), slog);
      let lock = null;
      try { lock = await lockCall('claim', { digest }); } catch { lock = null; }
      if (lock?.status === 409) return relay(lock);
      if (!lock?.ok) { slog.log('internal_error', 'CRM:LOCK_UNAVAILABLE', 503); return json(env, { error: 'The note could not be reserved for sending, so nothing was sent. Try again shortly.', code: 'crm_lock' }, 503, { 'Cache-Control': 'no-store' }); }
      const token = String((await asked(lock)).token || '');
      const release = async () => { try { await lockCall('release', { token }); } catch { /* the lease ends it */ } };
      const limited = await spend('crm-write', limitOf(env, 'CRM_WRITE_HOUR')); if (limited) { await release(); return limited; }
      const out = await plan.run({ log: line => console.log(JSON.stringify(line)) });
      if (out.stored === 'no') await release();
      slog.log('audit_crm_write', out.body.ok ? 'CRM_NOTE_SENT' : 'CRM_NOTE_FAILED', out.status, { ref: `${opp.provider}:${opp.id}`, ids: note.storyIds.join(','), digest });
      // Review fix: the durable record, only after the CRM accepted the note (a failed or timed-out send records nothing, so a person can retry).
      // A system call to the library word crm-sent: the digest and time on the bid and one hash-chained audit row, never the text. A browser
      // cannot reach that word (the Worker sets the role of every person's request). If recording fails the note was still sent: say so in the log.
      if (out.body.ok === true) {
        let recorded = false;
        try {
          const rec = await libraryFetch(env, tenant, new Request(new URL('/api/library/crm-sent', request.url), { method: 'POST', headers: systemForwardHeaders('crm-write', { tenant, flag: tenantFlag }),
            body: JSON.stringify({ bidId: crmBid[1], digest, provider: opp.provider, storyIds: note.storyIds, by: libraryUser }) }), slog);
          recorded = rec.ok;
        } catch { recorded = false; }
        if (!recorded) slog.log('internal_error', 'CRM:SENT_NOT_RECORDED', 500);
      }
      return json(env, out.body, out.status, { 'Cache-Control': 'no-store', ...out.headers });
    }
    // ---- ATL-122/123 end ----------------------------------------------------------------------------------------------------------------------------
    // ATL-46: the stored kill switches (src/switches.js). An admin of the operator tenant only; Origin and CSRF on the PUT.
    if (url.pathname.replace(/\/$/, '') === SWITCHES_PATH) {
      return switchRoutes(request, { env, url, role, tenant, subjectKey, slog, sessionGuard, spend: () => spend('switches', limitOf(env, 'SWITCHES_HOUR')), respond: (body, status = 200) => json(env, body, status, { 'Cache-Control': 'no-store' }) });
    }
    // ATL-130 BEGIN: admin AI provider keys (src/ai-keys.js). An admin of the operator tenant only (the restore rule); Origin and CSRF on PUT, DELETE and
    // the test; those three spend the per-admin `ai-keys` budget (RL_AI_KEYS_HOUR). The key is encrypted here and is never returned, logged or audited.
    if (url.pathname === '/api/admin/ai/providers' || url.pathname.startsWith('/api/admin/ai/providers/')) {
      return aiProviderRoutes(request, { env, url, role, tenant, subjectKey, slog, sessionGuard, spend: () => spend('ai-keys', limitOf(env, 'AI_KEYS_HOUR')),
        respond: (body, status = 200) => json(env, body, status, { 'Cache-Control': 'no-store' }) });
    }
    // The live voice showcase (src/ai-live.js): the same people (admin role AND operator tenant). The ticket POST runs the Origin + CSRF guard and
    // spends the per-admin `ai-live` budget (RL_AI_LIVE_HOUR); the WebSocket upgrade checks Origin and the subprotocol ticket, which is single use
    // across the fleet through the operator store (unreachable store: refused). The AI kill switch stops both. `livePair` is a test seam only.
    if (isLiveRoute(url.pathname)) {
      if (aiOff(env)) return json(env, { error: AI_OFF_MESSAGE, code: 'AI_OFF' }, 503, { 'Cache-Control': 'no-store' });
      const verifyAdmin = async (_req, { write = false, bucket, max } = {}) => {
        if (role !== 'admin') return null;
        if (!vaultOperator(env, tenant)) { slog.log('access_denied', 'AI_KEYS_SCOPE', 403); return null; }
        if (write) { const refused = sessionGuard(); if (refused) return refused; }
        if (bucket) { const limited = await spend(bucket, max); if (limited) return limited; }
        return { subject: subjectKey, identity: { user: libraryUser, tenant, tenantEnforced: tenantFlag === '1' } };
      };
      return liveRoutes({ env, slog, providerKey, verifyAdmin, waitUntil, refresh: () => loadSwitches(env, { wait: true }), consume: (id, exp) => useLiveTicket(env, id, exp), ...(livePair ? { pair: livePair } : {}) })(request);
    }
    // ATL-130 END
    // ATL-113: the scale panel. Admin only, read only, two bounded reads: the voice gate's status op (in-memory counters) and the library's
    // admin/scale (one indexed window and row-id probes). A read that fails is reported as not measured, never as healthy.
    if (url.pathname === '/api/admin/scale') {
      if (request.method !== 'GET') return json(env, { error: 'Not found.' }, 404);
      if (role !== 'admin' || (tenantFlag === '1' && !TENANT_ID.test(tenant))) { slog.log('access_denied', 'FORBIDDEN', 403); return json(env, { error: 'The scale panel is only for a verified admin.' }, 403); }
      let gate = null, library = null;
      if (env.VOICE_GATE) { try { const r = await env.VOICE_GATE.get(env.VOICE_GATE.idFromName('gate')).fetch(new Request('https://atlas.internal/status?cap=' + gateCap(env))); if (r.ok) gate = await r.json(); } catch { gate = null; } }
      if (env.LIBRARY) {
        try {
          const fwdScale = new Request(new URL('/api/library/admin/scale', request.url), { method: 'GET', headers: { 'x-atlas-user': libraryUser, 'x-atlas-role': role, 'x-atlas-email': mail, 'x-atlas-tenant': tenant, 'x-atlas-tenant-enforced': tenantFlag, 'x-atlas-idp': toB64url(JSON.stringify(entraDirect(env) ? nameClaims({ name: who.name }) : signinClaims(request))) } }); // review L5: never the unverified Access header in entra-direct
          const r = await libraryFetch(env, tenant, fwdScale, slog);
          if (r.ok) library = await r.json();
        } catch { library = null; }
      }
      return json(env, scaleReport({ gate, library, env }), 200, { 'Cache-Control': 'no-store' });
    }
    if (url.pathname === '/api/library' || url.pathname.startsWith('/api/library/')) {
      if (!env.LIBRARY) return json(env, { error: 'The reference library is not configured on this deployment.' }, 404);
      if (request.method !== 'GET') { const refused = sessionGuard(); if (refused) return refused; }
      // Interaction Studio (ATL-67): simulate and eval call the talker model. Off with AI; otherwise a per-admin hourly budget, spent before the forward.
      if (role === 'admin' && request.method === 'POST' && /^\/api\/library\/admin\/studio\/drafts\/[^/]+\/(simulate|eval)\/?$/.test(url.pathname)) {
        if (aiOff(env)) return json(env, { error: AI_OFF_MESSAGE, code: 'AI_OFF' }, 503);
        const limited = await spend('studio', limitOf(env, 'STUDIO_HOUR')); if (limited) return limited;
      }
      // ATL-20: an admin's replay of a dead-lettered outbox row spends a per-admin hourly budget before the forward (origin and CSRF were checked above).
      if (role === 'admin' && request.method === 'POST' && /^\/api\/library\/outbox\/[^/]+\/replay\/?$/.test(url.pathname)) {
        const limited = await spend('outbox-replay', limitOf(env, 'OUTBOX_REPLAY_HOUR')); if (limited) return limited;
      }
      // ATL-112: restore routes. A per-admin hourly budget is spent before the forward; the real restore (not the dry run or the reconcile) also leaves
      // a pseudonymous "who" line here, because the object's own audit rows are what a restore rewinds.
      if (role === 'admin' && request.method === 'POST' && /^\/api\/library\/admin\/restore(\/|$)/.test(url.pathname)) {
        const limited = await spend('restore', limitOf(env, 'RESTORE_HOUR')); if (limited) return limited;
        if (/^\/api\/library\/admin\/restore\/?$/.test(url.pathname)) slog.log('audit_restore', 'RESTORE_FORWARDED', undefined);
      }
      if (Number(request.headers.get('Content-Length') || 0) > 262144) { slog.log('body_too_large', 'BODY_TOO_LARGE', 413); return json(env, { error: 'Request too large.' }, 413); }
      // The declared length can be absent or wrong: read at most 256 KiB of the body actually sent, then forward it.
      const bodyless = request.method === 'GET' || request.method === 'HEAD', bytes = bodyless ? null : await boundedBytes(request, 262144);
      if (!bodyless && !bytes) return json(env, { error: 'Request too large.' }, 413);
      if (acceptedSubjectDelete(request.method, url.pathname) && !TENANT_ID.test(tenant)) {
        return json(env, { error: 'A verified tenant is required.' }, 403);
      }
      const fwdHeaders = new Headers(request.headers); fwdHeaders.delete('content-length');
      const forward = new Request(request.url, { method: request.method, headers: fwdHeaders, body: bodyless ? undefined : bytes });
      // Entra: the stable tid:oid is the library identity (emails can change); Access: the verified email.
      forward.headers.set('x-atlas-user', libraryUser); forward.headers.set('x-atlas-role', role); forward.headers.set('x-atlas-email', mail); forward.headers.set('x-atlas-tenant', tenant); forward.headers.set('x-atlas-tenant-enforced', tenantFlag);
      forward.headers.set('x-atlas-idp', toB64url(JSON.stringify(entraDirect(env) ? nameClaims({ name: who.name }) : signinClaims(request)))); // always overwritten ('e30' = {}): never from the browser
      const res = await libraryFetch(env, tenant, forward, slog);
      // ATL-108 review F5 and F6: the subject's delete routes and the DPO's erasure holds reach the other object (see otherStore) with the same verified
      // headers and the same access checks, and the other object's answer is labelled, never merged.
      const parts = libraryParts(url.pathname);
      const deleting = acceptedSubjectDelete(request.method, url.pathname), holdList = request.method === 'GET' && parts.length === 1 && parts[0] === 'erasure-holds',
        holdResolve = request.method === 'POST' && parts.length === 3 && parts[0] === 'erasure-holds' && parts[2] === 'resolve';
      if ((deleting && res.ok) || (holdList && res.ok) || (holdResolve && res.status === 404)) {
        const other = await otherStore(env, tenant);
        if (other) {
          const again = () => { const h = new Headers(forward.headers); return new Request(request.url, { method: request.method, headers: h, body: bodyless ? undefined : bytes }); };
          if (holdResolve) { // the id was not in this object: it may be one the other object holds
            if (!other.unknown) { const o = await viaStore(other.stub, again()); if (o.ok || o.status !== 404) return json(env, o.body, o.status); }
          } else {
            let mine = {}; try { mine = await res.clone().json(); } catch { mine = {}; }
            const r = other.unknown ? { ok: false, reason: other.reason } : await viaStore(other.stub, again());
            const part = holdList ? (r.ok ? { source: other.key, items: r.body.items || [] } : { included: false, reason: r.reason })
              : (r.ok ? { ok: true, ...r.body } : { ok: false, status: r.status, reason: r.reason });
            return json(env, { ...mine, [other.key]: part }, res.status);
          }
        }
      }
      if (res.status === 403) slog.log('access_denied', 'FORBIDDEN', 403);
      if (res.status === 429) slog.log('rate_limited', 'RATE_LIMITED', 429);
      return new Response(res.body, { status: res.status, headers: headers(env, { 'Content-Type': 'application/json' }) });
    }
    // Spoken Ask (F6): transcription of one short question. Off while SPOKEN_ASK_APPROVED (D1) is false; then each
    // request needs the consent prompt's header, and `always` a consent stored in the person's profile. Stores nothing;
    // the log line carries numbers only.
    if (url.pathname === '/api/transcribe' && request.method === 'POST' && flagsOf(env).spokenAsk) {
      if (aiOff(env)) return json(env, { error: AI_OFF_MESSAGE, code: 'AI_OFF' }, 503);
      const refused = sessionGuard(); if (refused) return refused;
      // Auth and consent before the limiter. A missing consent is 403 even when the limiter cannot be reached.
      const consent = /^spoken-ask-v1;\s*(once|always)$/.exec((request.headers.get('X-Atlas-Consent') || '').trim());
      if (!consent || (consent[1] === 'always' && !await storedSpokenAsk(env, { libraryUser, role, mail, tenant, tenantFlag }))) return json(env, { error: 'Voice questions need your consent first.' }, 403);
      if ((request.headers.get('Content-Type') || '').replace(/\s+/g, '').toLowerCase() !== 'audio/l16;rate=24000') return json(env, { error: 'Send 16-bit mono PCM at 24 kHz (audio/L16;rate=24000).' }, 415);
      if (Number(request.headers.get('Content-Length') || 0) > AUDIO_MAX) return json(env, { error: 'The recording is longer than 30 seconds.' }, 413);
      const pcm = await boundedBytes(request, AUDIO_MAX);
      if (!pcm) return json(env, { error: 'The recording is longer than 30 seconds.' }, 413);
      if (pcm.length < AUDIO_MIN || pcm.length % 2) return json(env, { error: 'The recording is too short or is not 16-bit audio.' }, 400);
      const limited = await spend('transcribe', limitOf(env, 'TRANSCRIBE_HOUR')); if (limited) return limited;
      const t0 = Date.now(), metric = values => console.log(JSON.stringify({ atlas_metric: 'transcribe', ms: Date.now() - t0, bytes: pcm.length, ...values }));
      let out;
      try { out = await workersAI(env).transcribe(pcm); } catch { metric({ failed: 1 }); return json(env, { error: 'Transcription failed. Type the question instead.' }, 502); }
      metric({});
      return json(env, { text: String(out?.text || '').slice(0, 600), language: out?.language || null });
    }
    if (url.pathname === '/api/jev/classify' && request.method === 'POST') {
      if (aiOff(env)) return json(env, { error: AI_OFF_MESSAGE, code: 'AI_OFF' }, 503);
      const refused = sessionGuard(); if (refused) return refused;
      if (Number(request.headers.get('Content-Length') || 0) > 65536) return json(env, { error: 'Project too large to score.' }, 413);
      const raw = await boundedText(request, 65536);
      if (raw == null) return json(env, { error: 'Project too large to score.' }, 413);
      let project;
      try { project = JSON.parse(raw).project; } catch { return json(env, { error: 'Invalid JSON.' }, 400); }
      try { projectState(project); } catch (e) { return json(env, { error: e.message }, e.status || 400); }
      const limited = await spend('classify', limitOf(env, 'CLASSIFY_HOUR')); if (limited) return limited;
      try { return json(env, await classify(env, project)); }
      catch (e) {
        if (e?.code === 'AI_OFF') return json(env, { error: AI_OFF_MESSAGE, code: 'AI_OFF' }, 503);
        return e.status ? json(env, { error: e.message }, e.status) : json(env, { error: 'Scoring is unavailable right now. Try again shortly.' }, 502);
      }
    }
    if (url.pathname === '/api/studio/audition' && request.method === 'POST') {
      // Interaction Studio (ATL-70): one synthetic sentence in an allowlisted voice, so an admin hears it before choosing it. A POST with a JSON body,
      // so the text never reaches a URL (observability logs URLs) and a cross-site GET cannot spend the budget. Check order: admin 403, origin and CSRF 403,
      // AI off 503, input 400, studio hourly budget 429. The call is aborted after 10 s. A Spanish voice goes through TTS_VOICE_ES, which is what the adapter reads.
      if (role !== 'admin') return json(env, { error: 'Only a verified admin can audition a voice.' }, 403);
      const refused = sessionGuard(); if (refused) return refused;
      if (aiOff(env)) return json(env, { error: AI_OFF_MESSAGE, code: 'AI_OFF' }, 503);
      const raw = await boundedText(request, 4096);
      let body;
      try { body = raw == null ? null : JSON.parse(raw); } catch { body = null; }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return json(env, { error: 'Invalid JSON.' }, 400);
      const voice = typeof body.voice === 'string' ? body.voice : '', text = typeof body.text === 'string' ? body.text.trim() : '';
      const lang = VOICE_ALLOWLIST.en.includes(voice) ? 'en' : VOICE_ALLOWLIST.es.includes(voice) ? 'es' : null;
      if (!lang) return json(env, { error: 'That voice is not on the allowlist.' }, 400);
      if (!text || Array.from(text).length > 200) return json(env, { error: 'text is 1 to 200 characters.' }, 400);
      const limited = await spend('studio', limitOf(env, 'STUDIO_HOUR')); if (limited) return limited;
      const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), Number(env.STUDIO_AUDITION_TIMEOUT_MS) || 10000);
      try {
        const pcm = await workersAI(lang === 'es' ? { ...env, TTS_VOICE_ES: voice } : env).synthesize(text, voice, lang, { signal: ctl.signal });
        return new Response(pcm, { headers: headers(env, { 'Content-Type': 'audio/L16;rate=24000' }) });
      } catch (e) {
        if (e?.code === 'AI_OFF') return json(env, { error: AI_OFF_MESSAGE, code: 'AI_OFF' }, 503);
        return json(env, { error: 'The sample could not be made. Try again shortly.' }, 502);
      } finally { clearTimeout(timer); }
    }
    if (url.pathname === '/api/test-voice' && env.TEST_VOICE === '1' && request.method === 'GET') {
      // Test-only (off unless TEST_VOICE=1, and still behind Access): synthesizes a scripted consultant line
      // with a different voice so an automated browser can speak into a virtual microphone.
      const text = (url.searchParams.get('text') || '').slice(0, 300), speaker = url.searchParams.get('speaker') || 'orion';
      if (!text || !/^[a-z]+$/.test(speaker)) return json(env, { error: 'text and speaker required' }, 400);
      const pcm = await workersAI(env).synthesize(text, speaker);
      return new Response(pcm, { headers: headers(env, { 'Content-Type': 'audio/L16;rate=24000' }) });
    }
    // A browser navigation to an unknown page (an old /ATLAS_Voice.html link, say) goes home; API paths keep their JSON 404.
    if (request.method === 'GET' && !url.pathname.startsWith('/api/')
      && (request.headers.get('Sec-Fetch-Mode') === 'navigate' || /text\/html/.test(request.headers.get('Accept') || ''))) return new Response(null, { status: 302, headers: headers(env, { Location: '/' }) });
    return json(env, { error: 'This feature is not available in this deployment.' }, 404);
  }
}

// D1 "Always allow for me": the consent stored in the person's own profile (LibraryStore), read with the verified
// identity only. Anything but a stored version-1 consent (not READY, revoked, unreachable) counts as no consent.
async function storedSpokenAsk(env, { libraryUser, role, mail, tenant, tenantFlag }) {
  if (!env.LIBRARY) return false;
  try {
    const res = await libraryFetch(env, tenant, new Request('https://atlas.internal/api/library/profile/consents',
      { headers: { 'x-atlas-user': libraryUser, 'x-atlas-role': role, 'x-atlas-email': mail, 'x-atlas-tenant': tenant || '', 'x-atlas-tenant-enforced': tenantFlag || '0', 'x-atlas-idp': 'e30' } }));
    return res.ok && (await res.json())?.spokenAsk?.version === 1;
  } catch { return false; }
}

// Daily cron (worker.js delegates here so Node tests cover it): references not updated for six months get an
// update invitation for their owner, plus the feature modules' daily housekeeping. Nothing is ever sent.
export async function scheduled(controller, env, ctx) {
  env = await switchedEnv(env, { waitUntil: p => ctx?.waitUntil?.(p) }); // ATL-46: the cron honours stored read-only mode the same way a request does
  if (!env.LIBRARY || productionDemoConflict(env) || rejectUnkeyedAudit(env)) return;
  let routing;
  try { routing = libraryRouting(env); } catch (e) { await secEvent(env, 'internal_error', { reason: 'CONFIG:LIBRARY_ROUTING', status: 503 }); return; } // ATL-107: a bad routing value runs nothing
  const enforced = tenantEnforced(env);
  const tenant = String(env.ATLAS_SYSTEM_TENANT || '').trim().toLowerCase();
  if (enforced && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenant)) return;
  const headers = { 'Content-Type': 'application/json', 'x-atlas-user': 'atlas-cron', 'x-atlas-role': 'system', 'x-atlas-tenant': enforced ? tenant : '', 'x-atlas-tenant-enforced': enforced ? '1' : '0' };
  const post = path => libraryStub(env, tenant).fetch(new Request('https://atlas.internal' + path, { method: 'POST', body: '{}', headers }));
  if (routing === 'tenant') {
    // ATL-107: the cron does not touch a store itself. It asks the registry object to walk its tenant list; the registry's alarm posts the
    // maintenance `ensure` to each tenant object in small slices (src/tenant-registry.js). Read-only mode and the vector slice are decided there.
    if (readOnly(env)) await secEvent(env, 'kill_switch', { reason: 'READ_ONLY', route: '/api/library/registry/walk', method: 'POST', status: 200 });
    ctx.waitUntil(registryStub(env).fetch(new Request('https://atlas.internal/api/library/registry/walk', { method: 'POST', body: '{}', headers })));
    // ATL-108 review F6: the sealed global object keeps old rows of every tenant it once served and no longer gets the daily scan. It is asked for its
    // delete-only retention job (never the scan, never an invitation); the frozen object stays read-only for everything else.
    if (enforced && !readOnly(env)) ctx.waitUntil(globalStub(env).fetch(new Request('https://atlas.internal/api/library/rights/retention', { method: 'POST', body: '{}', headers })).catch(() => {}));
    if (enforced) return;                           // the no-Entra sandbox also keeps its one blank-tenant object, below
  }
  if (readOnly(env)) {
    ctx.waitUntil((async () => {
      await secEvent(env, 'kill_switch', { reason: 'READ_ONLY', route: '/api/library/verify-chain', method: 'POST', status: 200 });
      await post('/api/library/verify-chain');
    })());
    return;
  }
  ctx.waitUntil(post('/api/library/scan-stale'));
  if (env.VECTORS) ctx.waitUntil(post('/api/library/vector-slice')); // ATL-104: backfill and drain slices (no-op without the binding)
}

// Workers AI adapters. Tolerant of both OpenAI-shaped and native response shapes.
// gpt-oss through the binding may answer in Chat Completions or Responses API shape; accept both (and the legacy shape).
export function responseText(r) {
  if (typeof r?.choices?.[0]?.message?.content === 'string') return r.choices[0].message.content;
  if (Array.isArray(r?.output)) return r.output.filter(o => o?.type === 'message').flatMap(o => Array.isArray(o.content) ? o.content : [])
    .filter(c => c?.type === 'output_text' && typeof c.text === 'string').map(c => c.text).join('');
  return typeof r?.output_text === 'string' ? r.output_text : typeof r?.response === 'string' ? r.response : '';
}
export function responseToolCalls(r) {
  const args = a => typeof a === 'string' ? a : JSON.stringify(a || {});
  const chat = r?.choices?.[0]?.message?.tool_calls;
  if (Array.isArray(chat)) return chat.map((c, i) => ({ id: c.id || 'call-' + i, name: c.function?.name, arguments: args(c.function?.arguments) }));
  if (Array.isArray(r?.output)) return r.output.filter(o => o?.type === 'function_call').map((c, i) => ({ id: c.call_id || c.id || 'call-' + i, name: c.name, arguments: args(c.arguments) }));
  return (r?.tool_calls || []).map((c, i) => ({ id: c.id || 'call-' + i, name: c.name, arguments: args(c.arguments) }));
}
// Low reasoning effort keeps the hidden reasoning from eating the output budget; retried without it if the binding rejects the field.
async function runReasoning(env, input) {
  try { return await env.AI.run(env.ANALYST_MODEL, { ...input, reasoning: { effort: 'low' } }); }
  catch { return env.AI.run(env.ANALYST_MODEL, input); }
}

// Reject with an AbortError as soon as `signal` aborts, whether or not the provider call (`work`) ever settles. A value that
// arrives after the abort goes to `late` (to cancel a stream that nobody will read).
function abortable(work, signal, late) {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const stop = () => { work.then(late, () => {}); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); };
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(v => { signal.removeEventListener('abort', stop); resolve(v); }, e => { signal.removeEventListener('abort', stop); reject(e); });
  });
}
// ElevenLabs Flash v2.5 (32 languages) as raw 24 kHz PCM, the same format as Aura. Optional: ELEVENLABS_API_KEY.
async function elevenLabs(env, text, lang, signal, fetcher) {
  const voice = encodeURIComponent(env.ELEVENLABS_VOICE_ID || '21m00Tcm4TlvDq8ikWAM');
  const r = await egress('elevenlabs', 'tts', `https://api.elevenlabs.io/v1/text-to-speech/${voice}?output_format=pcm_24000`, { method: 'POST', redirect: 'manual',
    headers: { 'xi-api-key': env.ELEVENLABS_API_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ text, model_id: env.ELEVENLABS_MODEL || 'eleven_flash_v2_5', language_code: lang }) },
  { env, fetch: fetcher, signal });
  if (!r.ok) throw new Error('ElevenLabs HTTP ' + r.status);
  const pcm = new Uint8Array(await r.arrayBuffer());
  return pcm.length % 2 ? pcm.subarray(0, pcm.length - 1) : pcm;
}

// ATL-72: the talker is DeepSeek V4.1 Flash by default. A reasoning model is asked for no reasoning (reasoning_effort 'none'; the field
// is UNVERIFIED against the live schema, see handoff/BUILD_STATUS.md) and whatever reasoning still arrives is never spoken.
export const REASONING_TALKERS = Object.freeze(['@cf/deepseek-ai/deepseek-v4.1-flash-1017']);
const isReasoningTalker = model => REASONING_TALKERS.includes(model) || /deepseek/i.test(String(model));
export const talkerOptions = model => (isReasoningTalker(model) ? { reasoning_effort: 'none' } : {});
// Drops <think>...</think> spans from a text stream, also when a tag is split across chunks. Text outside a span passes through
// byte-exact; only a possible tag prefix at the end of a chunk is held back until the next chunk (or end()) decides it.
export class ThinkFilter {
  constructor() { this.buf = ''; this.inside = false; }
  static hold(buf, tag) { for (let n = Math.min(buf.length, tag.length - 1); n > 0; n--) if (tag.startsWith(buf.slice(buf.length - n))) return n; return 0; }
  push(text) {
    this.buf += text; let out = '';
    for (;;) {
      if (!this.inside) {
        const i = this.buf.indexOf('<think>');
        if (i >= 0) { out += this.buf.slice(0, i); this.buf = this.buf.slice(i + 7); this.inside = true; continue; }
        const keep = ThinkFilter.hold(this.buf, '<think>');
        out += this.buf.slice(0, this.buf.length - keep); this.buf = this.buf.slice(this.buf.length - keep); return out;
      }
      const i = this.buf.indexOf('</think>');
      if (i >= 0) { this.buf = this.buf.slice(i + 8); this.inside = false; continue; }
      this.buf = this.buf.slice(this.buf.length - ThinkFilter.hold(this.buf, '</think>')); return out;
    }
  }
  end() { const rest = this.inside ? '' : this.buf; this.buf = ''; this.inside = false; return rest; }
}
// A 429 or a rate-limit message from the provider (Cloudflare lists about 20 requests a minute per account for some paid models).
const isRateLimit = e => [e?.status, e?.code, e?.cause?.status].includes(429) || /\b429\b|rate.?limit|too many requests/i.test(String(e?.message || ''));
const rateLimited = () => Object.assign(new Error('The talker is rate limited.'), { name: 'rate_limited', code: 429 });
const cooldowns = new WeakMap(); // env.AI binding -> time before which the talker is not called again (the limit is per account)

export function workersAI(env) {
  const bytesOf = async r => r instanceof Uint8Array ? r : r instanceof ArrayBuffer ? new Uint8Array(r)
    : r instanceof ReadableStream || r instanceof Response ? new Uint8Array(await new Response(r.body ?? r).arrayBuffer())
    : r?.audio ? Uint8Array.from(atob(r.audio), c => c.charCodeAt(0)) : new Uint8Array(0);
  // The Workers AI speech call, shared by synthesize and synthesizeStream (a ReadableStream of linear16 PCM at 24 kHz).
  const speechRun = (text, speaker, lang) => { const es = lang === 'es'; return env.AI.run(es ? (env.TTS_MODEL_ES || '@cf/deepgram/aura-2-es') : env.TTS_MODEL, { text, speaker: es ? (VOICE_ALLOWLIST.es.includes(speaker) ? speaker : env.TTS_VOICE_ES || 'celeste') : speaker === 'atlas' ? env.TTS_VOICE : speaker, encoding: 'linear16', container: 'none', sample_rate: 24000 }); };
  return {
    // Automatic language detection (Nova-3 "multi"): returns the text and the utterance's language.
    async transcribe(pcm) {
      assertAiOn(env);
      const r = await env.AI.run(env.STT_MODEL, { audio: { body: new Blob([wav(pcm)]).stream(), contentType: 'audio/wav' }, smart_format: true, punctuate: true, language: env.STT_LANGUAGE || 'multi' });
      return { text: r?.results?.channels?.[0]?.alternatives?.[0]?.transcript || '', language: detectedLanguage(r) };
    },
    // Semantic end-of-turn (Pipecat smart-turn v2): has the consultant finished, or only paused? Last 8 s at 16 kHz.
    // Sent as a base64 WAV string: the binding rejects the streamed {body, contentType} form for this model (AiError).
    async turnComplete(pcm) {
      assertAiOn(env);
      const tail = pcm.length > 8 * 48000 ? pcm.subarray(pcm.length - 8 * 48000) : pcm, bytes = wav(to16k(tail), 16000);
      let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      const r = await env.AI.run(env.TURN_MODEL || '@cf/pipecat-ai/smart-turn-v2', { audio: btoa(bin) });
      // No boolean verdict is no verdict (the session logs it as NoVerdict and uses the silence rule), never "unfinished".
      return typeof r?.is_complete === 'boolean' ? { complete: r.is_complete, probability: Number(r.probability) || 0 } : null;
    },
    // ATL-73 (sandbox only): Deepgram Flux turn detection and transcription over a socket from the binding. The caller sends 16 kHz linear16 PCM and
    // gets the JSON turn events (Update, StartOfTurn, EagerEndOfTurn, TurnResumed, EndOfTurn). A malformed frame is dropped; no transcript is logged.
    async openFlux({ eotThreshold, eotTimeoutMs } = {}) {
      assertAiOn(env);
      const input = { encoding: 'linear16', sample_rate: '16000' };
      if (Number.isFinite(eotThreshold)) input.eot_threshold = eotThreshold;
      if (Number.isFinite(eotTimeoutMs)) input.eot_timeout_ms = eotTimeoutMs;
      const res = await env.AI.run('@cf/deepgram/flux', input, { websocket: true });
      const ws = res?.webSocket;
      if (!ws) throw new Error('flux: the binding returned no socket');
      let onEvent = null, onClose = null, closed = false;
      const gone = reason => { if (closed) return; closed = true; try { onClose?.(reason); } catch { /* a host bug never breaks the adapter */ } };
      ws.addEventListener('message', ev => {
        if (closed || typeof ev?.data !== 'string') return;
        let e; try { e = JSON.parse(ev.data); } catch { return; }
        if (e && typeof e === 'object' && !Array.isArray(e)) { try { onEvent?.(e); } catch { /* ditto */ } }
      });
      ws.addEventListener('error', () => gone('error'));
      ws.addEventListener('close', () => gone('closed'));
      ws.accept?.();
      return {
        send(pcm16k) { if (!closed) { try { ws.send(pcm16k); } catch { gone('error'); } } },
        close() { if (closed) return; closed = true; try { ws.close(1000, 'done'); } catch { /* already closed */ } },
        onEvent(fn) { onEvent = fn; },
        onClose(fn) { onClose = fn; },
      };
    },
    speaks(lang) { return NATIVE_VOICES.includes(lang) || (!!env.ELEVENLABS_API_KEY && !!normalize(lang)); },
    // signal: aborting it rejects the call (a hung provider); the Session aborts it after its timeout.
    async synthesize(text, speaker = 'atlas', lang = 'en', { signal } = {}) { // 'atlas' = the configured voice; the browser never sees its real name
      assertAiOn(env);
      const work = (async () => {
        if (lang !== 'en' && lang !== 'es' && env.ELEVENLABS_API_KEY) return elevenLabs(env, text, lang, signal);
        const pcm = await bytesOf(await speechRun(text, speaker, lang));
        return pcm.length % 2 ? pcm.subarray(0, pcm.length - 1) : pcm;
      })();
      return abortable(work, signal);
    },
    // ATL-71: the same synthesis, handed over as it arrives (whole 16-bit samples per chunk; an odd byte rides with the next chunk and a
    // final odd byte is dropped, as in synthesize). Aborting the signal rejects the read in progress and cancels the provider stream.
    // ElevenLabs and any answer that is not a stream come as one whole chunk (no streaming there).
    async *synthesizeStream(text, speaker = 'atlas', lang = 'en', { signal } = {}) {
      assertAiOn(env);
      if (lang !== 'en' && lang !== 'es' && env.ELEVENLABS_API_KEY) { const pcm = await abortable(elevenLabs(env, text, lang, signal), signal); if (pcm.length) yield pcm; return; }
      const r = await abortable(Promise.resolve(speechRun(text, speaker, lang)), signal, late => { (late instanceof ReadableStream ? late : late?.body)?.cancel?.().catch(() => {}); });
      const body = r instanceof ReadableStream ? r : r instanceof Response ? r.body : null;
      if (!body) { const pcm = await bytesOf(r), whole = pcm.length % 2 ? pcm.subarray(0, pcm.length - 1) : pcm; if (whole.length) yield whole; return; }
      const reader = body.getReader(); let carry = -1, finished = false;
      try {
        for (;;) {
          const { done, value } = await abortable(reader.read(), signal);
          if (done) { finished = true; return; } // a carried odd byte is dropped
          let chunk = value instanceof Uint8Array ? value : ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array(value); // any typed view keeps its bytes
          if (carry >= 0) { const joined = new Uint8Array(chunk.length + 1); joined[0] = carry; joined.set(chunk, 1); chunk = joined; carry = -1; }
          if (chunk.length % 2) { carry = chunk[chunk.length - 1]; chunk = chunk.subarray(0, chunk.length - 1); }
          if (chunk.length) yield chunk;
        }
      } finally { if (!finished) reader.cancel().catch(() => {}); }
    },
    // Session affinity keeps one interview on the same model instance, so the cached prompt prefix is reused.
    // signal: aborting it cancels a read that is hung. onFinish(reason): the talker's finish_reason, when the stream has one.
    async *chatStream(messages, { affinity, signal, onFinish, talker } = {}) {
      assertAiOn(env);
      // ATL-64: a stored interaction version may name the model and its options, but only allowlisted, non-sandbox values count (productionTalker);
      // anything else keeps the environment model and the defaults below.
      const pick = talker?.sandbox === true ? sandboxTalker(talker) : productionTalker(talker), model = pick?.model || env.TALKER_MODEL; // ATL-68: a sandbox session may name a sandbox-only model
      // The call itself can hang before it returns the stream: race it against the signal, and cancel a stream that arrives late.
      const options = { ...(affinity ? { extraHeaders: { 'x-session-affinity': affinity } } : {}), ...(signal ? { signal } : {}) };
      // After a rate limit the Session's one retry must not hammer the provider: wait out what is left of a short backoff first.
      const wait = (cooldowns.get(env.AI) || 0) - Date.now();
      if (wait > 0) {
        let timer; await abortable(new Promise(r => { timer = setTimeout(r, wait); }), signal).finally(() => clearTimeout(timer));
      }
      let stream;
      try {
        stream = await abortable(Promise.resolve(env.AI.run(model, { messages, stream: true, max_tokens: pick?.maxTokens ?? 300, temperature: pick?.temperature ?? 0.7, ...talkerOptions(model) }, Object.keys(options).length ? options : undefined)), signal, s => { s?.cancel?.().catch?.(() => {}); });
      } catch (e) {
        if (e?.name !== 'AbortError' && isRateLimit(e)) { if (env.AI && typeof env.AI === 'object') cooldowns.set(env.AI, Date.now() + (Number(env.TALKER_RATE_BACKOFF_MS) || 1500)); throw rateLimited(); } // typed; the provider's text stays out
        throw e;
      }
      const think = isReasoningTalker(model) ? new ThinkFilter() : null;
      const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
      const stop = () => { reader.cancel().catch(() => {}); };
      if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
      let buffer = '', finished = false;
      // One SSE line: the text delta, if any. Returns false at [DONE].
      const parse = function* (line) {
        if (!line.startsWith('data:')) return;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') { finished = true; return; }
        try {
          const j = JSON.parse(payload), reason = j.choices?.[0]?.finish_reason ?? j.finish_reason, d = j.response ?? j.choices?.[0]?.delta?.content;
          if (typeof reason === 'string' && reason) onFinish?.(reason);
          if (typeof d === 'string' && d) { const t = think ? think.push(d) : d; if (t) yield t; } // reasoning/reasoning_content/thinking fields are never read
        } catch { /* keep-alive or partial */ }
      };
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) { // a last line with no trailing newline still counts
            for (const d of parse(buffer.trim())) yield d;
            if (think) { const rest = think.end(); if (rest) yield rest; }
            return;
          }
          buffer = (buffer + value).replace(/\r\n|\r/g, '\n'); // SSE allows CRLF and a bare CR as the line end
          let cut;
          while ((cut = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, cut).trim(); buffer = buffer.slice(cut + 1);
            for (const d of parse(line)) yield d;
            if (finished) { if (think) { const rest = think.end(); if (rest) yield rest; } return; }
          }
        }
      } finally {
        signal?.removeEventListener('abort', stop);
        stop(); // abandoned (or finished): never leave the inference stream open
      }
    },
    async complete(messages, maxTokens = 2500) {
      assertAiOn(env);
      return responseText(await runReasoning(env, { messages, temperature: 0.1, max_tokens: maxTokens }));
    },
    async embed(text) {
      assertAiOn(env);
      const r = await env.AI.run(env.EMBED_MODEL || '@cf/baai/bge-m3', { text: [String(text).slice(0, 8000)] });
      const v = r?.data?.[0];
      return Array.isArray(v) && v.length ? v : null;
    },
    async report(messages) {
      assertAiOn(env);
      return responseText(await runReasoning(env, { messages, temperature: 0.2, max_tokens: 3000 }));
    },
    async analyst(messages) {
      assertAiOn(env);
      return responseToolCalls(await runReasoning(env, { messages, tools: CHAT_TOOLS, tool_choice: 'auto', temperature: 0, max_tokens: 1500 }));
    },
  };
}
