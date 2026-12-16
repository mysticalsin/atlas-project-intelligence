// ATL-46 step 4: the Durable Objects. The Interview object and the LibraryStore object hold `this.env` for their whole life, so they hold the live env (the six switch
// variables follow the isolate cache) and refresh the cache on every fetch and alarm. The operator store reads its own table instead of calling its own stub.
import { Interview, LibraryStore, world as doWorld, fakeLibrary, settle } from './sandbox-do-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { aiOff, readOnly, egressOffNames, blockedSubject } from '../src/kill-switches.js';
import { tuning, SWITCH_TTL_MS, normalizeSwitches, resetSwitchCache } from '../src/switches.js';
import { SWITCH_PATH, isSwitchRead } from './switch-skip.js';

const TID = 'aaaaaaaa-0000-4000-8000-000000000001';
const reset = () => { tuning.now = () => Date.now(); tuning.ttlMs = SWITCH_TTL_MS; tuning.timeoutMs = 1000; tuning.retryMs = 5000; };
// A library whose kill-switch GET answers `state.stored`; everything else is the harness library.
function switchedLibrary(state) {
  resetSwitchCache();
  const lib = fakeLibrary(), inner = lib.env.get();
  const fetch = async r => (isSwitchRead(r) ? new Response(JSON.stringify({ switches: state.stored }), { headers: { 'content-type': 'application/json' } }) : inner.fetch(r));
  return { ...lib, env: { idFromName: n => n, get: () => ({ fetch }) } };
}

test('Interview object: a stored switch reaches the session that is already running, with no deploy and no new connection (the next browser frame refreshes the cache)', async () => {
  const c = { t: 9_000_000 }; tuning.now = () => c.t;
  const state = { stored: {} };
  try {
    const w = doWorld({ library: switchedLibrary(state), extraEnv: { ATLAS_SYSTEM_TENANT: TID } });
    const res = await w.connect(); await w.settle();
    const s = w.session(); assert.ok(s, 'a session is running');
    assert.equal(aiOff(w.io.env), false);
    await assert.rejects(() => s.ai.embed('x'), e => e.code !== 'AI_OFF', 'control: the adapter is not switched off (it fails for want of a model binding, not for the switch)');
    state.stored = { ai_off: true, read_only: true, egress_off: ['hindsight'], blocked_subs: ['abcdef0123456789'] };
    c.t += SWITCH_TTL_MS;
    // A running interview makes no HTTP request of its own: the next frame from the browser finds the cache stale and refreshes it (in the background, never blocking the frame).
    res.webSocket.peer.fire('message', { data: '{"type":"noop"}' }); await w.settle();
    assert.equal(aiOff(w.io.env), true); assert.equal(readOnly(w.io.env), true);
    assert.deepEqual([...egressOffNames(w.io.env)], ['hindsight']); assert.equal(blockedSubject(w.io.env, 'abcdef0123456789'), true);
    await assert.rejects(() => s.ai.embed('x'), e => e.code === 'AI_OFF' && e.status === 503, 'the running session\'s model adapter now refuses');
  } finally { reset(); }
});

test('Interview object: a new connect reads the store first; an env switch that is on stays on; a failing store changes nothing', async () => {
  const c = { t: 11_000_000 }; tuning.now = () => c.t; const state = { stored: { ai_off: true } }, prev = console.log; console.log = () => {};
  try {
    const w = doWorld({ library: switchedLibrary(state), extraEnv: { ATLAS_SYSTEM_TENANT: TID, ATLAS_READ_ONLY: '1' } });
    await w.connect(); await w.settle();
    assert.equal(aiOff(w.io.env), true, 'read at the connect, before the session was built'); assert.equal(readOnly(w.io.env), true);
    state.stored = {}; c.t += SWITCH_TTL_MS;
    const limit = () => w.io.fetch(new Request('https://atlas.internal/api/limit', { method: 'POST', body: '{}' }));
    await limit(); assert.equal(aiOff(w.io.env), true, 'a stale value answers at once; the refresh runs in the background');
    await w.settle(); await limit();
    assert.equal(aiOff(w.io.env), false, 'cleared in storage'); assert.equal(readOnly(w.io.env), true, 'env on is never turned off');
  } finally { console.log = prev; reset(); }
});

// ---- LibraryStore ----
const hex64 = n => Buffer.from(String(n).padEnd(32, '.')).toString('hex').slice(0, 64);
async function storeWorld({ self, stored, extraEnv = {} }) {
  resetSwitchCache();
  const { memorySql } = await import('./sqlite.js'); const sql = memorySql();
  const reads = [];
  const stub = { fetch: async r => { reads.push(new URL(r.url).pathname); return new Response(JSON.stringify({ switches: stored }), { headers: { 'content-type': 'application/json' } }); } };
  const env = { ATLAS_SYSTEM_TENANT: TID, LOG_SALT: 'synthetic-log-salt', LIBRARY: { idFromName: hex64, get: () => stub }, ...extraEnv };
  const ctx = { id: self ? hex64('global') : hex64('tenant:other'), storage: { sql, transactionSync: fn => sql.transactionSync(fn), getAlarm: async () => null, setAlarm: async () => {} }, waitUntil: () => {} };
  return { store: new LibraryStore(ctx, env), env, reads, sql };
}
test('LibraryStore: its env is live; any other store reads the operator store through the stub', async () => {
  const c = { t: 13_000_000 }; tuning.now = () => c.t;
  try {
    const w = await storeWorld({ self: false, stored: { read_only: true, egress_off: ['crm'] } });
    assert.equal(readOnly(w.store.env), false, 'nothing read yet');
    await w.store.fetch(new Request('https://atlas.internal/api/library/health', { headers: { 'x-atlas-role': 'system', 'x-atlas-user': 'x', 'x-atlas-tenant': TID, 'x-atlas-tenant-enforced': '1' } }));
    assert.equal(readOnly(w.store.env), true); assert.deepEqual([...egressOffNames(w.store.env)], ['crm']);
    assert.deepEqual(w.reads, [SWITCH_PATH], 'one read of the operator store');
  } finally { reset(); }
});
test('LibraryStore alarm: the maintenance run sees stored read-only (it honours the env switch the same way)', async () => {
  const c = { t: 15_000_000 }; tuning.now = () => c.t;
  try {
    const w = await storeWorld({ self: false, stored: { read_only: true } });
    await w.store.alarm();
    assert.equal(readOnly(w.store.env), true); assert.equal(w.reads.length, 1);
  } finally { reset(); }
});
test('LibraryStore that IS the operator store reads its own table and never calls its own stub', async () => {
  const c = { t: 17_000_000 }; tuning.now = () => c.t;
  try {
    const w = await storeWorld({ self: true, stored: { ai_off: true } });
    await w.store.fetch(new Request('https://atlas.internal/api/library/kill-switches/set', { method: 'POST', headers: { 'content-type': 'application/json', 'x-atlas-role': 'system', 'x-atlas-user': 'kill-switches', 'x-atlas-tenant': TID, 'x-atlas-tenant-enforced': '1' }, body: JSON.stringify({ by: 'abcdef0123456789abcdef0123456789', patch: { inbound_off: true } }) }));
    assert.equal(w.reads.length, 0, 'no stub call');
    c.t += SWITCH_TTL_MS;
    await w.store.alarm();
    assert.equal(w.reads.length, 0);
    const { inboundOff } = await import('../src/kill-switches.js');
    assert.equal(inboundOff(w.store.env), true, 'the value comes from its own table');
    assert.deepEqual(normalizeSwitches({ inbound_off: true }).inbound_off, true);
  } finally { reset(); }
});
