// ATL-46: kill switches read from storage. An admin of the operator tenant flips a switch in the admin panel (or PUT /api/admin/switches) and it takes effect on every
// isolate within SWITCH_TTL_MS, with no deploy. Effective = env OR stored (kill-switches.js effectiveEnv): storage only adds containment, so an environment switch that is on
// can never be turned off from here, and a broken store can never remove a switch that was on (fail-static). handoff/decisions/ATL-46-switches.md.
//
// This file: the loader every entry point calls (Worker fetch and scheduled, the Interview and LibraryStore objects, the ai-live poll), then the admin routes, then the
// LibraryStore side (system word `kill-switches`, kept in the operator tenant's store next to the AI key vault and read only by the Worker).
import { TENANT_ID, tenantEnforced, productionDemoConflict } from './authz.js';
import { auditKey } from './audit-chain.js';
import { libraryStub, libraryObjectId, libraryRouting } from './library-stub.js';
import { secEvent } from './security-log.js';
import { SWITCHES, effectiveValue, isOn } from './kill-switches.js';
import { TARGETS } from './egress.js';
import { vaultOperator } from './ai-keys.js';
import { boundedText } from './bounded.js';
import { fail, obj } from './util.js';

const lc = v => String(v ?? '').trim().toLowerCase();
export const SWITCH_TTL_MS = 15000;      // the longest another isolate can lag behind a stored change
export const SWITCH_TIMEOUT_MS = 1000;   // one read of the store is cut off here, so a slow store never stalls a request for long
export const SWITCH_RETRY_MS = 5000;     // after a failed read the next try waits this long (the request path is not slowed on every request)
// The knobs, in one object so a test can inject a clock and short times. Production never changes them.
export const tuning = { ttlMs: SWITCH_TTL_MS, timeoutMs: SWITCH_TIMEOUT_MS, retryMs: SWITCH_RETRY_MS, now: () => Date.now() };

const HEX_SUB = /^[0-9a-f]{12,64}$/, EGRESS_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const FLAGS = ['read_only', 'ai_off', 'external_off', 'inbound_off'];
export const EMPTY_SWITCHES = Object.freeze({ read_only: false, ai_off: false, external_off: false, inbound_off: false, egress_off: Object.freeze([]), blocked_subs: Object.freeze([]) });
const cleanList = (v, ok) => Object.freeze([...new Set((Array.isArray(v) ? v : []).map(lc).filter(x => ok.test(x)))].sort());
// Whatever the store answered, as the one shape the rest of the code reads. Junk is off; lists are lower case, valid, unique, sorted.
export function normalizeSwitches(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return Object.freeze({ ...Object.fromEntries(FLAGS.map(k => [k, r[k] === true])), egress_off: cleanList(r.egress_off, EGRESS_NAME), blocked_subs: cleanList(r.blocked_subs, HEX_SUB) });
}

// ---- the per-isolate cache --------------------------------------------------------------------------------------------------
// One module-level cache per isolate, keyed by a string: the operator tenant that holds the store and the library routing mode. Two env objects with the same configuration
// (a Durable Object's env, a request's env, a spread copy) share one entry, so one isolate makes one read per TTL however many objects it hosts.
// Entry: stored: the last good value; has: a value was ever read or written here; at: when it last settled (success or failure); waitMs: how long that settlement holds;
// inflight: the read in progress, shared by every caller; logged: a failure was already logged; gen: counts local writes, so an older read never overwrites a newer write.
const root = new Map();
let active = root;
// Test seam: a second isolate is a second map. Production never calls these.
export const createIsolate = () => new Map();
export async function inIsolate(iso, fn) { const prev = active; active = iso; try { return await fn(); } finally { active = prev; } }
export function resetSwitchCache() { root.clear(); active.clear(); }
const keyOf = env => {
  const tenant = storeTenant(env);
  if (tenant === null || !env?.LIBRARY) return null;
  try { return tenant + '|' + libraryRouting(env); } catch { return null; }
};
const stateOf = env => {
  const key = keyOf(env);
  if (key === null) return null;
  let c = active.get(key);
  if (!c) active.set(key, c = { stored: EMPTY_SWITCHES, has: false, at: null, inflight: null, logged: false, waitMs: 0, gen: 0 });
  return c;
};
// A deployment that refuses every request anyway (production with no LOG_SALT, or production with a demo identity switch) opens no store for this either.
const misconfigured = env => auditKey(env) == null || !!productionDemoConflict(env);
// Where the operator store lives: the operator tenant's LibraryStore. null: storage cannot be used on this deployment (an enforced deployment with no operator tenant),
// which is the plain env-only case, not a fault.
export function storeTenant(env) {
  if (!tenantEnforced(env)) return '';
  const op = lc(env?.ATLAS_SYSTEM_TENANT);
  return TENANT_ID.test(op) ? op : null;
}
const systemHeaders = (env, tenant) => ({ 'Content-Type': 'application/json', 'x-atlas-user': 'kill-switches', 'x-atlas-role': 'system', 'x-atlas-email': '', 'x-atlas-idp': 'e30', 'x-atlas-tenant': tenant, 'x-atlas-tenant-enforced': tenantEnforced(env) ? '1' : '0' });
// One call to the operator store. { ok, status, body }; a routing refusal or an unreachable object is ok: false, never a throw.
export async function storeCall(env, method, sub = '', body) {
  const tenant = storeTenant(env);
  if (tenant === null || !env?.LIBRARY) return { ok: false, status: 503, body: {} };
  try {
    const res = await libraryStub(env, tenant).fetch(new Request('https://atlas.internal/api/library/kill-switches' + sub, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: systemHeaders(env, tenant) }));
    let j = {}; try { j = await res.json(); } catch { j = null; }
    return { ok: res.ok && j !== null, status: res.status, body: j || {} };
  } catch { return { ok: false, status: 503, body: {} }; }
}
function withTimeout(promise, ms) {
  let timer;
  const cut = new Promise((_, no) => { timer = setTimeout(() => no(new Error('timeout')), ms); });
  return Promise.race([promise, cut]).finally(() => clearTimeout(timer));
}
async function readOnce(env, local) {
  if (typeof local === 'function') return normalizeSwitches(await local());
  const r = await storeCall(env, 'GET');
  if (!r.ok) throw new Error('store ' + r.status);
  const sw = r.body.switches;
  if (!sw || typeof sw !== 'object' || Array.isArray(sw)) throw new Error('store answered without switches'); // an answer with no switches is a failure, never "all off"
  return normalizeSwitches(sw);
}
// One read, shared by every caller. A failure keeps the last good value (fail-static) and logs one line; a read that began before a local write does not overwrite it.
function refresh(env, c, local) {
  const gen = c.gen;
  c.inflight = (async () => {
    try {
      const v = await withTimeout(readOnce(env, local), tuning.timeoutMs);
      if (c.gen === gen) { c.stored = v; c.has = true; }
      c.waitMs = tuning.ttlMs; c.logged = false;
    } catch {
      c.waitMs = tuning.retryMs;
      if (!c.logged) { c.logged = true; try { await secEvent(env, 'internal_error', { reason: 'SWITCH_STORE_UNAVAILABLE', status: 503 }); } catch { /* a log never breaks a request */ } }
    }
    c.at = tuning.now();
    return c.stored;
  })().finally(() => { c.inflight = null; });
  return c.inflight;
}

// The stored switches for this isolate. Inside the TTL: the cache. Past it with a value in hand: that value answers at once and one background read refreshes it (handed to
// waitUntil when the caller has one), so the hot path never waits for the store. Only an isolate with no value yet (cold) waits, bounded by tuning.timeoutMs. Never throws:
// on a failed read the last known value stays, or env only when there is none, and one `SWITCH_STORE_UNAVAILABLE` line is written per isolate.
// `local`: the operator store itself passes a reader of its own table (a store must not call its own stub); that read is in-process, so it waits.
// `wait`: wait for the refresh even when a value is cached (tests).
export async function loadSwitches(env, { local, waitUntil, wait } = {}) {
  const c = stateOf(env);
  if (!c || misconfigured(env)) return EMPTY_SWITCHES;
  if (c.at !== null && tuning.now() - c.at < c.waitMs) return c.stored;
  const blocking = wait === true || !c.has || typeof local === 'function';
  if (c.inflight) return blocking ? c.inflight : c.stored;
  const p = refresh(env, c, local);
  if (blocking) return p;
  if (typeof waitUntil === 'function') { try { waitUntil(p); } catch { /* no execution context */ } }
  return c.stored;
}
// True when the next loadSwitches would read the store (the cache is older than its TTL and no read is running). A long-lived object with no requests of its own (a running
// interview) asks this on each browser frame, so it only starts a background refresh when one is due.
export function switchesStale(env) {
  const c = stateOf(env);
  return !!c && !misconfigured(env) && !c.inflight && (c.at === null || tuning.now() - c.at >= c.waitMs);
}
// An admin write was accepted by this isolate: it sees the new value at once and the cache restarts its TTL from now.
export function rememberSwitches(env, stored) {
  const c = stateOf(env);
  if (!c) return;
  c.stored = normalizeSwitches(stored); c.has = true; c.gen += 1; c.at = tuning.now(); c.waitMs = tuning.ttlMs; c.logged = false;
}

// ---- the effective env ------------------------------------------------------------------------------------------------------
const LIVE = Symbol.for('atlas.liveSwitchEnv'); // on a live env, the env it was made from
// A copy of env whose six switch variables are read from the isolate cache at the moment they are used. Long-lived holders (a Durable Object's this.env, the clients built from
// it, a live voice session) therefore see a stored change as soon as any request on this isolate has refreshed the cache. A spread copy of it is a snapshot.
// An env with no LIBRARY binding has nothing stored and is returned as it is.
export function liveEnv(env) {
  const c = env && !env[LIVE] ? stateOf(env) : null;
  if (!c) return env;
  const out = { ...env };
  for (const [key, name] of Object.entries(SWITCHES)) Object.defineProperty(out, name, { enumerable: true, get: () => effectiveValue(env, key, c.stored) });
  Object.defineProperty(out, LIVE, { value: env });
  return Object.freeze(out);
}
// The entry point's one call: refresh the cache (bounded, never throws) and return the live env to use for the rest of the request.
// The environment as the deployment set it, with no stored value merged in (what the admin view calls `env`).
const rawEnv = env => (env && env[LIVE]) || env;
export async function switchedEnv(env, opts) {
  await loadSwitches(env, opts); // opts.waitUntil: the Worker's ctx.waitUntil, for the background refresh
  return liveEnv(env);
}

// ---- the store (LibraryStore side): system word `kill-switches` --------------------------------------------------------------
// Reached only with role system (features.js SYSTEM_WORDS; the Worker overwrites the role of every person's request) and only for the operator tenant. One row in
// `kill_switches`, the whole JSON value. GET answers the normalised value. POST set { by, patch } merges the named keys into it inside lib.recorded and writes one
// hash-chained audit row per change that names each switch with its old and new value (counts for the lists); the actor is the admin's pseudonymous subject key.
export const READY = true; // the features.js readiness flag of the system word
const DDL = 'CREATE TABLE IF NOT EXISTS kill_switches (tenant TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)';
const ensured = new WeakSet();
export function ensure(lib) {
  if (ensured.has(lib)) return;
  lib.schema(() => lib.exec(DDL));
  ensured.add(lib);
}
// null when nothing was ever stored.
// strict: a corrupt row is a 500 for a read (the loader keeps its last good value), never "all off". The set path passes strict false and merges onto an empty value.
function readRow(lib, tenant, strict = true) {
  const row = lib.rows('SELECT value, updated_at FROM kill_switches WHERE tenant = ?', tenant)[0];
  if (!row) return null;
  let v = null; try { v = JSON.parse(row.value); } catch { v = null; }
  if (strict && (!v || typeof v !== 'object' || Array.isArray(v))) throw fail(500, 'The stored kill switches are unreadable.');
  return { switches: normalizeSwitches(v), updated_at: row.updated_at };
}
// The operator store reading its own table (loadSwitches `local`): the table may not exist yet, which is all off.
function localReader(lib, tenant) {
  return () => {
    if (!lib.rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kill_switches'").length) return EMPTY_SWITCHES;
    return readRow(lib, tenant)?.switches || EMPTY_SWITCHES;
  };
}
// For a LibraryStore object: its own reader when this object IS the operator store (a store must not call its own stub), else undefined (it reads the operator store
// through the stub like everyone else). Object ids compare by their string form; any routing fault means "not the operator store".
export function operatorLocal(ctx, env, lib) {
  try {
    const tenant = storeTenant(env);
    if (tenant === null || !env?.LIBRARY) return undefined;
    return String(libraryObjectId(env, tenant)) === String(ctx?.id) ? localReader(lib, tenant) : undefined;
  } catch { return undefined; }
}
// A patch is strict: only the six known keys, flags are booleans, lists are arrays of valid entries. Anything else is a 400 and nothing is written.
export function validPatch(patch) {
  const p = obj(patch), keys = Object.keys(p);
  if (!keys.length) throw fail(400, 'A switch change needs at least one switch.');
  const out = {};
  for (const k of keys) {
    if (!Object.hasOwn(SWITCHES, k)) throw fail(400, 'Unknown switch: ' + k.slice(0, 40) + '.');
    if (FLAGS.includes(k)) { if (typeof p[k] !== 'boolean') throw fail(400, k + ' must be true or false.'); out[k] = p[k]; continue; }
    if (!Array.isArray(p[k]) || p[k].length > 200 || p[k].some(x => typeof x !== 'string' || !(k === 'blocked_subs' ? HEX_SUB : EGRESS_NAME).test(lc(x)))) throw fail(400, k + ' holds an invalid entry.');
    out[k] = [...new Set(p[k].map(lc))].sort();
  }
  return out;
}
const onOff = v => (v ? 'on' : 'off');
const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
export async function store({ lib, user, method, parts, body, env }) {
  if (user?.role !== 'system') throw fail(404, 'Not found.');
  const tenant = lc(user.tenant);
  if (user.tenantEnforced === true && (!TENANT_ID.test(tenant) || tenant !== lc(env?.ATLAS_SYSTEM_TENANT))) throw fail(403, 'The kill switches are kept in the operator tenant only.');
  ensure(lib);
  if (method === 'GET' && parts.length === 1) {
    const row = readRow(lib, tenant);
    return { body: { switches: row?.switches || EMPTY_SWITCHES, updated_at: row?.updated_at ?? null } };
  }
  if (method !== 'POST' || parts.length !== 2 || parts[1] !== 'set') throw fail(404, 'Not found.');
  const b = obj(body), by = typeof b.by === 'string' && /^[0-9a-f]{16,64}$/.test(b.by) ? b.by : '';
  if (!by) throw fail(400, 'A switch change needs the pseudonymous subject key of the admin.');
  const patch = validPatch(b.patch), prev = readRow(lib, tenant, false);
  // M3: the admin saw this stamp (null: nothing stored yet). A different stamp means another admin saved since, and this write would overwrite their change.
  if (b.expect !== undefined && (b.expect ?? null) !== (prev?.updated_at ?? null)) throw fail(409, 'The switches changed since they were read.');
  const at = Math.max(Date.parse(lib.now()) || Date.now(), (prev?.updated_at ?? 0) + 1); // strictly after the last stamp, so two saves in one millisecond still differ
  let changed = [];
  lib.recorded(() => {
    const old = prev?.switches || EMPTY_SWITCHES, next = { ...old, ...patch };
    changed = Object.keys(patch).filter(k => (FLAGS.includes(k) ? old[k] !== next[k] : !sameList(old[k], next[k])));
    if (!changed.length) return;
    lib.exec('INSERT OR REPLACE INTO kill_switches (tenant, value, updated_at) VALUES (?, ?, ?)', tenant, JSON.stringify(normalizeSwitches(next)), at);
    lib.log('kill-switches', by, 'kill switch changed', changed.map(k => FLAGS.includes(k) ? `${k} ${onOff(old[k])}->${onOff(next[k])}` : `${k} ${old[k].length}->${next[k].length}`).join('; '));
  });
  const now = readRow(lib, tenant, false); // the stamp as stored: unchanged when the save changed nothing
  return { body: { stored: true, changed, at: now?.updated_at ?? null, switches: now?.switches || EMPTY_SWITCHES } };
}

// ---- the admin routes (Worker): GET and PUT /api/admin/switches ---------------------------------------------------------------
// app.js hands over the verified role and tenant, the pseudonymous subject key, its Origin+CSRF guard and a JSON responder (no-store). Order: shape 404, admin 403,
// operator tenant 403, Origin+CSRF 403 on the write, body 413/400, then the store. The route is the one admin write that READ_ONLY does not refuse (app.js), so an
// operator can always turn read-only off again; it is not an AI route either. GET reads the store itself (never the cache) so the panel shows what is stored now.
export const SWITCHES_PATH = '/api/admin/switches';
const BODY_MAX = 32768; // 200 blocked entries of 64 characters, up to 200 outbound names and the stamp, with room to spare
const STOPS = Object.freeze({
  read_only: 'Stops every save and every change for everyone, and every new interview. Reading keeps working.',
  ai_off: 'Stops every model call and every AI provider request. Interviews are refused politely and running live sessions end. Notes can still be read and edited.',
  external_off: 'Stops external confirmers and the confirmation pages. Internal work is not affected.',
  inbound_off: 'Stops the integrations that call ATLAS with a shared secret: triggers, the DNA push and the Teams bot and tab.',
  egress_off: 'Stops the named outbound connections. Nothing is sent to them. Sign-in is never stopped.',
  blocked_subs: 'Locks the listed accounts out of ATLAS entirely. Entries are pseudonymous subject keys from the security log.',
});
// Every name ATLAS_EGRESS_OFF acts on: each outbound target that a switch can stop (not the sign-in targets) and the family names.
export const knownEgress = () => [...new Set(Object.entries(TARGETS).filter(([, t]) => t.group !== 'auth').flatMap(([name, t]) => [name, ...(t.family ? [t.family] : [])]))].sort();
const tokens = v => String(v ?? '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
const HEX_ENTRY = /^[0-9a-f]{12,64}$/;
// Same prefix rule as kill-switches.js blockedSubject: the 16-character log value, the 32-character key and longer entries all match the same account.
const overlaps = (entry, key) => { const k = lc(key), n = Math.min(k.length, entry.length); return !!k && n >= 12 && (k.startsWith(entry) || entry.startsWith(k)); };

function view(env, stored, updatedAt) {
  const base = rawEnv(env), switches = Object.entries(SWITCHES).map(([key, name]) => {
    if (FLAGS.includes(key)) {
      const e = isOn(base?.[name]), s = stored[key] === true;
      return { key, name, kind: 'flag', env: e, stored: s, effective: e || s, source: e && s ? 'both' : e ? 'env' : s ? 'stored' : 'off', locked: e, stops: STOPS[key] };
    }
    const e = [...new Set(tokens(base?.[name]))].sort(), s = [...stored[key]], eff = [...new Set([...e, ...s])].sort();
    return { key, name, kind: 'list', env: e, stored: s, effective: eff, source: e.length && s.length ? 'both' : e.length ? 'env' : s.length ? 'stored' : 'off', locked: false, stops: STOPS[key],
      ...(key === 'egress_off' ? { known: knownEgress() } : {}) };
  });
  return { switches, updatedAt, ttlSeconds: Math.round(tuning.ttlMs / 1000) };
}
const reject = (status, code, error, extra) => ({ status, body: { error, code, ...extra } });
// The body as a strict patch, or a refusal. Nothing is stored for a refused body.
function checkBody(raw, subjectKey) {
  let b; try { b = JSON.parse(raw); } catch { b = null; }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return reject(400, 'bad_request', 'Send the switches to change as a JSON object. Nothing was changed.');
  // M3: the stamp the admin saw (GET updatedAt, null when nothing was stored). It is not a switch.
  if (!Object.hasOwn(b, 'updatedAt') || (b.updatedAt !== null && !Number.isSafeInteger(b.updatedAt))) return reject(400, 'bad_request', 'Send the updatedAt you read with the switches. Nothing was changed.');
  const keys = Object.keys(b).filter(k => k !== 'updatedAt'), expect = b.updatedAt;
  if (!keys.length) return reject(400, 'bad_request', 'Name at least one switch to change. Nothing was changed.');
  const patch = {};
  for (const k of keys) {
    if (!Object.hasOwn(SWITCHES, k)) return reject(400, 'bad_request', 'Unknown switch. Nothing was changed.');
    if (FLAGS.includes(k)) { if (typeof b[k] !== 'boolean') return reject(400, 'bad_request', k + ' must be true or false. Nothing was changed.'); patch[k] = b[k]; continue; }
    if (!Array.isArray(b[k]) || b[k].length > 200 || b[k].some(x => typeof x !== 'string')) return reject(400, 'bad_request', k + ' must be a list of text entries. Nothing was changed.');
    const list = [...new Set(b[k].map(lc))].sort();
    if (k === 'egress_off') {
      const known = knownEgress(), unknown = list.filter(x => !known.includes(x));
      if (unknown.length) return reject(400, 'bad_egress', 'Not a known outbound target: ' + unknown.slice(0, 5).join(', ').slice(0, 80) + '. Nothing was changed.', { known });
    } else {
      if (list.some(x => !HEX_ENTRY.test(x))) return reject(400, 'bad_blocked', 'A blocked entry is a subject key of 12 to 64 hexadecimal characters. Nothing was changed.');
      if (list.some(x => overlaps(x, subjectKey))) return reject(400, 'SELF_BLOCK', 'You cannot block your own account. Nothing was changed.');
    }
    patch[k] = list;
  }
  return { patch, expect };
}
export async function switchRoutes(request, { env, url, role, tenant, subjectKey, slog, sessionGuard, spend, respond }) {
  const method = request.method;
  if (url.pathname.replace(/\/$/, '') !== SWITCHES_PATH || (method !== 'GET' && method !== 'PUT')) return respond({ error: 'Not found.' }, 404);
  if (role !== 'admin') { slog.log('access_denied', 'FORBIDDEN', 403); return respond({ error: 'The kill switches are only for a verified admin.' }, 403); }
  if (!vaultOperator(env, tenant)) { slog.log('access_denied', 'SWITCHES_SCOPE', 403); return respond({ error: 'The kill switches are managed by an admin of the operator tenant only.', code: 'SWITCHES_SCOPE' }, 403); }
  const down = () => respond({ error: 'The switch store could not be reached. Nothing was changed. Try again shortly.', code: 'SWITCH_STORE' }, 503);
  if (method === 'GET') {
    const r = await storeCall(env, 'GET');
    if (!r.ok) return down();
    rememberSwitches(env, r.body.switches);
    return respond(view(env, normalizeSwitches(r.body.switches), Number.isFinite(r.body.updated_at) ? r.body.updated_at : null));
  }
  const refused = sessionGuard(); if (refused) return refused;
  const raw = await boundedText(request, BODY_MAX);
  if (raw == null) return respond({ error: 'Request too large.' }, 413);
  const checked = checkBody(raw, subjectKey);
  if (checked.status) return respond(checked.body, checked.status);
  if (spend) { const limited = await spend(); if (limited) return limited; } // after validation: a malformed body costs no budget
  const r = await storeCall(env, 'POST', '/set', { by: subjectKey, patch: checked.patch, expect: checked.expect });
  if (r.status === 409) return respond({ error: 'Another admin changed the switches since you loaded them. Nothing was changed. Reload and try again.', code: 'stale' }, 409);
  if (!r.ok) return down();
  const stored = normalizeSwitches(r.body.switches);
  rememberSwitches(env, stored); // this isolate sees the change at once; the others within the TTL
  for (const key of Array.isArray(r.body.changed) ? r.body.changed : []) {
    if (!Object.hasOwn(SWITCHES, key)) continue;
    const isOnNow = FLAGS.includes(key) ? stored[key] === true : stored[key].length > 0;
    slog.log('kill_switch', 'STORED_' + SWITCHES[key].replace('ATLAS_', '') + (isOnNow ? '_ON' : '_OFF'), 200); // names and on/off only, never a value
  }
  return respond(view(env, stored, Number.isFinite(r.body.at) ? r.body.at : null));
}
