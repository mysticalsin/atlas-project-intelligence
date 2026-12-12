// Swarm perf hunter: properties of the REAL orb renderer (src/orb-renderer.js create(), Swarm), run in Node against a recording fake
// Canvas2D context and a manual requestAnimationFrame pump. No browser, no network.
//  1. Frame pacing: the loop's own 60 fps cap must deliver about 60 drawn frames per second on any display of 60 Hz or more.
//     Counterexample on main 5974738: a 75 Hz display drew 37.5 fps and a 144 Hz display 48 fps (the cap reset to `now` each frame).
//  2. Adaptive quality: one transient slow frame must not halve the particle count for the rest of the session, while a genuinely slow
//     device still degrades and stays degraded (no flip-flop). Counterexample on main: a single 600 ms frame after frame 100 left
//     quality at 0.7 forever.
//  3. Played-PCM-only: outside the speaking state, the bass/mid/impulse inputs cannot move a single particle.
//  4. link() equivalence with the reference algorithm, link pair indices name the linked particles, and the body stays bounded.
// Replay seeds for every counterexample live in deploy/cloudflare-edge/test/fixtures/swarm-seeds/perf/ and are replayed below.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { forAll } from './prop.js';

const require = createRequire(import.meta.url);
const { create, Swarm, SWARM } = require('../src/orb-renderer.js');
const SEEDS = new URL('../deploy/cloudflare-edge/test/fixtures/swarm-seeds/perf/', import.meta.url);

// A Canvas2D stand-in. `cost.arcMicros` busy-waits per arc() so the frame cost scales with the drawn particle count, as it does in a
// real browser; `cost.spikeMs` makes the next clearRect() (one frame) take that long once.
function fakeCanvas(cost = {}) {
  const spin = ms => { const end = performance.now() + ms; while (performance.now() < end); };
  const ctx = new Proxy({}, {
    get(_, k) {
      if (k === 'createRadialGradient') return () => ({ addColorStop() {} });
      if (k === 'arc') return () => { if (cost.arcMicros) spin(cost.arcMicros / 1000); };
      if (k === 'clearRect') return () => { if (cost.spikeMs) { const s = cost.spikeMs; cost.spikeMs = 0; spin(s); } };
      return () => {};
    },
    set() { return true; },
  });
  return { width: 0, height: 0, dataset: {}, style: {}, parentElement: null, closest: () => null, getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 515, height: 515 }), addEventListener() {}, removeEventListener() {} };
}

// Installs a manual rAF on globalThis (create() uses globalThis when there is no window) and returns a pump.
function pump() {
  let q = [], id = 0, now = 1000;
  const saved = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame];
  globalThis.requestAnimationFrame = cb => { q.push([++id, cb]); return id; };
  globalThis.cancelAnimationFrame = x => { q = q.filter(e => e[0] !== x); };
  return {
    tick(ms) { now += ms; const run = q; q = []; for (const [, cb] of run) cb(now); },
    restore() { [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] = saved; },
  };
}

function drawsPerSecond({ hz, jitter = 0, seconds = 4, seed = 1 }) {
  const p = pump(), orb = create(fakeCanvas(), { count: 200 });
  try {
    let s = seed >>> 0; const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
    for (let i = 0; i < 30; i++) p.tick(1000 / hz); // settle
    const f0 = orb.inspect().frames, ticks = Math.round(seconds * hz);
    for (let i = 0; i < ticks; i++) p.tick(1000 / hz + (rnd() * 2 - 1) * jitter);
    return (orb.inspect().frames - f0) / seconds;
  } finally { orb.destroy(); p.restore(); }
}

function spikeRun({ fastFrames = 110, spikeMs = 600, after = 200 }) {
  const p = pump(), cost = {}, orb = create(fakeCanvas(cost), { count: 200 });
  try {
    for (let i = 0; i < fastFrames; i++) p.tick(1000 / 60);
    cost.spikeMs = spikeMs; p.tick(1000 / 60);
    const degraded = orb.inspect().quality;
    for (let i = 0; i < after; i++) p.tick(1000 / 60);
    return { degraded, final: orb.inspect().quality };
  } finally { orb.destroy(); p.restore(); }
}

const seeds = kind => fs.readdirSync(SEEDS).filter(f => f.startsWith(kind) && f.endsWith('.json')).map(f => ({ file: f, ...JSON.parse(fs.readFileSync(new URL(f, SEEDS), 'utf8')) }));

test('frame pacing: about 60 drawn frames per second on 60 to 240 Hz displays', async () => {
  await forAll('orb pacing', r => ({ hz: r.pick([60, 75, 90, 100, 120, 144, 165, 240]), jitter: r.float(0, .6), seconds: 3, seed: r.int(1, 1e9) }), input => {
    const fps = drawsPerSecond(input);
    assert.ok(fps >= 58 && fps <= 61, `${input.hz} Hz display drew ${fps} fps`);
  }, { seed: 0x0f5, runs: 24 });
});

test('frame pacing replay seeds (counterexamples from main)', () => {
  const list = seeds('pacing-');
  assert.ok(list.length >= 2);
  for (const s of list) { const fps = drawsPerSecond(s.input); assert.ok(fps >= s.expect.min && fps <= s.expect.max, `${s.file}: ${fps} fps`); }
});

test('adaptive quality: one slow frame degrades, then recovers once frames are fast again', () => {
  for (const s of seeds('quality-spike-')) {
    const r = spikeRun(s.input);
    assert.equal(r.degraded, s.expect.degraded, `${s.file}: the slow frame still trips the guard`);
    assert.equal(r.final, s.expect.final, `${s.file}: quality after fast frames`);
  }
});

test('adaptive quality: a genuinely slow device degrades once and stays degraded (no flip-flop)', () => {
  const p = pump(), cost = { arcMicros: 18 }, orb = create(fakeCanvas(cost), { count: 1000 });
  try {
    const seen = [];
    for (let i = 0; i < 230; i++) { p.tick(1000 / 60); seen.push(orb.inspect().quality); }
    const changes = seen.filter((q, i) => i && q !== seen[i - 1]).length;
    assert.equal(seen.at(-1), .7, 'slow device ends degraded');
    assert.equal(changes, 1, 'quality changed exactly once');
  } finally { orb.destroy(); p.restore(); }
});

test('played-PCM-only: outside speaking, audio inputs cannot move a particle', async () => {
  await forAll('swarm ignores audio unless speaking', r => ({
    state: r.pick(Object.keys(SWARM).filter(s => s !== 'speaking')),
    steps: r.array(rr => ({ dt: rr.float(0, .12), bass: rr.float(-1, 3), mid: rr.float(-1, 3), impulse: rr.float(-1, 3) }), 5, 40),
  }), ({ state, steps }) => {
    const a = new Swarm(200), b = new Swarm(200); a.setState(state); b.setState(state);
    for (const s of steps) { a.step(s.dt, s.bass, s.mid, { impulse: s.impulse }); b.step(s.dt, 0, 0, { impulse: 0 }); }
    assert.deepEqual(a.pos, b.pos); assert.equal(a.linkCount, b.linkCount); assert.deepEqual(a.links.subarray(0, a.linkCount * 6), b.links.subarray(0, b.linkCount * 6));
  }, { seed: 0x9c3, runs: 60 });
});

// The pre-change link() search (main 5974738), kept as the reference model.
function referenceLinks(sw, bass) {
  const n = sw.count, P = sw.pos, maxL = 6000, step = Math.max(1, Math.floor(n / 600)), max = 8 / 25 * (1 + bass * .5), mx = max * max, out = [];
  if (sw.cur.lines > .01) for (let i = 0; i < n && out.length < maxL; i += step) { const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    for (let j = i + step; j < n && out.length < maxL; j += step) { const dx = P[j * 3] - x, dy = P[j * 3 + 1] - y, dz = P[j * 3 + 2] - z; if (dx * dx + dy * dy + dz * dz < mx) out.push([x, y, z, P[j * 3], P[j * 3 + 1], P[j * 3 + 2]]); } }
  return out;
}

test('link() matches the reference search, pairs name the linked particles, and the body stays bounded', async () => {
  await forAll('swarm links and bounds', r => ({
    count: r.pick([200, 1100, 2000, 2400]),
    ops: r.array(rr => rr.weighted([[6, () => ({ op: 'step', dt: rr.float(0, .1), bass: rr.float(0, 1), mid: rr.float(0, 1), impulse: rr.float(0, 1), mic: rr.float(0, 1) })],
      [1, () => ({ op: 'state', s: rr.pick(Object.keys(SWARM)) })], [1, () => ({ op: 'poke', x: rr.float(-3, 3), y: rr.float(-3, 3) })],
      [1, () => ({ op: 'drag', x: rr.float(-1, 1), y: rr.float(-1, 1) })], [1, () => ({ op: 'pulse' })]])(), 3, 30),
  }), ({ count, ops }) => {
    const sw = new Swarm(count);
    for (const o of ops) {
      if (o.op === 'state') sw.setState(o.s); else if (o.op === 'poke') sw.poke(o.x, o.y); else if (o.op === 'drag') sw.drag(o.x, o.y); else if (o.op === 'pulse') sw.pulse();
      else {
        const before = new Float32Array(sw.pos), b = sw.state === 'speaking' ? Math.max(0, Math.min(1, o.bass)) * .45 : 0;
        sw.step(o.dt, o.bass, o.mid, { impulse: o.impulse, mic: o.mic });
        if (o.dt > 0) {
          const saved = sw.pos; sw.pos = new Float32Array(saved); const ref = referenceLinks(sw, b); sw.pos = saved;
          assert.equal(sw.linkCount, ref.length);
          assert.deepEqual([...sw.links.subarray(0, sw.linkCount * 6)], ref.flat().map(v => Math.fround(v)));
          if (sw.linkPairs) for (let c = 0; c < sw.linkCount; c++) for (let k = 0; k < 2; k++) for (let a = 0; a < 3; a++)
            assert.equal(sw.links[c * 6 + k * 3 + a], sw.pos[sw.linkPairs[c * 2 + k] * 3 + a]);
        } else assert.deepEqual(sw.pos, before);
      }
      assert.ok(sw.linkCount <= 6000 && sw.electrons.length <= 11);
      for (const v of sw.pos) assert.ok(Number.isFinite(v));
      assert.ok(sw.bounds() < 1.6, `bounds ${sw.bounds()}`);
    }
  }, { seed: 0x11c, runs: 40 });
});
