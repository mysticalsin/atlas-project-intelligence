// ATL-109: the voice admission gate. The logic is a pure module over a storage object (a SQLite-backed Durable Object in production),
// so these tests need no Workers runtime. Fakes only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { VoiceGateCore, LEASE_TTL_MS, HEARTBEAT_MS, QUEUE_TTL_MS, SHARE, AVG_SESSION_MIN, queuedFrame } from '../src/voice-gate-core.js';
import { FakeStorage } from './reconnect-harness.js';
import { ENV, session } from './security-harness.js';

const clock = (t = 1_000_000) => { const c = { t, now: () => c.t, tick: ms => { c.t += ms; } }; return c; };
const gate = (cap, { storage = new FakeStorage(), c = clock() } = {}) => ({ c, storage, core: new VoiceGateCore(storage, { now: c.now }), cap });
const ask = (g, id, tenant = 't1', extra = {}) => g.core.acquire({ id, tenant, ...extra }, g.cap);

test('constants: 20 minute lease, 60 second heartbeat, 60% fair share, 15 minute average session', () => {
  assert.deepEqual([LEASE_TTL_MS, HEARTBEAT_MS, SHARE, AVG_SESSION_MIN], [20 * 60e3, 60e3, 0.6, 15]);
  assert.ok(HEARTBEAT_MS * 3 < LEASE_TTL_MS && QUEUE_TTL_MS > 0);
});

test('cap 2, start 3: the third is queued at position 1 with an honest estimate, never admitted', async () => {
  const g = gate(2);
  const a = await ask(g, 'a'), b = await ask(g, 'b'), c = await ask(g, 'c');
  assert.equal(a.admitted, true); assert.equal(b.admitted, true);
  assert.equal(c.admitted, false); assert.equal(c.queued, true); assert.equal(c.position, 1);
  assert.equal(c.etaMinutes, Math.ceil(1 * AVG_SESSION_MIN / 2), 'position x average session / cap');
  const d = await ask(g, 'd'); assert.equal(d.position, 2); assert.equal(d.etaMinutes, Math.ceil(2 * 15 / 2));
  assert.equal((await ask(g, 'c')).position, 1, 'asking again keeps the place');
  assert.equal((await g.core.status(g.cap)).leases, 2);
});

test('release frees a slot and the next in the queue gets it, in order', async () => {
  const g = gate(2);
  const a = await ask(g, 'a'); await ask(g, 'b'); await ask(g, 'c'); await ask(g, 'd');
  assert.equal((await ask(g, 'd')).admitted, false);
  await g.core.release('a', a.token);
  assert.equal((await ask(g, 'd')).admitted, false, 'd is behind c');
  assert.equal((await ask(g, 'c')).admitted, true, 'c was first in the queue');
  assert.equal((await ask(g, 'd')).position, 1);
  assert.equal((await g.core.status(g.cap)).leases, 2);
});

test('an expired lease is reclaimed, a live one is not', async () => {
  const g = gate(1);
  const a = await ask(g, 'a');
  assert.equal((await ask(g, 'b')).admitted, false);
  g.c.tick(LEASE_TTL_MS - 1);
  assert.equal((await ask(g, 'b')).admitted, false, 'still inside the TTL');
  g.c.tick(2);
  const b = await ask(g, 'b'); assert.equal(b.admitted, true, 'a never heartbeat: reclaimed');
  assert.equal((await g.core.heartbeat('a', a.token)).ok, false, 'a is gone');
});

test('a heartbeat keeps a lease alive past the TTL', async () => {
  const g = gate(1);
  const a = await ask(g, 'a');
  for (let i = 0; i < 25; i++) { g.c.tick(HEARTBEAT_MS); assert.equal((await g.core.heartbeat('a', a.token)).ok, true); } // 25 minutes
  assert.ok(g.c.now() - 1_000_000 > LEASE_TTL_MS);
  assert.equal((await ask(g, 'b')).admitted, false, 'a is still holding the slot');
  assert.equal((await g.core.heartbeat('nobody', 'x')).ok, false);
});

test('double release is idempotent, and a stale token never frees a newer lease', async () => {
  const g = gate(1);
  const a = await ask(g, 'a');
  assert.equal((await g.core.release('a', a.token)).released, true);
  assert.equal((await g.core.release('a', a.token)).released, false);
  const again = await ask(g, 'a'); // the same person starts again (a new window)
  const old = again.token; const newest = await ask(g, 'a'); // newest window wins: same lease, new token
  assert.equal(newest.admitted, true); assert.notEqual(newest.token, old);
  assert.equal((await g.core.release('a', old)).released, false, 'the replaced window cannot free the newer lease');
  assert.equal((await g.core.status(g.cap)).leases, 1);
  assert.equal((await g.core.release('a', newest.token)).released, true);
  assert.equal((await g.core.status(g.cap)).leases, 0);
  assert.equal((await g.core.release('ghost', 'x')).released, false);
});

test('fair share: a tenant alone may use the whole cap; a second tenant takes free slots without waiting', async () => {
  const g = gate(10);
  for (let i = 0; i < 6; i++) assert.equal((await ask(g, 'A' + i, 'A')).admitted, true);
  assert.equal((await ask(g, 'A6', 'A')).admitted, true, 'nobody else waits: A may go above 60%');
  assert.equal((await ask(g, 'B0', 'B')).admitted, true);
  assert.equal((await g.core.status(10)).leases, 8);
});

test('fair share holds a head-of-queue tenant back while another tenant waits behind it', async () => {
  const g = gate(10);
  for (let i = 0; i < 6; i++) await ask(g, 'A' + i, 'A'); // A at 60%
  for (let i = 0; i < 3; i++) await ask(g, 'B' + i, 'B'); // 9 used, 1 free
  const a6 = await ask(g, 'A6', 'A');
  assert.equal(a6.admitted, true, 'one free slot and nobody else waiting: A takes it (10th)');
  const g2 = gate(10);
  for (let i = 0; i < 6; i++) await ask(g2, 'A' + i, 'A');
  for (let i = 0; i < 3; i++) await ask(g2, 'B' + i, 'B');
  const filler = await ask(g2, 'C0', 'C'); assert.equal(filler.admitted, true); // full: 10 of 10
  const qa = await ask(g2, 'A6', 'A'), qb = await ask(g2, 'B3', 'B'); // A first, B second, both queued
  assert.deepEqual([qa.queued, qb.queued, qa.position, qb.position], [true, true, 1, 2]);
  await g2.core.release('C0', filler.token); // one slot frees
  assert.equal((await ask(g2, 'A6', 'A')).admitted, false, 'A is at its 60% and B waits: A does not take the slot');
  assert.equal((await ask(g2, 'B3', 'B')).admitted, true, 'B gets it although it queued second');
});

test('queue entries that stop asking are dropped, so a closed tab never blocks the line', async () => {
  const g = gate(1);
  await ask(g, 'a'); await ask(g, 'b'); await ask(g, 'c');
  g.c.tick(QUEUE_TTL_MS - 1); await ask(g, 'c');
  g.c.tick(2); // b has not asked again for a while; c has
  const status = await g.core.status(g.cap);
  assert.equal(status.queue, 1);
  assert.equal((await ask(g, 'c')).position, 1);
});

test('the gate state survives a restart of the object (storage, not memory)', async () => {
  const storage = new FakeStorage(), c = clock();
  const first = new VoiceGateCore(storage, { now: c.now });
  const a = await first.acquire({ id: 'a', tenant: 't' }, 1); await first.acquire({ id: 'b', tenant: 't' }, 1);
  const second = new VoiceGateCore(storage, { now: c.now }); // a new instance: the Durable Object was evicted
  assert.equal((await second.status(1)).leases, 1); assert.equal((await second.status(1)).queue, 1);
  assert.equal((await second.acquire({ id: 'b', tenant: 't' }, 1)).position, 1);
  assert.equal((await second.heartbeat('a', a.token)).ok, true);
  assert.equal((await second.release('a', a.token)).released, true);
  assert.equal((await new VoiceGateCore(storage, { now: c.now }).acquire({ id: 'b', tenant: 't' }, 1)).admitted, true);
});

test('sandbox sessions count against the cap like any other', async () => {
  const g = gate(1);
  assert.equal((await ask(g, 'admin', 't', { sandbox: true })).admitted, true);
  const r = await ask(g, 'x'); assert.equal(r.queued, true);
  const s = await ask(g, 'admin2', 't', { sandbox: true }); assert.equal(s.queued, true, 'an admin gets the same honest wait');
});

test('cap lowered below the current leases: nothing is cut, new asks wait', async () => {
  const g = gate(3); await ask(g, 'a'); await ask(g, 'b'); await ask(g, 'c');
  const r = await g.core.acquire({ id: 'd', tenant: 't1' }, 1);
  assert.equal(r.queued, true); assert.equal((await g.core.status(1)).leases, 3);
});

test('queuedFrame: the typed frame and the close reason the browser reads', () => {
  const f = queuedFrame({ position: 3, etaMinutes: 8 });
  assert.deepEqual(f.message, { type: 'queued', position: 3, etaMinutes: 8 });
  assert.deepEqual([f.code, f.reason], [1013, 'queued']);
});

// ---- Worker wiring ---------------------------------------------------------------------------------------------------------
const stub = fn => { const calls = []; return { calls, idFromName: n => ({ n }), get: id => ({ fetch: async r => { const body = r.method === 'POST' ? await r.json() : null; calls.push({ id: id.n, path: new URL(r.url).pathname, body }); return fn(new URL(r.url).pathname, body); } }) }; };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
const voiceEnv = (gateStub, interview, extra = {}) => ({ ...ENV, DATA_MODE: undefined, ATLAS_TENANT_ISOLATION: 'local-synthetic', TALKER_MODEL: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', INTERVIEW: interview, VOICE_GATE: gateStub, VOICE_GATE_CAP: '2', ...extra });
const wsHeaders = { Upgrade: 'websocket', Origin: ENV.ORIGIN };

test('the Worker asks the gate before the Interview object and passes the lease on; one global gate object', async () => {
  const me = await session(), gs = stub(() => json({ admitted: true, token: 'tok-1' }));
  const iv = []; const interview = { idFromName: n => n, get: () => ({ fetch: async r => { iv.push(r.headers.get('x-atlas-lease')); return new Response('ok'); } }) };
  const res = await me.go('/api/voice', { headers: wsHeaders }, voiceEnv(gs, interview));
  assert.equal(res.status, 200);
  assert.equal(gs.calls[0].id, 'gate'); assert.equal(gs.calls[0].path, '/acquire'); assert.equal(gs.calls[0].body.cap, 2);
  assert.ok(gs.calls[0].body.id && !gs.calls[0].body.id.includes('@'), 'a derived id, not an email');
  assert.equal(iv[0], 'tok-1');
});

test('above the cap: a typed queued reply with position and eta, and the Interview object is never called', async () => {
  const me = await session(), gs = stub(() => json({ admitted: false, queued: true, position: 3, etaMinutes: 8 }));
  const iv = []; const interview = { idFromName: n => n, get: () => ({ fetch: async r => { iv.push(r); return new Response('ok'); } }) };
  const res = await me.go('/api/voice', { headers: wsHeaders }, voiceEnv(gs, interview));
  assert.equal(res.status, 429); assert.ok(res.headers.get('retry-after'));
  const body = await res.json();
  assert.deepEqual([body.code, body.queued, body.position, body.etaMinutes], ['queued', true, 3, 8]);
  assert.equal(iv.length, 0, 'no interview was started');
});

test('the gate being down is an honest 503 before any interview, and a failed interview start gives the lease back', async () => {
  const me = await session(), down = stub(() => { throw new Error('gate down'); });
  const iv = []; const interview = { idFromName: n => n, get: () => ({ fetch: async r => { iv.push(r); return new Response('ok'); } }) };
  const r1 = await me.go('/api/voice', { headers: wsHeaders }, voiceEnv(down, interview));
  assert.equal(r1.status, 503); assert.equal((await r1.json()).code, 'GATE_UNAVAILABLE'); assert.equal(iv.length, 0);
  const gs = stub(p => json(p === '/acquire' ? { admitted: true, token: 'tok-9' } : { released: true }));
  const broken = { idFromName: n => n, get: () => ({ fetch: async () => { throw new Error('boom'); } }) };
  await me.go('/api/voice', { headers: wsHeaders }, voiceEnv(gs, broken)).catch(() => {});
  assert.ok(gs.calls.some(c => c.path === '/release' && c.body.token === 'tok-9'), 'the lease went back');
});

test('wiring: wrangler binds VOICE_GATE with a SQLite migration; worker.js exports the class and heartbeats from the Interview object', () => {
  const w = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  assert.match(w, /"name":\s*"VOICE_GATE",\s*"class_name":\s*"VoiceGate"/);
  assert.match(w, /"tag":\s*"v3",\s*"new_sqlite_classes":\s*\["VoiceGate"\]/);
  const worker = readFileSync(new URL('../src/worker.js', import.meta.url), 'utf8');
  assert.match(worker, /export \{ VoiceGate \} from '\.\/voice-gate\.js'/);
  assert.match(worker, /HEARTBEAT_MS/); assert.match(worker, /gateCall\('heartbeat'\)/); assert.match(worker, /gateCall\('release'\)/);
  const doc = readFileSync(new URL('../../../handoff/CONFIGURATION.md', import.meta.url), 'utf8');
  assert.match(doc, /VoiceGate/); assert.match(doc, /VOICE_GATE_CAP/);
});
