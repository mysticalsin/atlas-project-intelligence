// ATL-46: kill switches read from storage. An admin of the operator tenant flips a switch in the admin panel (or PUT /api/admin/switches) and it takes effect on every
// isolate within SWITCH_TTL_MS, with no deploy. Effective = env OR stored (kill-switches.js effectiveEnv): storage only adds containment, so an environment switch that is on
// can never be turned off from here, and a broken store can never remove a switch that was on (fail-static). handoff/decisions/ATL-46-switches.md.
//
// This file: the loader every entry point calls (Worker fetch and scheduled, the Interview and LibraryStore objects, the ai-live poll), then the admin routes, then the
// LibraryStore side (system word `kill-switches`, kept in the operator tenant's store next to the AI key vault and read only by the Worker).
import { TENANT_ID, tenantEnforced, productionDemoConflict } from './authz.js';
import { auditKey } from './audit-chain.js';
import { libraryStub, libraryObjectId } from './library-stub.js';
import { secEvent } from './security-log.js';
import { SWITCHES, effectiveValue } from './kill-switches.js';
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
// One cache per LIBRARY binding object (the same object for the life of an isolate), so two test environments never share one. stored: the last good value;
// at: when it was last settled (success or failure); inflight: the read in progress, shared by concurrent callers; failed: a failure was already logged.
const caches = new WeakMap();
const stateOf = env => {
  const key = env?.LIBRARY;
  if (!key || (typeof key !== 'object' && typeof key !== 'function')) return null;
  let c = caches.get(key);
  if (!c) caches.set(key, c = { stored: EMPTY_SWITCHES, at: null, inflight: null, logged: false, wait: 0 });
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
  return normalizeSwitches(r.body.switches);
}

// The stored switches for this isolate: from the cache inside the TTL, else one bounded read. Never throws and never fails a request: on a failed read the last known value
// stays (fail-static), or env only when there is none, and one `SWITCH_STORE_UNAVAILABLE` line is written per isolate. `local`: the operator store itself passes a reader of
// its own table (a store must not call its own stub).
export async function loadSwitches(env, { local } = {}) {
  const c = stateOf(env);
  if (!c || storeTenant(env) === null || misconfigured(env)) return EMPTY_SWITCHES;
  const t = tuning.now();
  if (c.at !== null && t - c.at < c.wait) return c.stored;
  if (c.inflight) return c.inflight;
  c.inflight = (async () => {
    try {
      c.stored = await withTimeout(readOnce(env, local), tuning.timeoutMs);
      c.wait = tuning.ttlMs; c.logged = false;
    } catch {
      c.wait = tuning.retryMs;
      if (!c.logged) { c.logged = true; try { await secEvent(env, 'internal_error', { reason: 'SWITCH_STORE_UNAVAILABLE', status: 503 }); } catch { /* a log never breaks a request */ } }
    }
    c.at = tuning.now();
    return c.stored;
  })().finally(() => { c.inflight = null; });
  return c.inflight;
}
// An admin write was accepted by this isolate: it sees the new value at once and the cache restarts its TTL from now.
export function rememberSwitches(env, stored) {
  const c = stateOf(env);
  if (!c) return;
  c.stored = normalizeSwitches(stored); c.at = tuning.now(); c.wait = tuning.ttlMs; c.logged = false;
}

// ---- the effective env ------------------------------------------------------------------------------------------------------
const LIVE = Symbol.for('atlas.liveSwitchEnv');
// A copy of env whose six switch variables are read from the isolate cache at the moment they are used. Long-lived holders (a Durable Object's this.env, the clients built from
// it, a live voice session) therefore see a stored change as soon as any request on this isolate has refreshed the cache. A spread copy of it is a snapshot.
// An env with no LIBRARY binding has nothing stored and is returned as it is.
export function liveEnv(env) {
  const c = env && !env[LIVE] ? stateOf(env) : null;
  if (!c) return env;
  const out = { ...env };
  for (const [key, name] of Object.entries(SWITCHES)) Object.defineProperty(out, name, { enumerable: true, get: () => effectiveValue(env, key, c.stored) });
  Object.defineProperty(out, LIVE, { value: true });
  return Object.freeze(out);
}
// The entry point's one call: refresh the cache (bounded, never throws) and return the live env to use for the rest of the request.
export async function switchedEnv(env, opts) {
  await loadSwitches(env, opts);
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
function readRow(lib, tenant) {
  const row = lib.rows('SELECT value, updated_at FROM kill_switches WHERE tenant = ?', tenant)[0];
  if (!row) return null;
  let v = null; try { v = JSON.parse(row.value); } catch { v = null; }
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
  const patch = validPatch(b.patch), at = Date.parse(lib.now()) || Date.now();
  let changed = [];
  lib.recorded(() => {
    const old = readRow(lib, tenant)?.switches || EMPTY_SWITCHES, next = { ...old, ...patch };
    changed = Object.keys(patch).filter(k => (FLAGS.includes(k) ? old[k] !== next[k] : !sameList(old[k], next[k])));
    if (!changed.length) return;
    lib.exec('INSERT OR REPLACE INTO kill_switches (tenant, value, updated_at) VALUES (?, ?, ?)', tenant, JSON.stringify(normalizeSwitches(next)), at);
    lib.log('kill-switches', by, 'kill switch changed', changed.map(k => FLAGS.includes(k) ? `${k} ${onOff(old[k])}->${onOff(next[k])}` : `${k} ${old[k].length}->${next[k].length}`).join('; '));
  });
  return { body: { stored: true, changed, at } };
}
