// ATL-46 step 1: effectiveEnv (env OR stored) and the per-isolate loader (TTL, timeout, fail-static). A fake operator store and an injected clock:
// no network, no Cloudflare resource.
import test from 'node:test';
import assert from 'node:assert/strict';
import { effectiveEnv, effectiveValue, readOnly, aiOff, externalOff, inboundOff, egressOffNames, blockedSubject, securityFlags } from '../src/kill-switches.js';
import { loadSwitches, liveEnv, switchedEnv, rememberSwitches, tuning, normalizeSwitches, EMPTY_SWITCHES, SWITCH_TTL_MS, createIsolate, inIsolate, resetSwitchCache } from '../src/switches.js';
const fresh = e => loadSwitches(e, { wait: true }); // a read that waits for the store (the default for a stale value is to answer at once and refresh in the background)
const tick = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };

const TID = 'aaaaaaaa-0000-4000-8000-000000000001';
const HEX = 'abcdef0123456789';

// A fake operator store: `state.stored` is what GET answers; `state.mode` is ok | fail | hang | bad.
function fakeEnv(extra = {}) {
  resetSwitchCache();
  const state = { stored: {}, mode: 'ok', reads: 0, paths: [] };
  const LIBRARY = { idFromName: n => n, get: name => ({ fetch: async r => {
    state.reads++; state.paths.push(new URL(r.url).pathname + ' ' + r.method + ' ' + name + ' ' + r.headers.get('x-atlas-role'));
    if (state.mode === 'hang') return new Promise(() => {});
    if (state.mode === 'gate') { await state.gate; return new Response(JSON.stringify({ switches: state.stored }), { headers: { 'content-type': 'application/json' } }); }
    if (state.mode === 'slow') { await new Promise(r => setTimeout(r, state.delay)); return new Response(JSON.stringify({ switches: state.stored }), { headers: { 'content-type': 'application/json' } }); }
    if (state.mode === 'empty') return new Response('{}', { status: 200 });
    if (state.mode === 'array') return new Response(JSON.stringify({ switches: [] }), { status: 200 });
    if (state.mode === 'string') return new Response(JSON.stringify({ switches: 'x' }), { status: 200 });
    if (state.mode === 'fail') throw new Error('store down');
    if (state.mode === 'bad') return new Response('not json', { status: 200 });
    if (state.mode === '500') return new Response('{}', { status: 500 });
    return new Response(JSON.stringify({ switches: state.stored }), { headers: { 'content-type': 'application/json' } });
  } }) };
  return { env: { ATLAS_SYSTEM_TENANT: TID, LIBRARY, ...extra }, state };
}
function clock(t0 = 1_000_000) { const c = { t: t0 }; tuning.now = () => c.t; return c; }
function capture() { const prev = console.log, lines = []; console.log = (...a) => { lines.push(a.join(' ')); }; return { lines, restore: () => { console.log = prev; } }; }
const reset = () => { tuning.now = () => Date.now(); tuning.ttlMs = SWITCH_TTL_MS; tuning.timeoutMs = 1000; tuning.retryMs = 5000; };

test('effectiveEnv: a stored switch adds containment, an env switch on is never turned off by storage', () => {
  const env = { ATLAS_READ_ONLY: '1', ATLAS_AI_OFF: '', ORIGIN: 'https://x.test', LIBRARY: {} };
  const eff = effectiveEnv(env, { read_only: false, ai_off: true, external_off: false });
  assert.equal(readOnly(eff), true, 'env on stays on even if storage says off');
  assert.equal(eff.ATLAS_READ_ONLY, '1');
  assert.equal(aiOff(eff), true, 'stored on turns an off switch on');
  assert.equal(externalOff(eff), false); assert.equal(inboundOff(eff), false);
  assert.equal(eff.ORIGIN, 'https://x.test'); assert.equal(eff.LIBRARY, env.LIBRARY, 'every other binding is carried through unchanged');
  assert.ok(Object.isFrozen(eff));
  assert.equal(aiOff(env), false, 'the input env is not changed');
  for (const v of ['true', 'on', 'yes', 'TRUE']) assert.equal(effectiveValue({ ATLAS_AI_OFF: v }, 'ai_off', { ai_off: false }), v, 'the env spelling is kept');
});

test('effectiveEnv: lists are unions, env entries survive, stored entries are added once', () => {
  const eff = effectiveEnv({ ATLAS_EGRESS_OFF: 'teams, CRM', ATLAS_BLOCKED_SUBS: HEX + '00' }, { egress_off: ['crm', 'graph'], blocked_subs: [HEX + '11', HEX + '00'] });
  assert.deepEqual([...egressOffNames(eff)].sort(), ['crm', 'graph', 'teams']);
  assert.equal(blockedSubject(eff, HEX + '00'), true); assert.equal(blockedSubject(eff, HEX + '11'), true); assert.equal(blockedSubject(eff, 'ffffffffffffffff'), false);
  assert.equal(eff.ATLAS_BLOCKED_SUBS.split(',').length, 2, 'no duplicate');
  assert.deepEqual(effectiveEnv({}, null), {}, 'nothing stored, nothing added');
  assert.equal(Object.hasOwn(effectiveEnv({}, { read_only: false }), 'ATLAS_READ_ONLY'), false, 'an off switch does not invent a variable');
  assert.deepEqual(securityFlags(effectiveEnv({}, { ai_off: true, egress_off: ['crm'] })), ['ATLAS_AI_OFF', 'ATLAS_EGRESS_OFF'], 'the flag_state names see stored switches');
});

test('normalizeSwitches: junk becomes off, lists are cleaned and sorted', () => {
  assert.deepEqual(normalizeSwitches(null), EMPTY_SWITCHES);
  assert.deepEqual(normalizeSwitches({ read_only: 'yes', ai_off: 1, egress_off: ['CRM', 'crm', ' graph ', 7, '../x'], blocked_subs: [HEX, 'short', HEX.toUpperCase()] }),
    { read_only: false, ai_off: false, external_off: false, inbound_off: false, egress_off: ['crm', 'graph'], blocked_subs: [HEX] });
  assert.ok(Object.isFrozen(EMPTY_SWITCHES));
});

test('loadSwitches: one read inside the TTL, a new read after it, from the operator store as the system role', async () => {
  const c = clock(), { env, state } = fakeEnv(); state.stored = { ai_off: true };
  try {
    assert.equal((await loadSwitches(env)).ai_off, true);
    assert.deepEqual(state.paths, ['/api/library/kill-switches GET global system']);
    c.t += SWITCH_TTL_MS - 1; await loadSwitches(env); assert.equal(state.reads, 1, 'inside the TTL: from the cache');
    state.stored = { ai_off: false, read_only: true };
    c.t += 1; const next = await fresh(env);
    assert.equal(state.reads, 2); assert.deepEqual([next.ai_off, next.read_only], [false, true]);
  } finally { reset(); }
});

test('loadSwitches: another isolate sees a stored change within the TTL, proven with the injected clock (worst case under a minute)', async () => {
  const c = clock(), a = fakeEnv(), b = fakeEnv(), A = createIsolate(), B = createIsolate(); b.env.LIBRARY = { ...a.env.LIBRARY }; // two isolates, one store
  try {
    await inIsolate(A, () => loadSwitches(a.env)); await inIsolate(B, () => loadSwitches(b.env));
    a.state.stored = { read_only: true }; // an admin write, handled by isolate A
    await inIsolate(A, async () => { rememberSwitches(a.env, normalizeSwitches(a.state.stored)); assert.equal((await loadSwitches(a.env)).read_only, true, 'same isolate: at once'); });
    await inIsolate(B, async () => {
      assert.equal((await loadSwitches(b.env)).read_only, false, 'the other isolate has not looked yet');
      c.t += SWITCH_TTL_MS; await loadSwitches(b.env); await tick(); // the first call after the TTL answers at once and refreshes in the background
      assert.equal((await loadSwitches(b.env)).read_only, true, 'by the next call it does');
    });
    assert.ok(SWITCH_TTL_MS <= 15_000 && SWITCH_TTL_MS + 5000 < 60_000);
  } finally { reset(); }
});

test('loadSwitches: concurrent callers share one read', async () => {
  clock(); const { env, state } = fakeEnv(); state.stored = { inbound_off: true };
  try { const all = await Promise.all([loadSwitches(env), loadSwitches(env), loadSwitches(env)]); assert.equal(state.reads, 1); assert.ok(all.every(s => s.inbound_off)); } finally { reset(); }
});

test('loadSwitches: a failing store never throws, keeps the last known value (fail-static) and logs once per isolate', async () => {
  const c = clock(), cap = capture(), { env, state } = fakeEnv(); state.stored = { ai_off: true, blocked_subs: [HEX] };
  try {
    assert.equal((await loadSwitches(env)).ai_off, true);
    for (const mode of ['fail', 'bad', '500']) {
      state.mode = mode; c.t += SWITCH_TTL_MS;
      const s = await fresh(env);
      assert.equal(s.ai_off, true, mode + ': a switch that was on stays on'); assert.deepEqual(s.blocked_subs, [HEX]);
    }
    const lines = cap.lines.filter(l => l.includes('SWITCH_STORE_UNAVAILABLE'));
    assert.equal(lines.length, 1, 'logged once per isolate, not per failure');
    assert.ok(!lines[0].includes(HEX), 'no switch value in the log');
    state.mode = 'ok'; state.stored = {}; c.t += SWITCH_TTL_MS; assert.equal((await fresh(env)).ai_off, false, 'the store is back: the real value wins again');
  } finally { cap.restore(); reset(); }
});

test('loadSwitches: with no last known value a failing store means env only; the retry comes after retryMs, not on every request', async () => {
  const c = clock(), cap = capture(), { env, state } = fakeEnv(); state.mode = 'fail';
  try {
    assert.deepEqual(await loadSwitches(env), EMPTY_SWITCHES);
    await loadSwitches(env); assert.equal(state.reads, 1, 'no second read straight away');
    c.t += tuning.retryMs; await loadSwitches(env); assert.equal(state.reads, 2);
    assert.equal(cap.lines.filter(l => l.includes('SWITCH_STORE_UNAVAILABLE')).length, 1);
  } finally { cap.restore(); reset(); }
});

test('loadSwitches: a store that never answers is cut off at the timeout', async () => {
  const cap = capture(), { env, state } = fakeEnv(); state.mode = 'hang'; tuning.timeoutMs = 25;
  try {
    const t0 = Date.now(), s = await loadSwitches(env);
    assert.deepEqual(s, EMPTY_SWITCHES); assert.ok(Date.now() - t0 < 1000, 'bounded');
  } finally { cap.restore(); reset(); }
});

test('loadSwitches: nothing to read means no read and no log (no LIBRARY binding; an enforced deployment without an operator tenant)', async () => {
  const cap = capture();
  try {
    assert.deepEqual(await loadSwitches({}), EMPTY_SWITCHES);
    const { env, state } = fakeEnv({ ATLAS_SYSTEM_TENANT: '' });
    assert.deepEqual(await loadSwitches(env), EMPTY_SWITCHES); assert.equal(state.reads, 0);
    const sandbox = fakeEnv({ ATLAS_SYSTEM_TENANT: '', ATLAS_TENANT_ISOLATION: 'local-synthetic' }); sandbox.state.stored = { ai_off: true };
    assert.equal((await loadSwitches(sandbox.env)).ai_off, true, 'the no-Entra sandbox keeps its one blank tenant');
    assert.equal(cap.lines.length, 0);
  } finally { cap.restore(); }
});

test('loadSwitches: a local reader (the operator store reading its own table) is used instead of a stub call', async () => {
  clock(); const { env, state } = fakeEnv();
  try { const s = await loadSwitches(env, { local: () => ({ egress_off: ['crm'] }) }); assert.deepEqual(s.egress_off, ['crm']); assert.equal(state.reads, 0); } finally { reset(); }
});

test('liveEnv: the six switch variables follow the isolate cache, everything else is a plain copy; env on stays on', async () => {
  clock(); const { env, state } = fakeEnv({ ATLAS_READ_ONLY: '1', ORIGIN: 'https://x.test' });
  try {
    const live = liveEnv(env);
    assert.equal(live.ORIGIN, 'https://x.test'); assert.equal(live.LIBRARY, env.LIBRARY);
    assert.equal(aiOff(live), false);
    state.stored = { ai_off: true, read_only: false, egress_off: ['teams'] };
    await loadSwitches(env);
    assert.equal(aiOff(live), true, 'a holder of the object sees the refreshed value');
    assert.equal(readOnly(live), true, 'env on stays on');
    assert.deepEqual([...egressOffNames(live)], ['teams']);
    assert.equal(aiOff({ ...live }), true, 'a spread copy is a snapshot of the effective values');
    assert.equal(liveEnv(live), live, 'wrapping twice is a no-op');
    assert.equal(liveEnv({ ORIGIN: 'x' }).ORIGIN, 'x'); // no LIBRARY: returned as is
    const both = await switchedEnv(env); assert.equal(aiOff(both), true);
  } finally { reset(); }
});

// ---- review round: M1 (stale while revalidate), M2 (string key), L2 (bad answers), L3 (write generation) ----
test('M1: with a cached stale value and a slow store the call answers at once; the refresh runs in the background, once, and a later call sees it', async () => {
  const c = clock(), { env, state } = fakeEnv(); state.stored = { ai_off: true };
  try {
    await loadSwitches(env); assert.equal(state.reads, 1);
    let release; state.mode = 'gate'; state.gate = new Promise(r => { release = r; }); state.stored = { ai_off: false, read_only: true };
    c.t += SWITCH_TTL_MS;
    const waited = []; const t0 = Date.now();
    const got = await Promise.race([loadSwitches(env, { waitUntil: p => waited.push(p) }), new Promise(r => setTimeout(() => r('blocked'), 200))]);
    assert.notEqual(got, 'blocked', 'did not wait for the store'); assert.equal(got.ai_off, true, 'the cached value answers'); assert.ok(Date.now() - t0 < 150);
    await loadSwitches(env, { waitUntil: p => waited.push(p) }); await loadSwitches(env);
    assert.equal(state.reads, 2, 'one refresh in flight, no stampede'); assert.equal(waited.length, 1, 'registered with waitUntil');
    release(); await Promise.all(waited); await tick();
    const next = await loadSwitches(env); assert.deepEqual([next.ai_off, next.read_only], [false, true], 'a later call sees the refreshed value');
  } finally { reset(); }
});

test('M1: a cold isolate with no value waits for the store, bounded by the timeout', async () => {
  const { env, state } = fakeEnv(); state.stored = { inbound_off: true }; state.mode = 'slow'; state.delay = 30;
  assert.equal((await loadSwitches(env)).inbound_off, true, 'the first call waited and has the value');
});

test('M2: two different env objects with the same configuration share one store read within the TTL', async () => {
  clock(); const a = fakeEnv(), reads = () => a.state.reads;
  try {
    const other = { ...a.env, LIBRARY: { ...a.env.LIBRARY } }; // a new binding object, the same tenant and routing
    await loadSwitches(a.env); await loadSwitches(other); await loadSwitches({ ...a.env });
    assert.equal(reads(), 1);
    const elsewhere = { ...a.env, ATLAS_SYSTEM_TENANT: 'bbbbbbbb-0000-4000-8000-000000000002' };
    await loadSwitches(elsewhere); assert.equal(reads(), 2, 'another operator tenant is another cache');
    await loadSwitches({ ...a.env, LIBRARY_ROUTING: 'tenant' }); assert.equal(reads(), 3, 'another routing mode is another cache');
  } finally { reset(); }
});

test('L2: a 200 answer with no switches object, or a corrupt stored row, is a failure that keeps the last good value, never all off', async () => {
  const c = clock(), cap = capture(), { env, state } = fakeEnv(); state.stored = { ai_off: true };
  try {
    await loadSwitches(env);
    for (const mode of ['empty', 'array', 'string']) { state.mode = mode; c.t += SWITCH_TTL_MS; assert.equal((await fresh(env)).ai_off, true, mode); }
    assert.equal(cap.lines.filter(l => l.includes('SWITCH_STORE_UNAVAILABLE')).length, 1);
    const cold = fakeEnv(); cold.state.mode = 'empty'; assert.deepEqual(await loadSwitches(cold.env), EMPTY_SWITCHES);
    assert.equal(cap.lines.filter(l => l.includes('SWITCH_STORE_UNAVAILABLE')).length, 2, 'counted as a failure');
  } finally { cap.restore(); reset(); }
});

test('L3: a read that started before the latest local write does not overwrite the remembered value', async () => {
  const c = clock(), { env, state } = fakeEnv(); state.stored = {};
  try {
    await loadSwitches(env);
    let release; state.mode = 'gate'; state.gate = new Promise(r => { release = r; }); state.stored = {}; // the old value, in flight
    c.t += SWITCH_TTL_MS; const waited = []; await loadSwitches(env, { waitUntil: p => waited.push(p) });
    rememberSwitches(env, { read_only: true }); // an admin write lands while that read is out
    release(); await Promise.all(waited); await tick();
    assert.equal((await loadSwitches(env)).read_only, true, 'the write stands');
  } finally { reset(); }
});
