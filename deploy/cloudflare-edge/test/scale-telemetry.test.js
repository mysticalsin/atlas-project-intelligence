// ATL-113: scale telemetry. Thresholds, aggregation from synthetic voice_runs rows, the gate status op, the admin route (authz, bounded
// cost), the sampled metric line (no personal data), and the wiring. Fakes only: no paid provider, no Cloudflare resource.
import { isSwitchRead, answerSwitchRead } from './switch-skip.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Library } from './hold.js';
import { memorySql } from './sqlite.js';
import { VoiceGateCore } from '../src/voice-gate-core.js';
import { FakeStorage } from './reconnect-harness.js';
import { libraryRoutes } from '../src/library-routes.js';
import * as runs from '../src/voice-runs.js';
import * as st from '../src/scale-telemetry.js';
import { LLAMA, DEEPSEEK } from '../src/talker-capacity.js';
import { forAll } from './prop.js';
import { ENV, session } from './security-harness.js';

const T = '11111111-1111-4111-8111-111111111111';
const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const iso = ms => new Date(ms).toISOString();

// ---- thresholds -------------------------------------------------------------------------------------------------------------
test('thresholds: warn at 70% and page at 90% of the limit, exact boundaries, every row has a documented source', () => {
  assert.deepEqual(st.levels('gate_leases', 100), { limit: 100, warn: 70, page: 90 });
  assert.equal(st.statusOf('gate_leases', 69.99, 100), 'ok');
  assert.equal(st.statusOf('gate_leases', 70, 100), 'warn');
  assert.equal(st.statusOf('gate_leases', 89.99, 100), 'warn');
  assert.equal(st.statusOf('gate_leases', 90, 100), 'page');
  assert.equal(st.statusOf('gate_leases', 1000, 100), 'page');
  assert.equal(st.statusOf('gate_leases', null, 100), 'unmeasured');
  assert.equal(st.statusOf('gate_leases', NaN, 100), 'unmeasured');
  for (const [id, row] of Object.entries(st.THRESHOLDS)) {
    assert.ok(row.label && row.unit !== undefined, id);
    assert.ok(typeof row.source === 'string' && row.source.length > 10, id + ' has a source');
    assert.ok(['plan', 'platform', 'choice', 'unverified'].includes(row.basis), id + ' basis ' + row.basis);
  }
});

test('thresholds: rows the plan is silent on are marked as a choice to calibrate, and the storage limit names its source', () => {
  for (const id of ['gate_queue', 'gate_reclaims', 'ai_rate_limited', 'store_audit_tail']) assert.equal(st.THRESHOLDS[id].basis, 'choice', id);
  assert.match(st.THRESHOLDS.store_bytes.source, /durable-objects\/platform\/limits/);
  assert.equal(st.THRESHOLDS.store_bytes.limit, 10e9);
  assert.equal(st.THRESHOLDS.store_bytes_split.limit, 6e9);
});

test('queue and reclaim rows warn on the first one and page at their own absolute level', () => {
  const lv = st.levels('gate_queue', st.THRESHOLDS.gate_queue.limit({ cap: 57 }), { cap: 57 });
  assert.equal(st.statusOf('gate_queue', 0, lv.limit, lv), 'ok');
  assert.equal(st.statusOf('gate_queue', 1, lv.limit, lv), 'warn');
  assert.equal(st.statusOf('gate_queue', lv.page, lv.limit, lv), 'page');
});

// ---- the gate status op -----------------------------------------------------------------------------------------------------
const clock = (t = 1_000_000) => { const c = { t, now: () => c.t, tick: ms => { c.t += ms; } }; return c; };
test('gate status: leases, queue, max wait, rejections per minute, expired-lease reclaims, per-tenant leases, all from the one stored state', async () => {
  const c = clock(), storage = new FakeStorage(), core = new VoiceGateCore(storage, { now: c.now }), cap = 2;
  await core.acquire({ id: 'a', tenant: 't1' }, cap); await core.acquire({ id: 'b', tenant: 't2' }, cap);
  c.tick(10e3); await core.acquire({ id: 'c', tenant: 't1' }, cap); // queued: a rejection
  c.tick(30e3); await core.acquire({ id: 'd', tenant: 't2' }, cap); await core.acquire({ id: 'c', tenant: 't1' }, cap); // c asks again: not a new rejection
  const s = await core.status(cap);
  assert.equal(s.leases, 2); assert.equal(s.queue, 2); assert.equal(s.cap, 2);
  assert.equal(s.maxWaitMs, 30e3, 'the longest waiter c: queued at +10s, now +40s');
  assert.equal(s.queuedLastHour, 2, 'two distinct people were queued');
  assert.equal(s.queuedPerMin, 2 / 5, 'over the last five minutes');
  assert.deepEqual(s.tenants, { t1: 1, t2: 1 });
  assert.equal(s.reclaimsLastHour, 0);
  c.tick(21 * 60e3); // both leases expire without a heartbeat
  const later = await core.status(cap);
  assert.equal(later.reclaimsLastHour, 2, 'two expired leases reclaimed');
  assert.equal(later.leases, 0);
});

test('gate status is bounded: the per-minute counters keep at most the last hour and the state does not grow with traffic', async () => {
  const c = clock(), storage = new FakeStorage(), core = new VoiceGateCore(storage, { now: c.now });
  for (let i = 0; i < 300; i++) { await core.acquire({ id: 'x' + i, tenant: 't' }, 1); c.tick(61e3); }
  const state = await core.load();
  assert.ok(Object.keys(state.stats.m).length <= 61, 'minute buckets pruned: ' + Object.keys(state.stats.m).length);
  assert.ok(JSON.stringify(state).length < 20000);
});

test('gate status over the Durable Object: GET /status is the read-only op', () => {
  const src = readFileSync(new URL('../src/voice-gate.js', import.meta.url), 'utf8');
  assert.match(src, /request\.method === 'GET' && path === '\/status'/);
});

// ---- voice_runs aggregation -------------------------------------------------------------------------------------------------
const run = (minsAgo, { model = LLAMA, dur = 300, replies = 10, withdrawals = 0, turns = 10, rl = 0 } = {}) =>
  ({ at: iso(NOW - minsAgo * 60e3), talker_model: model, duration_s: dur, counters: JSON.stringify({ turns, replies, withdrawals, rate_limited: rl, stalls: {} }) });

test('aggregate: talker calls per session-minute observed from the rows (replies plus withdrawn retries), with a suggestion only on enough data', () => {
  const rows = Array.from({ length: 30 }, (_, i) => run(i + 1, { dur: 300, replies: 10, withdrawals: 1 })); // 11 calls / 5 min = 2.2
  const a = st.aggregateRuns(rows, { nowMs: NOW, env: {} });
  assert.equal(a.sessions, 30); assert.equal(a.sessionMinutes, 150);
  assert.equal(a.talkerCallsPerSessionMin, 2.2);
  assert.equal(a.suggestedTalkerCallsPerSession, 2.2);
  const few = st.aggregateRuns(rows.slice(0, 3), { nowMs: NOW, env: {} });
  assert.equal(few.suggestedTalkerCallsPerSession, null, 'three sessions are not enough to set a limit from');
  assert.equal(st.aggregateRuns([], { nowMs: NOW, env: {} }).talkerCallsPerSessionMin, null);
});

test('aggregate: rate_limited per model per minute over the last 15 minutes; older rows count only for the hourly figure', () => {
  const rows = [run(1, { rl: 3 }), run(5, { rl: 2 }), run(14, { rl: 1 }), run(40, { rl: 50 }), run(2, { model: DEEPSEEK, rl: 15 })];
  const a = st.aggregateRuns(rows, { nowMs: NOW, env: {} });
  const llama = a.models.find(m => m.model === LLAMA), ds = a.models.find(m => m.model === DEEPSEEK);
  assert.equal(llama.rateLimitedPerMin, 6 / 15);
  assert.equal(ds.rateLimitedPerMin, 1);
  assert.equal(llama.rateLimitedHour, 56);
});

test('aggregate: talker rpm against the account limit; the non-paid talker shares the 300 rpm pool with the analyst, DeepSeek has its own 20', () => {
  const rows = [run(3, { replies: 150, turns: 150 }), run(4, { model: DEEPSEEK, replies: 30, turns: 30 })];
  const a = st.aggregateRuns(rows, { nowMs: NOW, env: {} });
  const llama = a.models.find(m => m.model === LLAMA), ds = a.models.find(m => m.model === DEEPSEEK);
  assert.equal(llama.rpmLimit, 300); assert.equal(llama.rpm, (150 + 150) / 15, 'talker plus analyst on the shared pool');
  assert.equal(ds.rpmLimit, 20); assert.equal(ds.rpm, 30 / 15, 'DeepSeek counts talker calls only');
});

test('aggregate tolerates bad counters, bad dates and unknown models (rows come from a store, not a trusted caller)', () => {
  const rows = [{ at: 'nope', talker_model: LLAMA, duration_s: 5, counters: '{' }, { at: iso(NOW - 60e3), talker_model: '', duration_s: null, counters: null }, run(2, { model: 'mystery-model', replies: 4 })];
  const a = st.aggregateRuns(rows, { nowMs: NOW, env: {} });
  assert.ok(Number.isFinite(a.sessions));
  assert.equal(a.models.find(m => m.model === 'mystery-model').rpmLimit, null, 'no documented limit: not invented');
});

test('signals from the aggregate: rate limiting, rpm, and the calls-per-session assumption each get a status and a source', () => {
  const rows = Array.from({ length: 30 }, (_, i) => run(i + 1, { dur: 300, replies: 14, rl: 0 })); // 2.8 calls/min per session
  rows.push(run(1, { rl: 40 }));
  const sig = st.voiceSignals(st.aggregateRuns(rows, { nowMs: NOW, env: {} }), {});
  const by = Object.fromEntries(sig.map(s => [s.id, s]));
  assert.equal(by.ai_rate_limited.status, 'page'); assert.ok(by.ai_rate_limited.value >= 2);
  assert.ok(Math.abs(by.ai_talker_calls_per_session.value - 2.8) < 0.1); assert.equal(by.ai_talker_calls_per_session.limit, 2.2);
  assert.equal(by.ai_talker_calls_per_session.status, 'page', 'well above the assumption');
  assert.ok(by.ai_talker_calls_per_session.detail.suggested >= 2.7);
  for (const s of sig) assert.ok(s.source && s.basis, s.id);
  const none = st.voiceSignals(st.aggregateRuns([], { nowMs: NOW, env: {} }), {});
  assert.ok(none.every(s => s.status === 'unmeasured' && s.note), 'no rows: honest not measured, never a zero that looks healthy');
});

// ---- the library signals and bounded cost -----------------------------------------------------------------------------------
const SYSTEM = { email: 'tid:oid-1', role: 'system', tenant: T, tenantEnforced: true };
const REVIEW = JSON.stringify({ score: 90, client_value_clear: true, issues: [], recommendations: [], summary: 'Strong.' });
function metered(raw) {
  const meter = { statements: 0, rows: 0 };
  const sql = { exec: (q, ...p) => { meter.statements++; const cur = raw.exec(q, ...p); return { toArray: () => { const r = cur.toArray(); meter.rows += r.length; return r; } }; }, transactionSync: f => raw.transactionSync(f), statementTail: raw.statementTail };
  return { sql, meter };
}
let clk = 0;
const fresh = (raw = memorySql()) => new Library(raw, { now: () => iso(NOW - 3 * 864e5 + 1000 * clk++), auditKey: 'k', complete: async () => REVIEW });
function seedRuns(lib, n) {
  runs.ensure(lib);
  for (let i = 0; i < n; i++) runs.insertRun(lib, SYSTEM, { config_version: 0, config_source: 'default', config_hash: '', sandbox: 0, mode: 'full', stt_model: '@cf/deepgram/nova-3', tts_voice: 'x', talker_model: LLAMA,
    duration_s: 300, end_reason: 'client_end', counters: { turns: 5, replies: 6, rate_limited: 0 } });
}

test('library signals: audit tail, chain state, verified-through age, row counts, database size, each with a value or an honest absence', () => {
  const lib = fresh(); seedRuns(lib, 3);
  const sig = st.librarySignals(lib, { storage: { sql: { databaseSize: 7.5e9 } }, nowMs: NOW });
  const by = Object.fromEntries(sig.map(s => [s.id, s]));
  assert.equal(by.store_bytes.value, 7.5e9); assert.equal(by.store_bytes.status, 'warn'); assert.equal(by.store_bytes_split.status, 'page');
  assert.ok(by.store_audit_tail.status === 'unmeasured' || Number.isFinite(by.store_audit_tail.value));
  assert.ok(['ok', 'unmeasured', 'warn', 'page'].includes(by.store_chain.status));
  assert.equal(by.store_maintenance_lag.status, 'unmeasured'); assert.match(by.store_maintenance_lag.note, /ATL-105/);
  assert.ok(by.store_rows.detail.voice_runs >= 3, JSON.stringify(by.store_rows.detail));
  const noSize = st.librarySignals(lib, { storage: null, nowMs: NOW }).find(s => s.id === 'store_bytes');
  assert.ok(noSize.status === 'unmeasured' || noSize.value > 0, 'the Node fallback or an honest absence');
});

test('library signals: a damaged or tampered chain pages; a tail over the budget pages; the verified-through age is read from one row', () => {
  const fake = (cp, maxSeq) => ({ chainStatus: () => cp, rows: sql => (/max\(seq\)/i.test(sql) ? [{ n: maxSeq }] : /FROM audit WHERE seq/i.test(sql) ? [{ at: iso(NOW - 3600e3) }] : []) });
  const pick = (lib, id) => st.librarySignals(lib, { nowMs: NOW }).find(s => s.id === id);
  assert.equal(pick(fake({ state: 'damaged', seq: 5, n: 5, verifiedThrough: 5, damaged: { reason: 'ROW_HASH', seq: 4 } }, 5), 'store_chain').status, 'page');
  assert.equal(pick(fake({ state: 'tampered' }, 5), 'store_chain').status, 'page');
  const tail = pick(fake({ state: 'ok', seq: 100, n: 100, verifiedThrough: 100 }, 195), 'store_audit_tail');
  assert.equal(tail.value, 95); assert.equal(tail.status, 'page');
  const age = pick(fake({ state: 'ok', seq: 100, n: 100, verifiedThrough: 90 }, 100), 'store_verify_age');
  assert.equal(age.value, 3600e3); assert.equal(age.status, 'ok');
  const stale = st.librarySignals({ chainStatus: () => ({ state: 'ok', seq: 100, n: 100, verifiedThrough: 90 }), rows: sql => (/max\(seq\)/i.test(sql) ? [{ n: 100 }] : [{ at: iso(NOW - 44 * 3600e3) }]) }, { nowMs: NOW }).find(s => s.id === 'store_verify_age');
  assert.equal(stale.status, 'page', '44 h against a 48 h limit is past 90%');
});

test('bounded cost: the signals read the same number of rows with 20 voice runs or 2,000 (indexed window, row-id probes, no scans)', () => {
  const measure = n => {
    const raw = memorySql(), { sql, meter } = metered(raw), lib = fresh(sql);
    seedRuns(lib, n);
    meter.statements = 0; meter.rows = 0;
    st.librarySignals(lib, { storage: null, nowMs: NOW }); st.collectVoice(lib, { nowMs: NOW, env: {} });
    return { ...meter };
  };
  const small = measure(20), large = measure(2000);
  assert.ok(large.statements <= small.statements, `statements ${small.statements} -> ${large.statements}`);
  assert.ok(large.rows <= st.RUNS_WINDOW_ROWS + 40, `rows ${small.rows} -> ${large.rows}: the window is capped at ${st.RUNS_WINDOW_ROWS}, the rest is a handful of probes`);
});

test('the run window query is an indexed range with a limit', () => {
  assert.match(st.RUNS_WINDOW_SQL, /WHERE at >= \?/); assert.match(st.RUNS_WINDOW_SQL, /LIMIT \?/);
});

// ---- the admin route --------------------------------------------------------------------------------------------------------
async function call(lib, path, { role = 'admin', tenant = T, storage = null } = {}) {
  const headers = { 'x-atlas-user': 'a@x.test', 'x-atlas-role': role, 'x-atlas-email': 'a@x.test', 'x-atlas-tenant': tenant, 'x-atlas-tenant-enforced': '1' };
  const res = await libraryRoutes(new Request('https://atlas.test/api/library/' + path, { headers }), lib, { env: {}, storage });
  return { status: res.status, body: await res.json() };
}
test('library admin/scale: admin only (user and reviewer get 403), tenant verified, GET only', async () => {
  const lib = fresh(); seedRuns(lib, 2);
  assert.equal((await call(lib, 'admin/scale', { role: 'user' })).status, 403);
  assert.equal((await call(lib, 'admin/scale', { role: 'reviewer' })).status, 403);
  assert.equal((await call(lib, 'admin/scale', { tenant: 'not-a-tenant' })).status, 403);
  const ok = await call(lib, 'admin/scale');
  assert.equal(ok.status, 200); assert.ok(Array.isArray(ok.body.signals) && ok.body.signals.length >= 8);
  const post = await libraryRoutes(new Request('https://atlas.test/api/library/admin/scale', { method: 'POST', body: '{}', headers: { 'x-atlas-user': 'a@x.test', 'x-atlas-role': 'admin', 'x-atlas-email': 'a@x.test', 'x-atlas-tenant': T, 'x-atlas-tenant-enforced': '1', 'content-type': 'application/json' } }), lib, { env: {} });
  assert.notEqual(post.status, 200, 'a POST is not a scale read');
});

// ---- the Worker route -------------------------------------------------------------------------------------------------------
const gateStub = (status, calls = []) => ({ calls, idFromName: n => n, get: n => ({ fetch: async r => { calls.push({ n, url: r.url, method: r.method }); return new Response(JSON.stringify(status), { headers: { 'content-type': 'application/json' } }); } }) });
const libStub = (body, calls = []) => ({ calls, idFromName: n => n, get: n => ({ fetch: async r => { if (isSwitchRead(r)) return answerSwitchRead(); calls.push({ n, url: r.url, role: r.headers.get('x-atlas-role') }); return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }); } }) });
const base = { ...ENV, DATA_MODE: undefined, ATLAS_TENANT_ISOLATION: 'local-synthetic', ATLAS_ADMIN_SUBJECTS: 'user-abc', VOICE_GATE_CAP: '57', TALKER_MODEL: LLAMA };

test('Worker GET /api/admin/scale: a non-admin gets 403 and neither the gate nor the library is touched; no sign-in gets 401', async () => {
  const gc = [], lc = [], me = await session(base, { sub: 'someone-else', email: 'x@example.com' });
  const env = { ...base, VOICE_GATE: gateStub({}, gc), LIBRARY: libStub({}, lc) };
  const res = await me.go('/api/admin/scale', {}, env);
  assert.equal(res.status, 403); assert.equal(gc.length, 0); assert.equal(lc.length, 0);
  assert.equal((await me.go('/api/admin/scale', { signed: false }, env)).status, 401);
});

test('Worker GET /api/admin/scale: an admin gets gate and library signals merged, one gate read and one library read, status from the thresholds', async () => {
  const gc = [], lc = [], me = await session(base, { sub: 'user-abc', email: 'a@example.com' });
  const gate = { leases: 52, queue: 0, cap: 57, maxWaitMs: 0, queuedPerMin: 0, queuedLastHour: 0, reclaimsLastHour: 0, tenants: { [T]: 52 } };
  const lib = { signals: [{ id: 'store_chain', label: 'x', value: 0, limit: 1, status: 'ok', source: 's', basis: 'plan', unit: '' }] };
  const res = await me.go('/api/admin/scale', {}, { ...base, VOICE_GATE: gateStub(gate, gc), LIBRARY: libStub(lib, lc) });
  assert.equal(res.status, 200); const b = await res.json();
  const leases = b.signals.find(s => s.id === 'gate_leases');
  assert.equal(leases.value, 52); assert.equal(leases.limit, 57); assert.equal(leases.status, 'page', '52/57 = 91%');
  assert.ok(b.signals.find(s => s.id === 'store_chain')); assert.equal(b.status, 'page');
  assert.equal(gc.length, 1); assert.equal(gc[0].method, 'GET'); assert.match(gc[0].url, /\/status\?cap=57/);
  assert.equal(lc.length, 1); assert.match(lc[0].url, /\/api\/library\/admin\/scale$/); assert.equal(lc[0].role, 'admin');
  const text = JSON.stringify(b);
  assert.ok(!text.includes('a@example.com') && !text.includes(T), 'no email and no raw tenant id in the response');
});

test('Worker GET /api/admin/scale: a gate that does not answer, or no gate, is reported as not measured, never as healthy', async () => {
  const me = await session(base, { sub: 'user-abc' });
  const broken = { idFromName: n => n, get: () => ({ fetch: async () => { throw new Error('down'); } }) };
  const res = await me.go('/api/admin/scale', {}, { ...base, VOICE_GATE: broken, LIBRARY: libStub({ signals: [] }) });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).signals.find(s => s.id === 'gate_leases').status, 'unmeasured');
  const none = await me.go('/api/admin/scale', {}, { ...base, LIBRARY: libStub({ signals: [] }) });
  assert.equal((await none.json()).signals.find(s => s.id === 'gate_leases').status, 'unmeasured', 'no gate bound: not measured');
});

// ---- the sampled request metric line ----------------------------------------------------------------------------------------
test('sampling: TELEMETRY_SAMPLE defaults to 1%, parses a fraction, clamps, and a fixed random decides', () => {
  assert.equal(st.sampleRate({}), 0.01); assert.equal(st.sampleRate({ TELEMETRY_SAMPLE: '0.25' }), 0.25);
  assert.equal(st.sampleRate({ TELEMETRY_SAMPLE: '5' }), 1); assert.equal(st.sampleRate({ TELEMETRY_SAMPLE: '-1' }), 0.01); assert.equal(st.sampleRate({ TELEMETRY_SAMPLE: 'abc' }), 0.01);
  assert.equal(st.sampleRate({ TELEMETRY_SAMPLE: '0' }), 0);
  assert.equal(st.sampled({}, () => 0.005), true); assert.equal(st.sampled({}, () => 0.5), false); assert.equal(st.sampled({ TELEMETRY_SAMPLE: '0' }, () => 0), false);
});

test('metric line: one JSON record with the request class, duration and rows read; numbers and templates only', () => {
  const m = st.metricLine({ method: 'GET', path: '/api/library/' + 'a'.repeat(32) + '/revisions', status: 200, ms: 12.4, rows: 51, statements: 3 }, new Date(NOW));
  assert.deepEqual(m, { atlas_metric: 1, v: 1, ts: iso(NOW), class: '/api/library/:id/revisions', method: 'GET', status: 200, ms: 12, rows: 51, statements: 3 });
});

test('metric line carries no personal data: random emails, names and query strings in every input never reach it (property)', async () => {
  const lower = 'abcdefghijklmnopqrstuvwxyz', upper = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  await forAll('metric line has no personal data', r => ({ email: r.string(lower, 3, 10) + '@' + r.string(lower, 3, 8) + '.test', name: r.string(upper, 6, 12) + ' ' + r.string(lower, 5, 9), n: r.int(0, 1e6) }), ({ email, name, n }) => {
    const rec = st.metricLine({ method: 'POST', path: `/api/library/${email}/${name}?email=${email}&who=${name}`, status: 200, ms: n, rows: n, statements: n, email, name, subj: email, tenant: email, body: name }, new Date(NOW));
    const line = JSON.stringify(rec);
    assert.ok(!line.includes(email) && !line.includes(encodeURIComponent(email)), 'email leaked: ' + line);
    for (const part of name.split(' ')) assert.ok(!line.includes(part), 'name leaked: ' + line);
    assert.deepEqual(Object.keys(rec).sort(), ['atlas_metric', 'class', 'method', 'ms', 'rows', 'statements', 'status', 'ts', 'v']);
  });
});

test('metric line: bad numbers become 0, unknown methods drop, the class has at most six segments', () => {
  const m = st.metricLine({ method: 'TRACE', path: '/a/b/c/d/e/f/g/h', status: 'x', ms: -5, rows: Infinity, statements: 'q' }, new Date(NOW));
  assert.equal(m.method, undefined); assert.equal(m.ms, 0); assert.equal(m.rows, 0); assert.equal(m.statements, 0); assert.equal(m.status, 0);
  assert.equal(m.class.split('/').length, 7);
});

test('the library meter counts statements and rows read, keeps every door check, and never changes a result', () => {
  const lib = fresh(), meter = st.newMeter();
  const before = lib.rows('SELECT name FROM sqlite_master ORDER BY name').map(r => r.name);
  lib.observe(meter);
  const rows = lib.rows('SELECT name FROM sqlite_master ORDER BY name');
  assert.deepEqual(rows.map(r => r.name), before);
  assert.equal(meter.statements, 1); assert.equal(meter.rows, rows.length);
  assert.throws(() => lib.exec('CREATE TABLE door_probe (id INTEGER)'), err => err.code === 'SQL_DOOR', 'the write door still refuses an unguarded write');
});

test('request classes: the per-class ring is bounded, reports p95 duration and rows, and needs a minimum of samples', () => {
  const ring = st.newRing({ perClass: 50, classes: 4 });
  for (let i = 1; i <= 100; i++) ring.record('/api/library/:id', i, i * 2);
  ring.record('/a', 1, 1); ring.record('/b', 1, 1); ring.record('/c', 1, 1); ring.record('/d-overflow', 1, 1);
  assert.ok(ring.classes().length <= 4);
  const r = ring.summary(20).find(c => c.class === '/api/library/:id');
  assert.equal(r.samples, 50, 'only the last 50 kept'); assert.equal(r.p95Ms, 98, 'nearest rank of the last 50 (51..100)'); assert.equal(r.p95Rows, 196);
  assert.equal(ring.summary(20).find(c => c.class === '/a'), undefined, 'one sample is below the minimum');
});

test('request-path signal: the worst class p95 against the 20 ms trigger, and an honest absence before any sample', () => {
  const ring = st.newRing();
  assert.equal(st.requestSignals(ring)[0].status, 'unmeasured');
  for (let i = 0; i < 30; i++) ring.record('/api/library', 19, 10);
  const s = st.requestSignals(ring)[0];
  assert.equal(s.value, 19); assert.equal(s.limit, 20); assert.equal(s.status, 'page');
});

// ---- wiring and documents ---------------------------------------------------------------------------------------------------
test('wiring: the LibraryStore wraps its SQL in the meter and logs sampled metric lines; the Worker serves /api/admin/scale; the page has the Scale tab', () => {
  const w = readFileSync(new URL('../src/worker.js', import.meta.url), 'utf8');
  assert.match(w, /observe\(this\.meter\)/); assert.match(w, /metricLine/); assert.match(w, /sampled\(/);
  const app = readFileSync(new URL('../src/app.js', import.meta.url), 'utf8');
  assert.match(app, /\/api\/admin\/scale/);
  const ui = readFileSync(new URL('../../../src/journey-ui.js', import.meta.url), 'utf8');
  assert.match(ui, /\/api\/admin\/scale/); assert.match(ui, /not measured yet/i);
});

test('the decision doc lists every alert with its query and a runbook line, and every threshold row appears in it', () => {
  const doc = readFileSync(new URL('../../../handoff/decisions/ATL-113-scale-telemetry.md', import.meta.url), 'utf8');
  for (const id of Object.keys(st.THRESHOLDS)) assert.ok(doc.includes('`' + id + '`'), 'doc names ' + id);
  assert.match(doc, /Runbook/i); assert.match(doc, /VOICE_GATE_CAP/); assert.match(doc, /TALKER_CALLS_PER_SESSION/); assert.match(doc, /TELEMETRY_SAMPLE/);
});

test('gate line: written when a person is queued or an admission takes the leases to 70% of the cap; numbers only; never for a quiet admission', async () => {
  const { gateLine } = await import('../src/voice-gate-core.js');
  const c = clock(), core = new VoiceGateCore(new FakeStorage(), { now: c.now }), cap = 10;
  const lines = [];
  for (let i = 0; i < 12; i++) { const r = await core.acquire({ id: 'person' + i + '@x.test', tenant: T }, cap); const l = gateLine(r, cap, new Date(NOW)); if (l) lines.push(l); }
  assert.equal(lines.filter(l => l.event === 'busy').length, 4, 'leases 7, 8, 9, 10 are at or above 70%');
  const queued = lines.filter(l => l.event === 'queued');
  assert.equal(queued.length, 2); assert.deepEqual(queued[0], { atlas_gate: 1, v: 1, ts: iso(NOW), event: 'queued', leases: 10, cap: 10, pct: 100, position: 1, queue: 1 });
  assert.ok(!JSON.stringify(lines).includes('@') && !JSON.stringify(lines).includes(T));
  assert.equal(gateLine({ admitted: true, token: 'x', leases: 3 }, 10), null);
  assert.equal(gateLine(null, 10), null);
});
