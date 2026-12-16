// ATL-15: the one door for every outbound HTTP call the Worker and its Durable Objects make. Nothing else in src/ names the global
// `fetch` (test/egress-door.test.js enforces it, with one allowlisted exception: the Cloudflare Access certs read in app.js).
//
//   egress(target, op, url, init, ctx) -> Response (or whatever the injected fetch returns)
//
// It does five things and nothing else: the kill-switch check, the circuit breaker, a per-attempt timeout, bounded retries, and one
// log line on a refusal or a failure. It never reads or parses a body (the caller does), never adds headers, never follows a
// redirect for the caller (callers set `redirect: 'manual'` as they always did) and never changes a status. A call that was
// refused or that timed out throws an EgressError; any other fetch failure rethrows the original error, so a caller's own catch
// still sees what it saw before.
//
// Migration rule: a call site keeps the timeout, retry count and retry statuses it had. This module centralises them in TARGETS; it
// does not tune them. Anything that differs from the old behaviour is listed in handoff/decisions/ATL-15-egress.md and has a test.
//
// ctx (all optional):
//   env          the Worker env: read on every call for ATLAS_AI_OFF and ATLAS_EGRESS_OFF (auth targets ignore both)
//   fetch        an injected fetch (tests, lib.services.fetch). Default: the global fetch, read at CALL time so a test that
//                assigns globalThis.fetch after import is honoured
//   signal       the caller's own AbortSignal. An abort by the caller is not a provider failure (the breaker ignores it) and rethrows
//                as an AbortError, unless signalIsDeadline is set (the caller's signal IS its deadline: a timeout)
//   timeoutMs    per-attempt timeout; overrides the registry. 0 or null: none (the caller owns the deadline)
//   retries      overrides the registry's retry count (never raises a write's retry set: see below)
//   raceOnly     do not hand the signal to fetch (a WebSocket upgrade: aborting later would close the socket); the timeout only races
//   onLate       called with a response that arrives after the call already ended in a timeout or an abort (an upgrade's socket to close)
//   breaker      false: skip the breaker for this call (the caller drives it, as rating.js does)
//   breakers     a breaker store (breakerStore(storage) for a Durable Object). Default: one per isolate, see defaultStore
//   breakerKey   the credential id for an auth_fail event (never the credential itself)
//   sleep, random, now, log   injected for tests
//   trace        an object egress fills: { status, retries } (the CRM metric line reads it)
//
// Writes are never retried blindly: an op with idempotent:false retries only on 429 (the provider said it did not accept the
// request), whatever the registry lists. A breaker trial (the single probe after an open window) is never retried.
import { initialBreaker, transition, BREAKER_OPEN_MS } from './breaker.js';
import { aiOff, aiOffError, egressOffNames } from './kill-switches.js';

export class EgressError extends Error {
  // No URL, query, header, body or key ever goes in a message or a property.
  constructor(code, { target = '', op = '', status = 0 } = {}) {
    super(`egress ${target}/${op}: ${code}`);
    this.name = 'EgressError'; this.code = code; this.target = target; this.op = op;
    if (status) this.status = status;
  }
}

// ---- Retry-After readers (a spec names the one the call site always used) ----------------------------------------------------
// Teams: a number of seconds, decimals allowed.
export const retryAfterSeconds = res => {
  const after = Number(res?.headers?.get?.('Retry-After'));
  return Number.isFinite(after) && after > 0 ? after * 1000 : null;
};
// CRM connectors: whole seconds, or an HTTP date.
export const retryAfterHttp = (res, now) => {
  const h = res?.headers?.get?.('retry-after');
  if (h && /^\d{1,9}$/.test(h.trim())) return Number(h) * 1000;
  if (h && Number.isFinite(Date.parse(h))) return Math.max(0, Date.parse(h) - now);
  return null;
};

// ---- The registry ------------------------------------------------------------------------------------------------------------
// group  ai: ATLAS_AI_OFF stops it. external: only ATLAS_EGRESS_OFF (ATLAS_EXTERNAL_OFF is the external-confirmer channel, an inbound
//        door, so it is NOT an outbound switch). auth: never stopped by any switch (it would lock everyone out).
// family a second name ATLAS_EGRESS_OFF accepts (crm = every CRM connector)
// breaker true: consecutive failures open the target (breaker.js transitions, 3 failures, 60 s)
// op spec: aiSwitch (false: ATLAS_AI_OFF does not stop it), breaker (overrides the target), breakerKey (the state name, default the target), idempotent (default true), retries (0), retryOn ([]), backoffMs(attempt) (500 * 2^attempt), jitter 0..1 (0: none; 1: full
//          jitter, wait uniform in [0, backoff]), retryAfter(res, now) (none), maxWaitMs (10 s), timeoutMs.
const crmOp = op => ({ idempotent: !/\.write$/.test(String(op)), timeoutMs: 8000, retries: 2, retryOn: [429, 503], retryAfter: retryAfterHttp, backoffMs: a => 500 * (a + 1) });
const crm = { group: 'external', family: 'crm', breaker: false, defaultOp: crmOp };
const TEAMS_RETRY = [412, 429, 502, 504];
export const TARGETS = Object.freeze({
  // -- ai
  typesafe: { group: 'ai', breaker: true, ops: {
    rate: { timeoutMs: 0 },                       // rating.js owns the budget, the hedge, the retries and its own breaker rules
    'jev-rank': { timeoutMs: 2500, breakerKey: 'typesafe:live' },    // live voice path: no retry; its own breaker (2.5 s timeouts must not fail batch ops)
    'jev-memory': { timeoutMs: 2500, breakerKey: 'typesafe:live' },  // live voice path: no retry
    'jev-customer': { timeoutMs: 18000, retries: 2, retryOn: [429, 529], backoffMs: a => 400 * 2 ** a },
    classify: { timeoutMs: 20000, retries: 2, retryOn: [429, 529], backoffMs: a => 800 * 2 ** a },
    probe: { timeoutMs: 8000 },
  } },
  hindsight: { group: 'ai', breaker: true, ops: {
    // recall is on the live voice path: no retry, and its own breaker so live timeouts cannot stop a person's remember or erase.
    // A person erasing or listing their own memory is never stopped by the AI switch and never by a breaker (aiSwitch:false, breaker:false).
    // retain and ensure-bank are model-adjacent storage and stay stoppable by ATLAS_AI_OFF.
    'ensure-bank': { timeoutMs: 8000 }, retain: { timeoutMs: 15000, idempotent: false }, recall: { timeoutMs: 3000, breakerKey: 'hindsight:live' },
    documents: { timeoutMs: 8000, aiSwitch: false, breaker: false }, 'forget-document': { timeoutMs: 8000, aiSwitch: false, breaker: false },
    'forget-all': { timeoutMs: 8000, aiSwitch: false, breaker: false }, stats: { timeoutMs: 8000 },
  } },
  elevenlabs: { group: 'ai', breaker: false, ops: { tts: { timeoutMs: 15000 } } },
  'ai-keys': { group: 'ai', breaker: false, ops: { probe: { timeoutMs: 5000 } } },
  s2s: { group: 'ai', breaker: false, ops: { upgrade: { timeoutMs: 10000 } } },
  'voice-provider': { group: 'ai', breaker: false, ops: { tts: { timeoutMs: 15000 }, stt: { timeoutMs: 15000 } } },
  // -- external
  dna: { group: 'external', breaker: true, ops: { lookup: { timeoutMs: 2500 } } },
  teams: { group: 'external', breaker: false, ops: {
    token: { timeoutMs: 10000, retries: 2, retryOn: TEAMS_RETRY, retryAfter: retryAfterSeconds },
    member: { timeoutMs: 10000, retries: 2, retryOn: TEAMS_RETRY, retryAfter: retryAfterSeconds },
    // A send is not idempotent (Bot Framework has no idempotency key): it retries on 429 only. The old 412, 502 and 504 retries could post twice.
    send: { timeoutMs: 15000, idempotent: false, retries: 2, retryOn: [429], retryAfter: retryAfterSeconds },
  } },
  dynamics: crm, salesforce: crm, hubspot: crm, odoo: crm, rest: crm, graph: crm, crm,
  // -- auth: never switched off
  entra: { group: 'auth', breaker: false, ops: { jwks: { timeoutMs: 10000 }, token: { timeoutMs: 10000, idempotent: false } } },
  'teams-openid': { group: 'auth', breaker: false, ops: { metadata: { timeoutMs: 10000 }, jwks: { timeoutMs: 10000 } } },
});

const SPEC_DEFAULTS = { aiSwitch: true, breakerKey: '', idempotent: true, retries: 0, retryOn: [], backoffMs: a => 500 * 2 ** a, jitter: 0, retryAfter: null, maxWaitMs: 10000, timeoutMs: 0 };
const specOf = (t, op) => ({ ...SPEC_DEFAULTS, ...(t.ops?.[op] ?? t.defaultOp?.(op) ?? null) });

// ---- Breaker stores ----------------------------------------------------------------------------------------------------------
// A store keeps one breaker state per target: get(target, now) -> state, set(target, state, now). breaker.js stays pure.
//  - breakerStore(storage): the sync KV of a SQLite-backed Durable Object (storage.kv), so an open breaker survives eviction.
//    Without storage.kv it keeps the state in memory and says so (persisted: false).
//  - a Worker (no Durable Object) call has no storage: one in-memory store per isolate. There is deliberately no DO hop on a hot path.
// A probe that never settled (the object was evicted mid-trial) would leave the breaker 'probing' for ever, and probing blocks
// everything. So a probe older than PROBE_LEASE_MS reads back as an elapsed open window: the next call is the trial.
export const PROBE_LEASE_MS = 2 * BREAKER_OPEN_MS;
export const breakerKey = target => 'egress:breaker:' + target;
const live = (env, now) => (env?.state?.phase === 'probing' && now - env.at > PROBE_LEASE_MS ? { ...env.state, phase: 'open', fails: 0, until: 0 } : env?.state);
function storeOver({ read, write, persisted }) {
  return {
    persisted,
    get(target, now = Date.now()) { return live(read(breakerKey(target)), now) ?? initialBreaker(); },
    set(target, state, now = Date.now()) { write(breakerKey(target), { state, at: now }); },
  };
}
export function memoryBreakerStore() {
  const m = new Map();
  return storeOver({ read: k => m.get(k), write: (k, v) => m.set(k, v), persisted: false });
}
export function breakerStore(storage, { log = defaultLog } = {}) {
  const kv = storage?.kv;
  if (typeof kv?.get !== 'function' || typeof kv?.put !== 'function') {
    if (typeof log === 'function') { try { log({ atlas_metric: 'egress', target: 'breaker-store', code: 'BREAKER_NOT_PERSISTED' }); } catch { /* never breaks a call */ } } // visible, not silent
    return memoryBreakerStore();
  }
  return storeOver({ read: k => kv.get(k), write: (k, v) => kv.put(k, v), persisted: true });
}
// The default store. The real global fetch shares one store per isolate (production). A test that injects its own fetch gets a store
// private to that function, so one test's outage never opens a breaker for the next.
const ISOLATE = memoryBreakerStore(), PRIVATE = new WeakMap();
const defaultStore = fetcher => {
  if (typeof fetcher !== 'function') return ISOLATE;
  let s = PRIVATE.get(fetcher);
  if (!s) PRIVATE.set(fetcher, s = memoryBreakerStore());
  return s;
};

// ---- helpers -----------------------------------------------------------------------------------------------------------------
const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError', code: 'EGRESS_ABORTED' });
function anySignal(signals) {
  if (signals.length === 1) return signals[0];
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(signals);
  const ctl = new AbortController();
  for (const s of signals) { if (s.aborted) { ctl.abort(); break; } s.addEventListener('abort', () => ctl.abort(), { once: true }); }
  return ctl.signal;
}
// Settles when the signal aborts, even if the fetch ignores it (a fake, or a runtime that does not honour it).
function raceSignal(work, signal, onLate) {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const stop = () => { work.then(onLate || (() => {}), () => {}); reject(abortError()); }; // onLate gets a result that arrives after the race was lost (a socket to close)
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(v => { signal.removeEventListener('abort', stop); resolve(v); }, e => { signal.removeEventListener('abort', stop); reject(e); });
  });
}
const dropBody = res => { try { const p = res?.body?.cancel?.(); if (p?.catch) p.catch(() => {}); } catch { /* nothing to cancel */ } };
const realSleep = ms => new Promise(r => setTimeout(r, ms));
const defaultLog = line => { try { console.warn(JSON.stringify(line)); } catch { /* a logger never breaks a call */ } };

// Which outcome the breaker is told: a real answer closes it, an outage opens it, anything the provider did not decide is ignored.
const outcomeOf = status => (status >= 200 && status < 300) || (status >= 300 && status < 500 && ![401, 403, 408, 429].includes(status)) ? 'succeed' : status >= 500 && status <= 599 ? 'fail' : 'ignore';

// null when the call may go; 'ai' when ATLAS_AI_OFF stops it; 'target' when ATLAS_EGRESS_OFF names it. A caller that drives its own breaker
// (rating.js) asks first, so a switched-off target never spends a breaker trial.
export function egressRefusal(target, env, op) {
  const t = TARGETS[target];
  if (!t || t.group === 'auth') return null;
  if (t.group === 'ai' && (op === undefined || specOf(t, op).aiSwitch) && aiOff(env)) return 'ai';
  const off = egressOffNames(env);
  return off.has(target) || (t.family && off.has(t.family)) ? 'target' : null;
}

export async function egress(target, op, url, init = {}, ctx = {}) {
  const t = TARGETS[target];
  if (!t) throw new EgressError('EGRESS_UNKNOWN_TARGET', { target, op });
  const where = { target, op }, spec = specOf(t, op), env = ctx.env, now = ctx.now || Date.now;
  const log = ctx.log === undefined ? defaultLog : ctx.log;
  const say = (code, status = 0) => { if (typeof log === 'function') { try { log({ atlas_metric: 'egress', target, op, code, ...(status ? { status } : {}) }); } catch { /* never breaks a call */ } } };

  // 1. kill switches. An auth target is never stopped.
  const refusal = egressRefusal(target, env, op);
  if (refusal === 'ai') { say('AI_OFF'); throw aiOffError(); }
  if (refusal) { say('EGRESS_OFF'); throw new EgressError('EGRESS_OFF', { ...where, status: 503 }); }

  // 2. the breaker
  const useBreaker = (spec.breaker ?? t.breaker) === true && ctx.breaker !== false, bkey = spec.breakerKey || target;
  const store = useBreaker ? (ctx.breakers || defaultStore(ctx.fetch)) : null;
  let trial = false;
  const note = type => {
    if (!store || (type === 'ignore' && !trial)) return; // only the trial may say `ignore`: it would reopen a breaker another caller is probing
    const r = transition(store.get(bkey, now()), { type, key: ctx.breakerKey, trial, now: now() });
    if (r.ok) store.set(bkey, r.state, now());
  };
  if (store) {
    const begun = transition(store.get(bkey, now()), { type: 'begin', key: ctx.breakerKey, now: now() });
    if (!begun.ok) { say('EGRESS_OPEN'); throw new EgressError('EGRESS_OPEN', { ...where, status: 503 }); }
    trial = begun.trial;
    if (trial) store.set(bkey, begun.state, now());
  }

  // 3. attempts
  const fetcher = ctx.fetch || ((...a) => globalThis.fetch(...a));
  const timeoutMs = ctx.timeoutMs === undefined ? spec.timeoutMs : ctx.timeoutMs;
  const retryOn = new Set(spec.idempotent ? spec.retryOn : spec.retryOn.filter(s => s === 429));
  const retries = trial ? 0 : Math.max(0, ctx.retries ?? spec.retries);
  const sleep = ctx.sleep || realSleep, random = ctx.random || Math.random;
  if (ctx.trace) { ctx.trace.status = 0; ctx.trace.retries = 0; }
  for (let attempt = 0; ; attempt++) {
    if (ctx.signal?.aborted && !ctx.signalIsDeadline) { note('ignore'); throw abortError(); }
    const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null;
    const signals = [ctx.signal, timeout].filter(Boolean), sig = signals.length ? anySignal(signals) : null;
    const timedOut = () => !!timeout?.aborted || (!!ctx.signalIsDeadline && !!ctx.signal?.aborted);
    // AbortSignal.timeout's own timer is unref'd (in Node it would not keep a pending call alive), so a ref'd timer holds until the fetch settles.
    const hold = timeout ? setTimeout(() => {}, timeoutMs) : null;
    let res;
    try {
      res = await raceSignal(fetcher(url, sig && !ctx.raceOnly ? { ...init, signal: sig } : init), sig, ctx.onLate);
    } catch (e) {
      if (ctx.trace) ctx.trace.status = 0;
      if (ctx.signal?.aborted && !ctx.signalIsDeadline) { note('ignore'); throw e?.name === 'AbortError' ? e : abortError(); } // the caller's own abort: not the provider's fault
      if (timedOut()) { note('fail'); say('EGRESS_TIMEOUT'); throw new EgressError('EGRESS_TIMEOUT', where); }
      note('fail'); say('EGRESS_NETWORK');
      throw e; // what the caller always saw; egress never logs it (it can quote the URL)
    } finally { clearTimeout(hold); }
    const status = res?.status;
    if (ctx.trace) ctx.trace.status = status ?? 0;
    if (retryOn.has(status) && attempt < retries) {
      dropBody(res);
      if (ctx.trace) ctx.trace.retries = attempt + 1;
      const hinted = spec.retryAfter ? spec.retryAfter(res, now()) : null;
      const base = spec.backoffMs(attempt), wait = hinted ?? base * (1 - spec.jitter * random());
      await sleep(Math.min(Math.max(0, wait), spec.maxWaitMs));
      continue;
    }
    note(outcomeOf(status));
    if (status >= 500 || status === 429) say('EGRESS_STATUS', status);
    return res;
  }
}
