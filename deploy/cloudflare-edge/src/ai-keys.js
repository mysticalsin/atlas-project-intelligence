// ATL-130 part 1: the admin AI provider key vault (handoff/decisions/ATL-130-admin-ai-providers.md, "Key vault contract").
// An admin of the operator tenant enters an OpenAI or Google API key; the Worker encrypts it (AES-GCM 256, key from HKDF-SHA256 over
// AI_KEYS_SECRET, a fresh 12-byte IV per write, AAD `${tenant}|${provider}`) and the operator tenant's LibraryStore keeps the ciphertext
// in `ai_keys`, reached only through the system word `ai-keys`. The key is never returned, logged or written to an audit row: answers
// and audit rows carry last4 at most. providerKey() resolves the key a sandbox provider call uses: the admin key when set and
// decryptable, else the env secret (OPENAI_API_KEY, GEMINI_API_KEY), else none. OpenAI and Google stay sandbox only: nothing here
// changes the processor rule or the requireSandbox gate of voice-providers.js and s2s-engines.js.
import { TENANT_ID, tenantEnforced } from './authz.js';
import { libraryStub } from './library-stub.js';
import { secEvent } from './security-log.js';
import { boundedText } from './bounded.js';
import { aiOff, AI_OFF_MESSAGE } from './kill-switches.js';
import { ENGINES, OPENAI } from './s2s-engines.js';
import { fail, obj } from './util.js';

const enc = new TextEncoder(), dec = new TextDecoder();
const lc = v => String(v ?? '').trim().toLowerCase();
export const READY = true; // the features.js readiness flag of the system word
export const TEST_TIMEOUT_MS = 5000;
export const SECRET_MIN = 32;

// The two providers an admin can key. ElevenLabs stays an env secret (it is the production route). `test` is one cheap authenticated read.
export const PROVIDERS = Object.freeze({
  openai: Object.freeze({ label: 'OpenAI', secret: 'OPENAI_API_KEY', prefix: 'sk-',
    test: Object.freeze({ url: 'https://api.openai.com/v1/models', headers: key => ({ Authorization: 'Bearer ' + key }) }) }), // UNVERIFIED for Live entitlement
  google: Object.freeze({ label: 'Google', secret: 'GEMINI_API_KEY', prefix: '',
    test: Object.freeze({ url: 'https://generativelanguage.googleapis.com/v1beta/models', headers: key => ({ 'x-goog-api-key': key }) }) }),
});
const known = id => typeof id === 'string' && Object.hasOwn(PROVIDERS, id);

// GPT-Live 1.1 (decision note, verified 2026-12-10). Its voice list is UNVERIFIED: the Realtime voices stand in (default marin) until the
// engine that speaks the Live protocol defines its own. Added only while s2s-engines.js has no 'openai-live' entry of its own.
const LIVE = Object.freeze({ id: 'openai-live', processor: 'openai', label: 'GPT-Live 1.1', models: Object.freeze(['gpt-live-1.1']), voices: OPENAI.voices });
const LABELS = Object.freeze({ 'openai-live': LIVE.label, 'openai-realtime': 'OpenAI Realtime', 'gemini-live': 'Gemini Live' });
export function engineCatalogue(provider, approved = []) {
  const list = Object.entries(ENGINES).filter(([, e]) => e.processor === provider).map(([id, e]) => ({ id, label: LABELS[id] || id, models: [...e.spec.models], voices: [...e.spec.voices] }));
  if (provider === LIVE.processor && !Object.hasOwn(ENGINES, LIVE.id)) list.unshift({ id: LIVE.id, label: LIVE.label, models: [...LIVE.models], voices: [...LIVE.voices] });
  const status = approved.includes(provider) ? 'approved' : 'sandbox';
  return list.map(e => ({ ...e, status }));
}

// AI_PROCESSORS_APPROVED: a comma list the operator sets only after a signed processor decision. Known providers only, lower case, once each.
export function processorsApproved(env) {
  return [...new Set(String(env?.AI_PROCESSORS_APPROVED ?? '').split(',').map(lc).filter(known))];
}
export function vaultStatus(env) {
  const s = env?.AI_KEYS_SECRET;
  return typeof s === 'string' && s.length >= SECRET_MIN ? { status: 'on', needs: [] } : { status: 'BLOCKED_EXTERNAL', needs: ['AI_KEYS_SECRET'] };
}
// Printable ASCII without whitespace, 20 to 512 characters; an OpenAI key starts with sk-.
export function validKey(provider, key) {
  if (!known(provider) || typeof key !== 'string' || !/^[\x21-\x7e]{20,512}$/.test(key)) return false;
  return key.startsWith(PROVIDERS[provider].prefix);
}
// The vault lives in the operator tenant (ATLAS_SYSTEM_TENANT). The no-Entra local sandbox keeps its one blank tenant.
export function storeTenant(env) { return tenantEnforced(env) ? lc(env?.ATLAS_SYSTEM_TENANT) : ''; }
// The restore and migration rule (ATL-112): an admin of the operator tenant; no operator configured means nobody; the local sandbox is allowed.
export function vaultOperator(env, tenant) {
  if (!tenantEnforced(env)) return true;
  const op = lc(env?.ATLAS_SYSTEM_TENANT);
  return TENANT_ID.test(op) && lc(tenant) === op;
}

// ---- crypto ------------------------------------------------------------------------------------------------------------------
const b64u = bytes => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
async function aesKey(secret, provider) {
  const base = await crypto.subtle.importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode('atlas-ai-keys-v1'), info: enc.encode('provider:' + provider) },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
export async function encryptKey(secret, tenant, provider, key) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(`${tenant}|${provider}`) }, await aesKey(secret, provider), enc.encode(key));
  return { ct: b64u(new Uint8Array(ct)), iv: b64u(iv) };
}
// null on any failure (wrong or missing secret, another tenant or provider, a damaged row): never a throw, never a partial value.
export async function decryptKey(secret, tenant, provider, row) {
  try {
    if (typeof secret !== 'string' || secret.length < SECRET_MIN || !known(provider) || typeof row?.ct !== 'string' || typeof row?.iv !== 'string' || !row.ct) return null;
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64u(row.iv), additionalData: enc.encode(`${tenant}|${provider}`) }, await aesKey(secret, provider), unb64u(row.ct));
    return dec.decode(pt) || null;
  } catch { return null; }
}

// ---- the store (Worker side): one system call to the operator tenant's LibraryStore ----------------------------------------------
async function storeCall(env, method, sub = '', body) {
  if (!env?.LIBRARY) return { ok: false, status: 503, body: {} };
  const tenant = storeTenant(env);
  try {
    const res = await libraryStub(env, tenant).fetch(new Request('https://atlas.internal/api/library/ai-keys' + sub, { method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', 'x-atlas-user': 'ai-keys', 'x-atlas-role': 'system', 'x-atlas-email': '', 'x-atlas-idp': 'e30', 'x-atlas-tenant': tenant, 'x-atlas-tenant-enforced': tenantEnforced(env) ? '1' : '0' } }));
    let j = {}; try { j = await res.json(); } catch { j = {}; }
    return { ok: res.ok, status: res.status, body: j };
  } catch { return { ok: false, status: 503, body: {} }; } // a routing refusal or an unreachable object
}
// The stored rows (no key material is decrypted here). [] when nothing can be stored (no LIBRARY binding); null when the store did not answer.
export async function readRows(env) {
  if (!env?.LIBRARY) return [];
  const r = await storeCall(env, 'GET');
  return r.ok && Array.isArray(r.body.items) ? r.body.items : null;
}

// providerKey(env, provider, ctx) -> { key, source: 'admin' | 'env' | 'none' }. ctx.rows: rows already read (else one store read);
// ctx.log(reason): where AI_KEYS:DECRYPT_FAILED goes (default: one security-log line). An admin key that does not decrypt (rotated
// AI_KEYS_SECRET) counts as absent. A store that does not answer also falls back to the env secret.
export async function providerKey(env, provider, ctx = {}) {
  if (!known(provider)) return { key: null, source: 'none' };
  const rows = Array.isArray(ctx.rows) ? ctx.rows : await readRows(env);
  const row = (rows || []).find(r => r?.provider === provider);
  if (row?.ct) {
    const key = await decryptKey(env?.AI_KEYS_SECRET, storeTenant(env), provider, row);
    if (key) return { key, source: 'admin' };
    if (typeof ctx.log === 'function') ctx.log('AI_KEYS:DECRYPT_FAILED');
    else await secEvent(env, 'internal_error', { reason: 'AI_KEYS:DECRYPT_FAILED' });
  }
  const k = env?.[PROVIDERS[provider].secret];
  return typeof k === 'string' && k.trim() ? { key: k.trim(), source: 'env' } : { key: null, source: 'none' };
}

// One authenticated read: no redirect is followed, the body is never read, the answer is a code. `timeoutMs` holds even when the
// fetch ignores its signal.
export async function probeProvider(provider, key, { fetch: fetcher = globalThis.fetch, timeoutMs = TEST_TIMEOUT_MS } = {}) {
  const t = PROVIDERS[provider].test, ctl = new AbortController(), t0 = Date.now();
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(() => { ctl.abort(); resolve(null); }, timeoutMs); });
  try {
    const res = await Promise.race([fetcher(t.url, { method: 'GET', headers: t.headers(key), redirect: 'manual', signal: ctl.signal }), late]);
    if (!res) return { ok: false, code: 'upstream' };
    try { await res.body?.cancel(); } catch { /* nothing to release */ }
    if (res.status >= 200 && res.status < 300 && res.type !== 'opaqueredirect') return { ok: true, ms: Date.now() - t0 };
    if (res.status === 401 || res.status === 403) return { ok: false, code: 'auth' };
    if (res.status === 429) return { ok: false, code: 'rate_limited' };
    return { ok: false, code: 'upstream' };
  } catch { return { ok: false, code: 'upstream' }; }
  finally { clearTimeout(timer); }
}

// ATL-130 live showcase: fleet-wide single use of a live ticket (ai-live.js deps.consume). One row per used ticket nonce in the operator store.
// true: fresh (now used); false: already used or expired; a throw: the store did not answer (the caller refuses: fail closed).
export async function useLiveTicket(env, id, exp) {
  if (!env?.LIBRARY) throw new Error('unavailable');
  const r = await storeCall(env, 'POST', '/ticket-use', { id, exp });
  if (r.ok && r.body?.used === true) return true;
  if (r.status === 409) return false;
  throw new Error('unavailable');
}

// ---- the routes (Worker) ----------------------------------------------------------------------------------------------------
// app.js hands over the verified role and tenant, the pseudonymous subject key, its Origin+CSRF guard, the ai-keys budget and a JSON
// responder (no-store). Order: shape 404, admin 403, operator tenant 403, Origin+CSRF 403 on writes, provider 404, then the action.
const BASE = '/api/admin/ai/providers';
export async function aiProviderRoutes(request, { env, url, role, tenant, subjectKey, slog, sessionGuard, spend, respond }) {
  const rest = url.pathname.slice(BASE.length).replace(/\/$/, ''), m = /^\/([^/]+)\/(key|test)$/.exec(rest), method = request.method;
  const action = !rest && method === 'GET' ? 'list' : m && m[2] === 'key' && (method === 'PUT' || method === 'DELETE') ? method.toLowerCase() : m && m[2] === 'test' && method === 'POST' ? 'test' : null;
  if (!action) return respond({ error: 'Not found.' }, 404);
  if (role !== 'admin') { slog.log('access_denied', 'FORBIDDEN', 403); return respond({ error: 'AI providers are only for a verified admin.' }, 403); }
  if (!vaultOperator(env, tenant)) { slog.log('access_denied', 'AI_KEYS_SCOPE', 403); return respond({ error: 'AI provider keys are managed by an admin of the operator tenant only.', code: 'AI_KEYS_SCOPE' }, 403); }
  if (action !== 'list') { const refused = sessionGuard(); if (refused) return refused; }
  const provider = m?.[1];
  if (action !== 'list' && !known(provider)) return respond({ error: 'Not found.' }, 404);
  const log = reason => slog.log('internal_error', reason, 200);

  if (action === 'list') {
    const items = await readRows(env);
    if (!items) return respond({ error: 'The key vault could not be read. Try again shortly.', code: 'AI_KEYS_STORE' }, 503);
    const approved = processorsApproved(env);
    const providers = [];
    for (const [id, p] of Object.entries(PROVIDERS)) {
      const row = items.find(r => r?.provider === id) || null, admin = !!row?.ct, resolved = await providerKey(env, id, { rows: items, log });
      const tested = Number.isFinite(row?.tested_at) && row.tested_at > 0;
      providers.push({ id, label: p.label, keySource: admin ? 'admin' : resolved.source, usable: admin ? resolved.source === 'admin' : resolved.source === 'env',
        last4: admin ? row.last4 : null, setAt: admin ? row.set_at : null, testedAt: tested ? row.tested_at : null, testOk: tested ? row.test_ok === 1 : null,
        testCode: tested && row.test_code ? row.test_code : null, engines: engineCatalogue(id, approved) });
    }
    return respond({ vault: vaultStatus(env), processorsApproved: approved, providers });
  }
  if (action === 'put') {
    const vault = vaultStatus(env);
    if (vault.status !== 'on') return respond({ error: 'The key vault needs AI_KEYS_SECRET (at least 32 characters). Nothing was saved.', ...vault }, 503);
    if (!env.LIBRARY) return respond({ error: 'The key vault is not configured on this deployment. Nothing was saved.', code: 'AI_KEYS_STORE' }, 503);
    const raw = await boundedText(request, 2048);
    if (raw == null) return respond({ error: 'Request too large.' }, 413);
    let key; try { key = obj(JSON.parse(raw)).key; } catch { key = undefined; }
    if (!validKey(provider, key)) return respond({ error: 'That is not a valid API key for this provider. Nothing was saved.', code: 'bad_key' }, 400);
    const limited = await spend(); if (limited) return limited;
    const sealed = await encryptKey(env.AI_KEYS_SECRET, storeTenant(env), provider, key), last4 = key.slice(-4);
    const r = await storeCall(env, 'POST', `/${provider}/set`, { ...sealed, last4, by: subjectKey });
    if (!r.ok) { log('AI_KEYS:STORE_FAILED'); return respond({ error: 'The key could not be saved. Nothing was changed.', code: 'AI_KEYS_STORE' }, 503); }
    slog.log('audit_ai_keys', 'AI_KEY_SET', 200, { ref: 'ai:' + provider });
    return respond({ ok: true, last4 });
  }
  if (action === 'delete') {
    if (!env.LIBRARY) return respond({ error: 'The key vault is not configured on this deployment.', code: 'AI_KEYS_STORE' }, 503);
    const limited = await spend(); if (limited) return limited;
    const r = await storeCall(env, 'POST', `/${provider}/delete`, { by: subjectKey });
    if (!r.ok) { log('AI_KEYS:STORE_FAILED'); return respond({ error: 'The key could not be removed. Nothing was changed.', code: 'AI_KEYS_STORE' }, 503); }
    slog.log('audit_ai_keys', 'AI_KEY_REMOVED', 200, { ref: 'ai:' + provider });
    return respond({ ok: true });
  }
  // test
  if (aiOff(env)) return respond({ error: AI_OFF_MESSAGE, code: 'AI_OFF' }, 503);
  const items = await readRows(env);
  const resolved = await providerKey(env, provider, { rows: items || [], log });
  if (!resolved.key) return respond({ ok: false, code: 'not_configured' });
  const limited = await spend(); if (limited) return limited;
  const out = await probeProvider(provider, resolved.key);
  const rec = await storeCall(env, 'POST', `/${provider}/tested`, { ok: out.ok, code: out.ok ? '' : out.code, source: resolved.source, by: subjectKey });
  if (!rec.ok) log('AI_KEYS:TEST_NOT_RECORDED');
  slog.log('audit_ai_keys', out.ok ? 'AI_KEY_TEST_OK' : 'AI_KEY_TEST_FAILED', 200, { ref: 'ai:' + provider });
  return respond({ ...out, source: resolved.source }); // which key was tested: an unreadable admin key falls back to the env key
}

// ---- the store (LibraryStore side): system word `ai-keys` ---------------------------------------------------------------------
// Reached only with role system (features.js SYSTEM_WORDS; the Worker overwrites the role of every person's request), and only for the
// operator tenant. GET lists this tenant's rows (ciphertext for the Worker to decrypt; never a plaintext key). POST <provider>/set |
// delete | tested writes one row change and one hash-chained audit row naming the provider (and last4 for set), never the key.
const DDL = 'CREATE TABLE IF NOT EXISTS ai_keys (tenant TEXT NOT NULL, provider TEXT NOT NULL, ct TEXT, iv TEXT, last4 TEXT, set_by TEXT, set_at INTEGER, tested_at INTEGER, test_ok INTEGER, test_code TEXT, PRIMARY KEY (tenant, provider))';
// Used live ticket nonces (random, no person, no content) until their expiry; purged on the next use. A housekeeping table, not audited.
const TICKETS_DDL = 'CREATE TABLE IF NOT EXISTS ai_live_tickets (id TEXT PRIMARY KEY, exp INTEGER NOT NULL)';
export const TICKET_USE_MAX_MS = 10 * 60 * 1000; // a ticket lives 60 s; an expiry further out than this is refused
// swarm/once: a used nonce is kept this long after its expiry before the sweep may drop it. The sweep runs on this object's clock, which can
// differ from the Worker's (and from the next machine's, when the object moves): swept the moment this clock passed the expiry, a spent ticket
// that the Worker still sees as unexpired could be accepted again by an object whose clock runs behind. Any skew under this margin is covered.
export const TICKET_SWEEP_GRACE_MS = 10 * 60 * 1000;
const CODES = ['', 'auth', 'rate_limited', 'upstream'], SOURCES = ['admin', 'env'];
const ensured = new WeakSet();
export function ensure(lib) {
  if (ensured.has(lib)) return;
  lib.schema(() => { lib.exec(DDL); lib.exec(TICKETS_DDL); });
  ensured.add(lib);
}
export async function store({ lib, user, method, parts, body, env }) {
  if (user?.role !== 'system') throw fail(404, 'Not found.');
  const tenant = lc(user.tenant);
  if (user.tenantEnforced === true && (!TENANT_ID.test(tenant) || tenant !== lc(env?.ATLAS_SYSTEM_TENANT))) throw fail(403, 'The AI key vault is kept in the operator tenant only.');
  ensure(lib);
  if (method === 'GET' && parts.length === 1) {
    return { body: { items: lib.rows('SELECT provider, ct, iv, last4, set_at, tested_at, test_ok, test_code FROM ai_keys WHERE tenant = ? ORDER BY provider', tenant) } };
  }
  const [, provider, action] = parts, b = obj(body);
  if (method === 'POST' && parts.length === 2 && parts[1] === 'ticket-use') {
    const id = typeof b.id === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(b.id) ? b.id : '', exp = Number.isSafeInteger(b.exp) ? b.exp : 0;
    const now = Date.parse(lib.now()) || Date.now();
    if (!id || !exp || exp > now + TICKET_USE_MAX_MS) throw fail(400, 'A ticket use needs the ticket nonce and its near expiry.');
    if (exp <= now || lib.rows('SELECT 1 AS x FROM ai_live_tickets WHERE id = ?', id).length) throw fail(409, 'This ticket was already used or has expired.');
    lib.housekeeping('ai-live-tickets', () => {
      lib.exec('DELETE FROM ai_live_tickets WHERE exp <= ?', now - TICKET_SWEEP_GRACE_MS);
      lib.exec('INSERT INTO ai_live_tickets (id, exp) VALUES (?, ?)', id, exp);
    });
    return { body: { used: true } };
  }
  if (method !== 'POST' || parts.length !== 3 || !known(provider)) throw fail(404, 'Not found.');
  const by = typeof b.by === 'string' && /^[0-9a-f]{16,64}$/.test(b.by) ? b.by : '';
  if (!by) throw fail(400, 'A vault change needs the pseudonymous subject key of the admin.');
  const at = Date.parse(lib.now()) || Date.now();
  const existing = () => lib.rows('SELECT provider FROM ai_keys WHERE tenant = ? AND provider = ?', tenant, provider).length > 0;
  if (action === 'set') {
    const ct = typeof b.ct === 'string' && /^[A-Za-z0-9_-]{16,1024}$/.test(b.ct) ? b.ct : '', iv = typeof b.iv === 'string' && /^[A-Za-z0-9_-]{16}$/.test(b.iv) ? b.iv : '';
    const last4 = typeof b.last4 === 'string' && /^[\x21-\x7e]{4}$/.test(b.last4) ? b.last4 : '';
    if (!ct || !iv || !last4) throw fail(400, 'A key record needs the ciphertext, the IV and last4.');
    lib.recorded(() => {
      lib.exec('INSERT OR REPLACE INTO ai_keys (tenant, provider, ct, iv, last4, set_by, set_at, tested_at, test_ok, test_code) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)', tenant, provider, ct, iv, last4, by, at);
      lib.log('ai-keys', by, 'ai key set', `provider ${provider}; last4 ${last4}`);
    });
    return { body: { stored: true, at } };
  }
  if (action === 'delete') {
    const had = existing();
    lib.recorded(() => {
      if (had) lib.exec('DELETE FROM ai_keys WHERE tenant = ? AND provider = ?', tenant, provider);
      lib.log('ai-keys', by, 'ai key removed', `provider ${provider}`);
    });
    return { body: { removed: had } };
  }
  if (action === 'tested') {
    const ok = b.ok === true, code = ok ? '' : (CODES.includes(b.code) && b.code ? b.code : 'upstream'), source = SOURCES.includes(b.source) ? b.source : 'env';
    lib.recorded(() => {
      // The result belongs to the key that was tested: an env-key test is not attached to an admin row (whose key could not be read).
      const row = lib.rows('SELECT ct FROM ai_keys WHERE tenant = ? AND provider = ?', tenant, provider)[0];
      if (row && row.ct && source === 'env') { /* audited below, not shown on the admin row */ }
      else if (row) lib.exec('UPDATE ai_keys SET tested_at = ?, test_ok = ?, test_code = ? WHERE tenant = ? AND provider = ?', at, ok ? 1 : 0, code, tenant, provider);
      else lib.exec("INSERT INTO ai_keys (tenant, provider, ct, iv, last4, set_by, set_at, tested_at, test_ok, test_code) VALUES (?, ?, '', '', '', '', NULL, ?, ?, ?)", tenant, provider, at, ok ? 1 : 0, code);
      lib.log('ai-keys', by, 'ai key tested', `provider ${provider}; source ${source}; ${ok ? 'ok' : code}`);
    });
    return { body: { recorded: true, at } };
  }
  throw fail(404, 'Not found.');
}

// ---- data subject rights (subject-rights.js): an admin's own rows -------------------------------------------------------------
// set_by is the admin's pseudonymous subject key (the same HMAC the Worker forwards as x-atlas-subj). The export lists provider and set time;
// last4 is not about the person and is left out. Erasure clears set_by on those rows; the key stays (it is the deployment's), and the
// hash-chained audit rows are not rewritten. Both run inside the caller's export or erasure, in the tenant the Worker verified.
const keysTable = lib => lib.rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ai_keys'").length > 0;
const subjOk = subj => typeof subj === 'string' && /^[0-9a-f]{16,64}$/.test(subj);
export function aiKeysSetBy(lib, tenant, subj) {
  if (!subjOk(subj) || !keysTable(lib)) return [];
  return lib.rows("SELECT provider, set_at FROM ai_keys WHERE lower(COALESCE(tenant, '')) = ? AND set_by = ? ORDER BY provider", lc(tenant), subj)
    .map(r => ({ provider: r.provider, setAt: r.set_at }));
}
export function eraseAiKeysSetBy(lib, user, { tenant, subj } = {}) {
  if (!subjOk(subj) || !keysTable(lib)) return 0;
  const where = "lower(COALESCE(tenant, '')) = ? AND set_by = ?";
  const n = Number(lib.rows(`SELECT COUNT(*) AS n FROM ai_keys WHERE ${where}`, lc(tenant), subj)[0].n);
  if (n) lib.exec(`UPDATE ai_keys SET set_by = '' WHERE ${where}`, lc(tenant), subj);
  return n;
}
