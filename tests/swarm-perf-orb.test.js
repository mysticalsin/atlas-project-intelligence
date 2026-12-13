// Swarm perf hunter: properties of the REAL orb renderer (src/orb-renderer.js create(), Swarm), run in Node against a recording fake
// Canvas2D context and a manual requestAnimationFrame pump. No browser, no network.
//  1. Frame pacing: the loop's own 60 fps cap must deliver about 60 drawn frames per second on any display of 60 Hz or more.
//     Counterexample on main 5974738: a 75 Hz display drew 37.5 fps and a 144 Hz display 48 fps (the cap reset to `now` each frame).
//  2. Adaptive quality: one transient slow frame must not halve the particle count for the rest of the session, while a genuinely slow
//     device still degrades and stays degraded (no flip-flop). Counterexample on main: a single 600 ms frame after frame 100 left
//     quality at 0.7 forever. Round 2: this must hold under any frame-cost model (constant, sqrt, linear, quadratic, cubic, step).
//     Counterexample on round-1 head 96ca559: with cost = 22 ms * (arcs/full)^2 quality flip-flopped (11 to 13 changes in 15 s).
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

// A virtual draw clock: performance.now() (the renderer's draw timer) reads `vt`, and each clearRect() (the start of a frame) charges the
// cost of the previous frame, model(arcs drawn in it). Deterministic and fast, so any cost model can be tried, including the
// superlinear ones the round-1 hysteresis could not hold against. `spikes` maps a drawn-frame index to extra milliseconds.
function costRun({ count, model, ticks, hz = 60, spikes = {} }) {
  let vt = 0, arcs = 0, lastArcs = 0, frame = 0;
  const desc = Object.getOwnPropertyDescriptor(globalThis, 'performance');
  Object.defineProperty(globalThis, 'performance', { configurable: true, writable: true, value: { now: () => vt } });
  const ctx = new Proxy({}, {
    get(_, k) {
      if (k === 'createRadialGradient') return () => ({ addColorStop() {} });
      if (k === 'arc') return () => { arcs++; };
      if (k === 'clearRect') return () => { lastArcs = arcs || lastArcs; arcs = 0; vt += model(lastArcs) + (spikes[frame++] || 0); };
      return () => {};
    },
    set() { return true; },
  });
  const canvas = { width: 0, height: 0, dataset: {}, style: {}, parentElement: null, closest: () => null, getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 515, height: 515 }), addEventListener() {}, removeEventListener() {} };
  const p = pump();
  let orb;
  try {
    orb = create(canvas, { count });
    const seen = [];
    for (let i = 0; i < ticks; i++) { p.tick(1000 / hz); seen.push(orb.inspect().quality); }
    const changes = [];
    for (let i = 1; i < seen.length; i++) if (seen[i] !== seen[i - 1]) changes.push({ tick: i, to: seen[i] });
    return { seen, changes, final: seen.at(-1) };
  } finally { orb?.destroy(); p.restore(); Object.defineProperty(globalThis, 'performance', desc); }
}

// Frame cost at full quality is `full` ms; a degraded frame draws about half the arcs, so its cost is full * shape(ratio).
const SHAPES = {
  constant: () => 1, sqrt: x => Math.sqrt(x), linear: x => x, quadratic: x => x * x, cubic: x => x ** 3, step: x => (x > .75 ? 1 : .05),
};
const shaped = (shape, full, fullArcs) => a => full * SHAPES[shape](Math.min(1, a / fullArcs));

test('adaptive quality: under any cost model a steady device changes quality at most once in 15 s, and never flip-flops', async () => {
  await forAll('orb quality hysteresis', r => ({ shape: r.pick(Object.keys(SHAPES)), full: r.pick([4, 12, 17, 21, 22, 26, 40, 60]), count: r.pick([600, 1100, 2000]) }), ({ shape, full, count }) => {
    // Arcs drawn per full-quality frame: about count plus the near-halo subset, so model against count * 1.1 (ratio clamped to 1).
    const run = costRun({ count, model: shaped(shape, full, count * 1.1), ticks: 900 });
    assert.ok(run.changes.length <= 1, `${shape} ${full} ms: ${run.changes.length} quality changes ${JSON.stringify(run.changes.slice(0, 6))}`);
    if (full >= 21) assert.equal(run.final, .7, `${shape} ${full} ms ends degraded`);
    if (full <= 17) assert.equal(run.changes.length, 0, `${shape} ${full} ms never degrades`);
  }, { seed: 0x41f, runs: 24 });
});

test('adaptive quality: a slow device changes quality at most three times in a whole session (one failed restore trial, then latched)', () => {
  for (const shape of ['quadratic', 'cubic', 'step']) {
    const run = costRun({ count: 1100, model: shaped(shape, 22, 1100 * 1.1), ticks: 60 * 90 });
    assert.ok(run.changes.length <= 3, `${shape}: ${run.changes.length} changes in 90 s ${JSON.stringify(run.changes)}`);
    assert.equal(run.final, .7);
  }
});

test('adaptive quality: transient spikes recover, and repeated spikes back off (each restore waits at least 4x longer)', async () => {
  await forAll('orb spike backoff', r => ({ spikes: r.array(rr => ({ at: rr.int(105, 2600), ms: rr.pick([300, 600, 1200]) }), 1, 8) }), ({ spikes }) => {
    const map = {}; for (const s of spikes) map[s.at] = (map[s.at] || 0) + s.ms;
    const run = costRun({ count: 200, model: () => .5, ticks: 3000, spikes: map });
    const restores = run.changes.filter(c => c.to === 1);
    for (let k = 0; k < restores.length; k++) {
      const degradedAt = [...run.changes].reverse().find(c => c.to === .7 && c.tick < restores[k].tick).tick;
      // Degraded frames run at 30 fps on a 60 Hz display: hold = 30 * 4^k drawn frames = 60 * 4^k ticks.
      assert.ok(restores[k].tick - degradedAt >= 60 * 4 ** k - 2, `restore ${k} after ${restores[k].tick - degradedAt} ticks`);
    }
    assert.ok(run.changes.length <= 2 * spikes.length);
  }, { seed: 0x5b1, runs: 30 });
});

test('adaptive quality: the restore backoff is forgiven after 60 s at full quality (spaced-out spikes each recover in about 1 s)', async () => {
  // Without forgiveness the fourth spike of a long session on a fast device would wait 30 * 4^3 frames (over a minute) to recover.
  await forAll('orb spike backoff forgiven', r => ({ gap: r.int(4000, 5000), n: r.int(4, 5), ms: r.pick([600, 1200]) }), ({ gap, n, ms }) => {
    const map = {}; for (let k = 0; k < n; k++) map[110 + k * gap] = ms;
    // spikes are keyed by drawn frame; at full quality on a 60 Hz display one tick draws one frame, so `gap` frames is at least 66 s.
    const run = costRun({ count: 200, model: () => .5, ticks: 120 + n * gap + 300, spikes: map });
    const downs = run.changes.filter(c => c.to === .7), ups = run.changes.filter(c => c.to === 1);
    assert.equal(downs.length, n, `${n} spikes degrade ${n} times`);
    assert.equal(ups.length, n, `every spike recovers: ${JSON.stringify(run.changes)}`);
    for (let k = 0; k < n; k++) assert.ok(ups[k].tick - downs[k].tick <= 120, `spike ${k} recovered after ${ups[k].tick - downs[k].tick} ticks`);
  }, { seed: 0x60d, runs: 4 });
});

test('adaptive quality replay seeds: flip-flop counterexamples', () => {
  const list = seeds('quality-flipflop-');
  assert.ok(list.length >= 1);
  for (const s of list) {
    const run = costRun({ count: s.input.count, model: shaped(s.input.shape, s.input.fullMs, s.input.count * 1.1), ticks: s.input.ticks });
    assert.ok(run.changes.length <= s.expect.maxChanges, `${s.file}: ${run.changes.length} changes`);
    assert.equal(run.final, s.expect.final, `${s.file}: final quality`);
  }
});

// Displays just above 60 Hz: a tick shorter than the 60 fps interval by less than the 1 ms slack must still draw (round-1 head drifted
// frameAt ahead of now and skipped a refresh every few frames there, 33 ms gaps; main drew every refresh).
function gaps({ hz, jitter = 0, seconds = 3, seed = 1 }) {
  const p = pump(), orb = create(fakeCanvas(), { count: 200 });
  try {
    let s = seed >>> 0; const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
    let t = 0, last = null, longest = 0, f = orb.inspect().frames;
    for (let i = 0; i < 30; i++) p.tick(1000 / hz);
    f = orb.inspect().frames; const f0 = f;
    const ticks = Math.round(seconds * hz);
    for (let i = 0; i < ticks; i++) {
      const dt = 1000 / hz + (rnd() * 2 - 1) * jitter; t += dt; p.tick(dt);
      const now = orb.inspect().frames; if (now !== f) { if (last !== null) longest = Math.max(longest, t - last); last = t; f = now; }
    }
    return { fps: (f - f0) / seconds, longest };
  } finally { orb.destroy(); p.restore(); }
}

test('frame pacing: 60.02 to 62 Hz displays draw every refresh (no 33 ms gaps)', async () => {
  await forAll('orb pacing just above 60 Hz', r => ({ hz: r.pick([60.02, 60.1, 60.5, 61, 61.5, 62]), jitter: r.float(0, .3), seed: r.int(1, 1e9) }), input => {
    const { fps, longest } = gaps(input);
    assert.ok(longest < 1000 / input.hz * 1.5, `${input.hz} Hz: longest gap ${longest.toFixed(2)} ms`);
    assert.ok(fps >= input.hz - .5, `${input.hz} Hz drew ${fps} fps`);
  }, { seed: 0x60f, runs: 18 });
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

// PERF-5 (open, product decision): on a software rasterizer the link plexus is about 65% of orb raster time (headless shell, forced
// flush, speaking at maximum: 14.7 ms p50 with links, 5.2 ms without), so 120 fps is not held there. The only cheaper options found
// (fewer links, separate stroke batches) change the look, and there is no real-GPU data. This todo carries the counterexample as a
// geometry proxy that needs no GPU: at speaking maximum, 2000 particles draw about 2035 arcs but 6000 link segments (the maxL cap).
// It stays a todo until Tony decides whether the plexus density may change; it does not gate the suite.
test('PERF-5 todo: link segments per frame stay within the particle arc budget at speaking maximum', { todo: 'PERF-5: needs a look decision and real-GPU frame times' }, () => {
  const p = pump(); let arcs = 0, lines = 0; const per = [];
  const ctx = new Proxy({}, {
    get(_, k) {
      if (k === 'createRadialGradient') return () => ({ addColorStop() {} });
      if (k === 'arc') return () => { arcs++; };
      if (k === 'lineTo') return () => { lines++; };
      if (k === 'clearRect') return () => { per.push([arcs, lines]); arcs = 0; lines = 0; };
      return () => {};
    },
    set() { return true; },
  });
  const orb = create({ width: 0, height: 0, dataset: {}, style: {}, parentElement: null, closest: () => null, getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 515, height: 515 }), addEventListener() {}, removeEventListener() {} }, { count: 2000 });
  try {
    orb.setState('speaking');
    for (let i = 0; i < 300; i++) { orb.setLevels(0, 1, [1, 1, 1, 1]); p.tick(1000 / 60); }
    const [a, l] = per.at(-1);
    assert.ok(l <= a, `speaking maximum: ${l} link segments vs ${a} particle arcs per frame`);
  } finally { orb.destroy(); p.restore(); }
});
