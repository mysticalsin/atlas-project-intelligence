// Swarm session: the voice gate lease across several windows of one person (ATL-109 gate, newest-window SessionSlot). The real
// worker.js Interview object and the real VoiceGate object, with two stubs only: cloudflare:workers (the DurableObject base class) and
// the built page. The invariants: at most one live interview per person, and while one is live the gate counts it (holds the person's
// lease), so the cap is never exceeded; once every window is gone the lease is given back (nothing leaks until the 20 minute reclaim).
// Counterexample (seed lease-order-race): window A acquires, window B acquires (the gate rotates the token: A's is stale), B reaches the
// Interview object first and goes live, then A arrives and replaces B; B's close released the CURRENT token, so A ran uncounted.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';
import { forAll } from './prop.js';

registerHooks({
  resolve(spec, ctx, next) {
    if (spec === 'cloudflare:workers') return { url: 'data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }', shortCircuit: true };
    if (spec.endsWith('.html')) return { url: 'data:text/javascript,export default "";', shortCircuit: true };
    return next(spec, ctx);
  },
});
const { Interview, VoiceGate } = await import('../src/worker.js');
const { HEARTBEAT_MS } = await import('../src/voice-gate-core.js');

// workerd accepts a 101 response carrying the client socket; undici refuses any status below 200.
const RealResponse = globalThis.Response;
globalThis.Response = Object.setPrototypeOf(function Response(body, init = {}) {
  return init.status === 101 ? { status: 101, ok: false, webSocket: init.webSocket } : new RealResponse(body, init);
}, RealResponse);
class Sock {
  constructor() { this.listeners = {}; this.sent = []; this.closed = false; }
  accept() {}
  addEventListener(type, f) { (this.listeners[type] ||= []).push(f); }
  send(x) { if (this.closed) throw new Error('closed'); this.sent.push(x); }
  close() { if (this.closed) return; this.closed = true; queueMicrotask(() => this.fire('close')); } // the browser answers the close frame
  fire(type) { for (const f of this.listeners[type] || []) f({}); }
}
globalThis.WebSocketPair = class { constructor() { const client = new Sock(), server = new Sock(); client.peer = server; Object.assign(this, { 0: client, 1: server }); } };
const metricLog = console.log; console.log = line => { if (!String(line).includes('atlas_metric')) metricLog(line); }; // session metrics: numbers only, not needed here

const memStorage = () => {
  const m = new Map();
  return { m, get: async k => structuredClone(m.get(k)), put: async (k, v) => { if (typeof k === 'object') for (const [a, b] of Object.entries(k)) m.set(a, structuredClone(b)); else m.set(k, structuredClone(v)); }, delete: async k => m.delete(k) };
};
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(r => setImmediate(r)); };

// One person (one Interview object) and the one global gate.
function world() {
  const waits = [], gate = new VoiceGate({ storage: memStorage(), waitUntil: p => waits.push(p) }, {});
  const env = { VOICE_GATE: { idFromName: n => n, get: () => ({ fetch: req => gate.fetch(req) }) } };
  const storage = memStorage(); let parkNext = null;
  const get = storage.get; storage.get = k => { const p = parkNext; parkNext = null; return p ? p.then(() => get(k)) : get(k); }; // a slow first read
  const io = new Interview({ storage, waitUntil: p => waits.push(Promise.resolve(p).catch(() => {})) }, env);
  const leaseId = 'lease-person-1';
  const acquire = async () => (await (await gate.fetch(new RealRequest('https://atlas.internal/acquire', { method: 'POST', body: JSON.stringify({ id: leaseId, tenant: 't1', cap: 5 }) }))).json()).token;
  const connect = (token, park = null) => { parkNext = park; return io.fetch(new RealRequest('https://atlas.internal/api/voice', { headers: { 'x-atlas-user': 'person-1', 'x-atlas-tenant': 't1', 'x-atlas-csrf': 'tok', 'x-atlas-lease': token, 'x-atlas-lease-id': leaseId } })); };
  const lease = async () => (await gate.core.load()).leases[leaseId] || null;
  const live = () => (io.slot.session?.alive ? 1 : 0);
  return { gate, io, acquire, connect, lease, live, settle: async () => { await settle(); await Promise.all(waits.splice(0)); await settle(); } };
}
const RealRequest = globalThis.Request;

async function counted(w, where) {
  assert.ok(w.live() <= 1, where + ': more than one live interview');
  if (w.live()) assert.ok(await w.lease(), where + ': an interview is live but the voice gate holds no lease for the person (the cap can be exceeded)');
}

test('two windows of one person whose connects reach the Interview object in the other order than the gate admitted them: the live one stays counted', async () => {
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    const w = world();
    const tA = await w.acquire(), tB = await w.acquire(); // B is the newest window: A's token is stale now
    let unpark; const park = new Promise(r => { unpark = r; });
    const a = w.connect(tA, park); // A's object is slow before the slot (resolving its interaction config)
    const b = await w.connect(tB); await w.settle();
    await counted(w, 'after B connected');
    unpark(); const ra = await a; await w.settle();
    assert.equal(ra.status, 101);
    await counted(w, 'after A arrived late');
    for (const res of [ra, b]) res.webSocket.peer.fire('close'); // both windows go away
    await w.settle();
    assert.equal(w.live(), 0);
    assert.equal(await w.lease(), null, 'the lease is given back once every window is gone');
  } finally { mock.timers.reset(); }
});

// Random schedules of 2 to 4 windows: acquire, arrive (maybe slow), unpark, the browser closing its socket, heartbeats. After every step
// at most one interview is live and a live one is counted; at the end, with every window closed, the lease is free.
test('property: any order of acquires, arrivals, slow objects, closes and heartbeats keeps the person counted once (seed 7301)', async () => {
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    await forAll('session lease 7301', r => ({ n: r.int(2, 4), picks: r.array(rr => rr.next(), 40, 40), slow: r.array(rr => rr.bool(0.5), 4, 4) }), async c => {
      const w = world(), win = Array.from({ length: c.n }, (_, i) => ({ i, state: 'idle' }));
      const step = async x => {
        const can = win.flatMap(v => v.state === 'idle' ? [['acquire', v]] : v.state === 'acquired' ? [['arrive', v]] : v.state === 'parked' ? [['unpark', v]] : v.state === 'open' ? [['close', v]] : []);
        if (!can.length) return false;
        const [op, v] = can[Math.floor(x * (can.length + 1)) % (can.length + 1)] ?? ['beat', null];
        if (op === 'acquire') { v.token = await w.acquire(); v.state = 'acquired'; }
        else if (op === 'arrive') {
          if (c.slow[v.i]) { const p = new Promise(res => { v.unpark = res; }); v.done = w.connect(v.token, p); v.state = 'parked'; }
          else { v.res = await w.connect(v.token); v.state = 'open'; }
        } else if (op === 'unpark') { v.unpark(); v.res = await v.done; v.state = 'open'; }
        else if (op === 'close') { v.res.webSocket.peer.fire('close'); v.state = 'closed'; }
        else mock.timers.tick(HEARTBEAT_MS);
        await w.settle(); await counted(w, `after ${op}${v ? ' ' + v.i : ''}`);
        return true;
      };
      for (const x of c.picks) if (!(await step(x))) break;
      for (const v of win) { // finish every window: the ones still waiting arrive, then every window closes
        if (v.state === 'idle') { v.token = await w.acquire(); v.state = 'acquired'; }
        if (v.state === 'acquired') { v.res = await w.connect(v.token); v.state = 'open'; }
        if (v.state === 'parked') { v.unpark(); v.res = await v.done; v.state = 'open'; }
        await w.settle(); await counted(w, 'finishing ' + v.i);
      }
      for (const v of win) if (v.state === 'open') v.res.webSocket.peer.fire('close');
      await w.settle();
      assert.equal(w.live(), 0);
      assert.equal(await w.lease(), null, 'every window is gone but the lease is still held');
    }, { seed: 7301, runs: 150 });
  } finally { mock.timers.reset(); }
});

// The saved counterexample, replayed as a schedule.
test('replay: every lease seed under fixtures/swarm-seeds/session keeps the person counted once', async () => {
  const dir = new URL('./fixtures/swarm-seeds/session/', import.meta.url);
  const seeds = readdirSync(dir).filter(f => f.startsWith('lease-')).map(f => JSON.parse(readFileSync(new URL(f, dir), 'utf8')));
  assert.ok(seeds.length >= 1);
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    for (const seed of seeds) {
      const w = world(), win = {};
      for (const [op, name] of seed.schedule) {
        const v = (win[name] ||= {});
        if (op === 'acquire') v.token = await w.acquire();
        else if (op === 'arriveSlow') { const p = new Promise(res => { v.unpark = res; }); v.done = w.connect(v.token, p); }
        else if (op === 'arrive') v.res = await w.connect(v.token);
        else if (op === 'unpark') { v.unpark(); v.res = await v.done; }
        else if (op === 'close') v.res.webSocket.peer.fire('close');
        else if (op === 'beat') mock.timers.tick(HEARTBEAT_MS);
        await w.settle(); await counted(w, `${seed.name}: after ${op} ${name}`);
      }
      assert.equal(w.live(), 0, seed.name);
      assert.equal(await w.lease(), null, seed.name + ': the lease leaked');
    }
  } finally { mock.timers.reset(); }
});
