// ATL-113: scale telemetry. Pure aggregation and one thresholds table, so an operator sees ATLAS approach a measured limit before a user does.
// Every signal is cheap and bounded: the voice gate answers from its one stored state, voice_runs is read as one indexed window capped at
// RUNS_WINDOW_ROWS, the store signals are row-id probes and single-row reads (never a count over a growing table), and the request path
// keeps a fixed-size in-memory ring. Numbers, hashes and route templates only: no email, name, token, query string or request content.
// Thresholds: warn at 70% and page at 90% of the limit unless the row says otherwise. Each row names its source and its basis:
//   plan        a figure of handoff/SCALE_PLAN_100K.md (or derived from one),
//   platform    a Cloudflare documented limit as recorded in that plan (section 3),
//   choice      the plan is silent: an ATL-113 choice to calibrate against the ATL-111 run,
//   unverified  no published figure.
// Alerts, queries and runbook lines: handoff/decisions/ATL-113-scale-telemetry.md.
import { AVG_SESSION_MIN, SHARE } from './voice-gate-core.js';
import { gateCap, talkerCapacity, CALLS_PER_SESSION, DEEPSEEK } from './talker-capacity.js';
import { routeTemplate } from './security-log.js';
import { sha256Hex } from './audit-chain.js';
import * as voiceRuns from './voice-runs.js';
import { databaseSize } from './library-store.js';

const PLAN = 'handoff/SCALE_PLAN_100K.md';
const HOUR = 36e5, DAY = 864e5;
export const RUNS_WINDOW_ROWS = 2000; // a busy hour is far below this; above it the window is cut and the answer says so
export const RUNS_WINDOW_SQL = 'SELECT at, talker_model, duration_s, counters FROM voice_runs WHERE at >= ? ORDER BY at DESC LIMIT ?';
const RATE_WINDOW_MIN = 15, HOUR_MIN = 60, MIN_SESSIONS = 20, MIN_SESSION_MINUTES = 60, MIN_STATUS_SESSIONS = 5;
const MIN_CLASS_SAMPLES = 20;

const at = (x, d) => Math.ceil(x * d - 1e-9) / d;

// id -> { label, unit, basis, source, limit (a number, or a function of ctx { cap, env }), levels? (limit, ctx) -> { limit, warn, page } }
export const THRESHOLDS = Object.freeze({
  gate_leases: { label: 'Voice gate: leases in use', unit: 'leases', basis: 'plan', limit: ctx => ctx.cap,
    source: `${PLAN} 6.3: cap = limit x 0.8 / calls per session; the cap is VOICE_GATE_CAP or gateCap() in talker-capacity.js` },
  gate_queue: { label: 'Voice gate: people waiting', unit: 'people', basis: 'choice', limit: ctx => Math.max(5, Math.ceil(ctx.cap / 10)),
    levels: limit => ({ limit, warn: 1, page: limit }),
    source: 'ATL-113 choice: anyone waiting is a user-visible wait (warn on the first); page at 10% of the cap (at least 5). Calibrate in ATL-111.' },
  gate_max_wait: { label: 'Voice gate: longest wait', unit: 'ms', basis: 'choice', limit: AVG_SESSION_MIN * 60e3,
    source: `ATL-113 choice: one full interview (${AVG_SESSION_MIN} min, the average-session figure the honest wait estimate uses, ${PLAN} 6.3)` },
  gate_rejections: { label: 'Voice gate: people queued per minute (last 5 min)', unit: 'per min', basis: 'plan', limit: ctx => ctx.cap / AVG_SESSION_MIN,
    source: `${PLAN} 6.3: the line empties at cap / ${AVG_SESSION_MIN} people a minute; arrivals above that grow it` },
  gate_reclaims: { label: 'Voice gate: expired leases reclaimed (last hour)', unit: 'leases', basis: 'choice', limit: ctx => Math.max(3, Math.ceil(ctx.cap / 20)),
    levels: limit => ({ limit, warn: 1, page: limit }),
    source: 'ATL-113 choice: a lease expires only when the interview object died without releasing it (a leak). Warn on the first; page at 5% of the cap (at least 3).' },
  gate_tenant_share: { label: 'Voice gate: largest tenant share of the cap', unit: 'fraction', basis: 'plan', limit: SHARE,
    source: `${PLAN} 6.3: no tenant above ${SHARE * 100}% of the cap while others wait` },
  ai_rate_limited: { label: 'Workers AI: 429 responses per minute (worst model, last 15 min)', unit: 'per min', basis: 'choice', limit: 1,
    levels: limit => ({ limit, warn: 0.05, page: limit }),
    source: `${PLAN} 6.3 counts them in voice_runs (counters.rate_limited) without a number. ATL-113 choice: warn on any in the window, page at one a minute.` },
  ai_talker_rpm: { label: 'Workers AI: talker requests per minute against the account limit (busiest model)', unit: 'per min', basis: 'platform', limit: null,
    source: 'workers-ai/platform/limits/ as recorded in ' + PLAN + ' section 3: 300 rpm text generation (shared with the analyst), DeepSeek 20 rpm (50 with prepaid AI Gateway credits)' },
  ai_talker_calls_per_session: { label: 'Workers AI: talker calls per session per minute, observed', unit: 'per min', basis: 'plan',
    limit: ctx => positive(ctx.env?.TALKER_CALLS_PER_SESSION) ?? CALLS_PER_SESSION, levels: limit => ({ limit, warn: limit, page: limit * 1.25 }),
    source: `${PLAN} 6.1 assumes 2.2 (TALKER_CALLS_PER_SESSION overrides). Observed above the assumption means the gate cap is too high; set TALKER_CALLS_PER_SESSION from the suggested value.` },
  store_audit_tail: { label: 'Library: audit rows since the checkpoint', unit: 'rows', basis: 'choice', limit: 100,
    source: `${PLAN} 5.3: each write verifies only the rows after the checkpoint, usually none. ATL-113 choice: 100 rows.` },
  store_chain: { label: 'Library: audit chain damaged or checkpoint tampered', unit: 'flag', basis: 'plan', limit: 1, levels: limit => ({ limit, warn: limit, page: limit }),
    source: `${PLAN} 5.3 and section 8: a damaged chain refuses every audited write (409 CHAIN_DAMAGED). Any damage pages.` },
  store_verify_age: { label: 'Library: age of the row the last full verification reached', unit: 'ms', basis: 'plan', limit: 2 * DAY,
    source: `${PLAN} section 8: tampering is found at the nightly verify, window <= 24 h. Limit = two missed nightly passes (48 h); warn at 70%.` },
  store_maintenance_lag: { label: 'Library: maintenance alarm lag', unit: 'ms', basis: 'choice', limit: DAY,
    source: 'ATL-105 (chunked maintenance alarms) is not merged, so nothing records this yet. ATL-113 choice once it exists: one day.' },
  store_rows: { label: 'Library: rows by table (highest row id, an upper bound)', unit: 'rows', basis: 'choice', limit: null,
    source: 'Informational. One B-tree probe per table (max(rowid)), never count(*), which scans. No row limit is documented.' },
  store_bytes: { label: 'Library: database size against the Durable Object storage limit', unit: 'bytes', basis: 'platform', limit: 10e9,
    source: `developers.cloudflare.com/durable-objects/platform/limits/ : 10 GB per SQLite-backed Durable Object [V], recorded in ${PLAN} section 3` },
  store_bytes_split: { label: 'Library: database size against the split trigger', unit: 'bytes', basis: 'plan', limit: 6e9,
    source: `${PLAN} 5.2 item 5: split the tenant when storage exceeds 6 GB` },
  req_p95_ms: { label: 'Library requests: worst class p95 duration (wall clock, sampled in memory)', unit: 'ms', basis: 'plan', limit: 20,
    source: `${PLAN} 5.2 item 5: split trigger p95 library CPU per request > 20 ms. Workers expose no CPU time, so this is wall time at I/O points: a lower bound on CPU.` },
});

const positive = v => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
const finite = v => typeof v === 'number' && Number.isFinite(v);

// -> { limit, warn, page }. A row's own levels() wins; otherwise 70% and 90% of the limit.
export function levels(id, limit, ctx = {}) {
  const row = THRESHOLDS[id];
  return row?.levels ? row.levels(limit, ctx) : { limit, warn: limit * 7 / 10, page: limit * 9 / 10 };
}
// ok | warn | page | unmeasured. A row with no limit and no levels is informational: ok once measured.
export function statusOf(id, value, limit, lv) {
  if (!finite(value)) return 'unmeasured';
  if (!lv && !finite(limit)) return 'ok';
  const l = lv || levels(id, limit);
  return value >= l.page ? 'page' : value >= l.warn ? 'warn' : 'ok';
}
const limitOf = (id, ctx) => { const l = THRESHOLDS[id].limit; return typeof l === 'function' ? l(ctx) : l; };

// One signal. value null (or not finite) is "not measured yet": status 'unmeasured' and a note, never a healthy zero.
function signal(id, value, ctx = {}, extra = {}) {
  const row = THRESHOLDS[id], limit = extra.limit !== undefined ? extra.limit : limitOf(id, ctx), measured = finite(value);
  const lv = measured && finite(limit) ? levels(id, limit, ctx) : null;
  const { note, ...rest } = extra; delete rest.limit;
  const out = { id, label: row.label, unit: row.unit, value: measured ? value : null, limit: finite(limit) ? limit : null, warnAt: lv ? lv.warn : null, pageAt: lv ? lv.page : null,
    status: measured ? statusOf(id, value, limit, lv) : 'unmeasured', basis: row.basis, source: row.source, ...rest };
  if (note) out.note = note;
  if (!measured && !out.note) out.note = 'Not measured yet.';
  return out;
}
const unmeasured = (id, note, ctx) => signal(id, null, ctx, { note });

// ---- the voice gate ---------------------------------------------------------------------------------------------------------
const hashTenant = t => (t ? sha256Hex('scale-tenant|' + String(t).toLowerCase()).slice(0, 16) : 'none');
const GATE_IDS = ['gate_leases', 'gate_queue', 'gate_max_wait', 'gate_rejections', 'gate_reclaims', 'gate_tenant_share'];
// gate: the VoiceGate status op ({ leases, queue, cap, maxWaitMs, queuedPerMin, queuedLastHour, reclaimsLastHour, tenants }), or null.
export function gateSignals(gate, env = {}) {
  if (!gate || typeof gate !== 'object' || !finite(gate.leases)) return GATE_IDS.map(id => unmeasured(id, 'The voice gate is not bound or did not answer.', { cap: gateCap(env), env }));
  const cap = finite(gate.cap) && gate.cap > 0 ? gate.cap : gateCap(env), ctx = { cap, env };
  const tenants = Object.entries(gate.tenants || {}).filter(([, n]) => finite(n)).map(([t, n]) => ({ tenant: hashTenant(t), leases: n })).sort((a, b) => b.leases - a.leases);
  const top = tenants[0]?.leases || 0;
  return [
    signal('gate_leases', gate.leases, ctx),
    signal('gate_queue', gate.queue, ctx),
    signal('gate_max_wait', gate.maxWaitMs, ctx),
    signal('gate_rejections', gate.queuedPerMin, ctx, { detail: { lastHour: gate.queuedLastHour ?? null } }),
    signal('gate_reclaims', gate.reclaimsLastHour, ctx),
    signal('gate_tenant_share', top / cap, ctx, { detail: { tenants: tenants.slice(0, 5) } }),
  ];
}

// ---- Workers AI, from voice_runs --------------------------------------------------------------------------------------------
// rows: { at, talker_model, duration_s, counters } as stored. Talker calls = replies + withdrawn replies (each withdrawn reply was a call that
// was retried, plan 6.1). Analyst calls are estimated as one per turn (plan 6.1). A summary is written when a session ends, so a session is
// counted in the window it ended in: the per-minute rates are approximations, the per-session-minute ratio is not.
export function aggregateRuns(rows, { nowMs = Date.now(), env = {} } = {}) {
  const per = new Map(); let sessions = 0, sessionMinutes = 0, calls = 0;
  for (const r of rows || []) {
    const t = Date.parse(r?.at), age = (nowMs - t) / 6e4;
    if (!Number.isFinite(t) || age > HOUR_MIN) continue;
    let c = {}; try { c = JSON.parse(r.counters || '{}') || {}; } catch { c = {}; }
    const n = k => (finite(c[k]) && c[k] > 0 ? c[k] : 0), model = typeof r.talker_model === 'string' && r.talker_model ? r.talker_model : 'unknown';
    const talker = n('replies') + n('withdrawals'), inWindow = age <= RATE_WINDOW_MIN;
    const m = per.get(model) || { model, sessions: 0, calls: 0, turns: 0, rlWindow: 0, rlHour: 0, callsWindow: 0, turnsWindow: 0 };
    per.set(model, m);
    m.sessions++; m.rlHour += n('rate_limited');
    if (inWindow) { m.rlWindow += n('rate_limited'); m.callsWindow += talker; m.turnsWindow += n('turns'); }
    sessions++; calls += talker; sessionMinutes += finite(r.duration_s) && r.duration_s > 0 ? r.duration_s / 60 : 0;
  }
  const models = [...per.values()].map(m => {
    const cap = talkerCapacity(m.model, env), shared = cap.known && m.model !== DEEPSEEK;
    return { model: m.model, sessions: m.sessions, rateLimitedPerMin: m.rlWindow / RATE_WINDOW_MIN, rateLimitedHour: m.rlHour,
      rpm: (m.callsWindow + (shared ? m.turnsWindow : 0)) / RATE_WINDOW_MIN, rpmLimit: cap.known ? cap.rpm : null, sharedPool: shared };
  }).sort((a, b) => (a.model < b.model ? -1 : 1));
  const ratio = sessionMinutes > 0 ? Math.round(calls / sessionMinutes * 100) / 100 : null;
  const enough = sessions >= MIN_SESSIONS && sessionMinutes >= MIN_SESSION_MINUTES;
  return { sessions, sessionMinutes: Math.round(sessionMinutes * 100) / 100, talkerCallsPerSessionMin: ratio, suggestedTalkerCallsPerSession: enough && ratio ? at(ratio, 10) : null, models };
}
export function voiceSignals(agg, env = {}) {
  const ctx = { env }, ids = ['ai_rate_limited', 'ai_talker_rpm', 'ai_talker_calls_per_session'];
  if (!agg || !agg.sessions) return ids.map(id => unmeasured(id, 'No voice session ended in the last hour, so nothing was observed.', ctx));
  const worstRl = [...agg.models].sort((a, b) => b.rateLimitedPerMin - a.rateLimitedPerMin)[0];
  const known = agg.models.filter(m => finite(m.rpmLimit)).sort((a, b) => b.rpm / b.rpmLimit - a.rpm / a.rpmLimit)[0];
  const out = [signal('ai_rate_limited', worstRl.rateLimitedPerMin, ctx, { detail: { models: agg.models.map(m => ({ model: m.model, perMin: m.rateLimitedPerMin, lastHour: m.rateLimitedHour })) } })];
  out.push(known ? signal('ai_talker_rpm', known.rpm, ctx, { limit: known.rpmLimit, detail: { model: known.model, sharedPool: known.sharedPool, models: agg.models.map(m => ({ model: m.model, rpm: m.rpm, limit: m.rpmLimit })) } })
    : unmeasured('ai_talker_rpm', 'No talker model in the last hour has a documented account limit.', ctx));
  out.push(agg.sessions >= MIN_STATUS_SESSIONS && agg.talkerCallsPerSessionMin != null
    ? signal('ai_talker_calls_per_session', agg.talkerCallsPerSessionMin, ctx, { detail: { suggested: agg.suggestedTalkerCallsPerSession, sessions: agg.sessions, sessionMinutes: agg.sessionMinutes } })
    : unmeasured('ai_talker_calls_per_session', `Only ${agg.sessions} session(s) in the last hour; at least ${MIN_STATUS_SESSIONS} are needed.`, ctx));
  return out;
}
// One indexed window, capped. Returns the aggregate plus whether the window was cut.
export function collectVoice(lib, { nowMs = Date.now(), env = {} } = {}) {
  voiceRuns.ensure(lib);
  const rows = lib.rows(RUNS_WINDOW_SQL, new Date(nowMs - HOUR).toISOString(), RUNS_WINDOW_ROWS + 1), truncated = rows.length > RUNS_WINDOW_ROWS;
  return { ...aggregateRuns(truncated ? rows.slice(0, RUNS_WINDOW_ROWS) : rows, { nowMs, env }), truncated };
}

// ---- the library store ------------------------------------------------------------------------------------------------------
const ROW_TABLES = ['refs', 'revisions', 'audit', 'invitations', 'voice_runs', 'telemetry', 'outreach', 'claims', 'bids'];
const guard = (id, ctx, fn) => { try { return fn(); } catch { return unmeasured(id, 'The read failed; nothing is assumed.', ctx); } };
function dbBytes(storage, lib) {
  const size = databaseSize(storage);
  if (finite(size)) return size;
  try { // Node and local runs: page_count x page_size. Not allowed everywhere, so a failure is an honest absence.
    const n = lib.rows('PRAGMA page_count')[0], p = lib.rows('PRAGMA page_size')[0];
    const pages = n && Number(Object.values(n)[0]), bytes = p && Number(Object.values(p)[0]);
    return finite(pages) && finite(bytes) ? pages * bytes : null;
  } catch { return null; }
}
export function librarySignals(lib, { storage = null, nowMs = Date.now(), maintenanceLagMs = null, env = {} } = {}) {
  const ctx = { env };
  let cp = null; try { cp = lib.chainStatus(); } catch { cp = null; }
  const out = [];
  const damaged = cp && (cp.state === 'damaged' || cp.state === 'tampered');
  out.push(!cp || cp.state === 'none' ? unmeasured('store_chain', 'No audit checkpoint exists yet.', ctx)
    : signal('store_chain', damaged ? 1 : 0, ctx, { detail: { state: cp.state, reason: cp.damaged?.reason ?? null, seq: cp.damaged?.seq ?? null } }));
  out.push(guard('store_audit_tail', ctx, () => {
    if (!cp || !finite(cp.seq)) return unmeasured('store_audit_tail', 'No audit checkpoint to measure from.', ctx);
    const max = Number(lib.rows('SELECT max(seq) AS n FROM audit')[0]?.n);
    return finite(max) ? signal('store_audit_tail', Math.max(0, max - cp.seq), ctx) : unmeasured('store_audit_tail', 'The audit table is empty.', ctx);
  }));
  out.push(guard('store_verify_age', ctx, () => {
    if (!cp || !(cp.verifiedThrough > 0)) return unmeasured('store_verify_age', 'No full verification has completed yet.', ctx);
    const row = lib.rows('SELECT at FROM audit WHERE seq = ?', cp.verifiedThrough)[0], t = Date.parse(row?.at);
    return Number.isFinite(t) ? signal('store_verify_age', Math.max(0, nowMs - t), ctx, { detail: { verifiedThrough: cp.verifiedThrough } }) : unmeasured('store_verify_age', 'The verified-through row is gone.', ctx);
  }));
  out.push(finite(maintenanceLagMs) ? signal('store_maintenance_lag', maintenanceLagMs, ctx) : unmeasured('store_maintenance_lag', 'No maintenance job records its lag yet (ATL-105 is not merged).', ctx));
  out.push(guard('store_rows', ctx, () => {
    const detail = {};
    for (const t of ROW_TABLES) { try { const n = Number(lib.rows(`SELECT max(rowid) AS n FROM ${t}`)[0]?.n); if (finite(n)) detail[t] = n; } catch { /* the table does not exist here */ } }
    const total = Object.values(detail).reduce((a, b) => a + b, 0);
    return signal('store_rows', total, ctx, { detail });
  }));
  const bytes = guard('store_bytes', ctx, () => dbBytes(storage, lib));
  const size = finite(bytes) ? bytes : null;
  const why = 'The Durable Object reports its size as storage.sql.databaseSize; it is not available here.';
  out.push(size == null ? unmeasured('store_bytes', why, ctx) : signal('store_bytes', size, ctx, { detail: { source: finite(databaseSize(storage)) ? 'databaseSize' : 'page_count x page_size' } }));
  out.push(size == null ? unmeasured('store_bytes_split', why, ctx) : signal('store_bytes_split', size, ctx));
  return out;
}

// ---- the request path: a fixed-size ring in memory, and the sampled metric line --------------------------------------------
const rank = (list, q) => { const a = [...list].sort((x, y) => x - y); return a[Math.max(0, Math.ceil(q * a.length) - 1)]; };
export function newRing({ perClass = 200, classes = 32 } = {}) {
  const map = new Map();
  return {
    record(cls, ms, rows) {
      let list = map.get(cls);
      if (!list) { if (map.size >= classes) return; map.set(cls, list = []); }
      list.push({ ms: finite(ms) ? ms : 0, rows: finite(rows) ? rows : 0 }); if (list.length > perClass) list.shift();
    },
    classes: () => [...map.keys()],
    summary: (min = MIN_CLASS_SAMPLES) => [...map].filter(([, l]) => l.length >= min).map(([cls, l]) => ({ class: cls, samples: l.length, p95Ms: rank(l.map(x => x.ms), 0.95), p95Rows: rank(l.map(x => x.rows), 0.95) })),
  };
}
export const REQUEST_RING = newRing();
export function requestSignals(ring = REQUEST_RING) {
  const s = ring.summary(MIN_CLASS_SAMPLES).sort((a, b) => b.p95Ms - a.p95Ms);
  if (!s.length) return [unmeasured('req_p95_ms', `No request class has ${MIN_CLASS_SAMPLES} samples in this object yet (the ring resets when the object restarts).`, {})];
  return [signal('req_p95_ms', s[0].p95Ms, {}, { detail: { classes: s.slice(0, 5) } })];
}

export const newMeter = () => ({ statements: 0, rows: 0 });
export function sampleRate(env = {}) {
  const raw = env?.TELEMETRY_SAMPLE;
  if (raw === undefined || raw === null || String(raw).trim() === '') return 0.01;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.min(1, n) : 0.01;
}
export const sampled = (env, random = Math.random) => random() < sampleRate(env);
const num = v => (finite(v) && v >= 0 ? Math.round(v) : 0);
// One record per sampled request. Whitelisted fields only: the class is a route template (ids and free text become :id, the query string is
// never read), everything else is a number. Anything else the caller passes is ignored.
export function metricLine({ method, path, status, ms, rows, statements } = {}, date = new Date()) {
  const m = String(method || '').toUpperCase();
  const rec = { atlas_metric: 1, v: 1, ts: date.toISOString(), class: routeTemplate(path) };
  if (['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(m)) rec.method = m;
  return Object.assign(rec, { status: num(Number(status)), ms: num(ms), rows: num(rows), statements: num(statements) });
}

// ---- assembly ---------------------------------------------------------------------------------------------------------------
const ORDER = { page: 3, warn: 2, ok: 1, unmeasured: 0 };
export function assemble(signals, extra = {}) {
  const counts = { ok: 0, warn: 0, page: 0, unmeasured: 0 };
  let worst = 'unmeasured';
  for (const s of signals) { counts[s.status]++; if (ORDER[s.status] > ORDER[worst]) worst = s.status; }
  return { status: worst, counts, signals, doc: 'handoff/decisions/ATL-113-scale-telemetry.md', ...extra };
}
// The Interview-side half: what the LibraryStore Durable Object contributes (voice_runs window, store, request ring). The Worker adds the gate.
export function libraryScale(lib, { storage = null, env = {}, nowMs = Date.now(), ring = REQUEST_RING, maintenanceLagMs = null } = {}) {
  const v = collectVoice(lib, { nowMs, env });
  return { now: new Date(nowMs).toISOString(), voiceRunsTruncated: v.truncated, signals: [...voiceSignals(v, env), ...librarySignals(lib, { storage, nowMs, maintenanceLagMs, env }), ...requestSignals(ring)] };
}
// The Worker-side merge: the gate's status op plus the library's signals.
export function scaleReport({ gate, library, env = {}, nowMs = Date.now() }) {
  const signals = [...gateSignals(gate, env), ...(Array.isArray(library?.signals) ? library.signals : [])];
  return assemble(signals, { now: new Date(nowMs).toISOString(), libraryAnswered: !!library, voiceRunsTruncated: library?.voiceRunsTruncated === true });
}
