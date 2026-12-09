// Property tests (seeded, no dependency) for ATL-74/75 audio helpers: s2s-engines makeDownsampler (chunked equals one-shot for random chunk
// boundaries and random signals) and voice-providers wavDecode / resample (no untyped error on random bytes, only the typed bad_audio).
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDownsampler } from '../src/s2s-engines.js';
import { wavDecode, resample, ProviderError } from '../src/voice-providers.js';
import { to16k, wav } from '../src/speech.js';
import { forAll } from './prop.js';

function signal(r, n) {
  const kind = r.pick(['noise', 'sine', 'mix', 'silence', 'clipped', 'impulse', 'ramp']), amp = r.pick([100, 9000, 32767]), f1 = r.float(0.01, 3), f2 = r.float(0.01, 3);
  const out = new Uint8Array(n * 2), v = new DataView(out.buffer);
  for (let i = 0; i < n; i++) {
    let y = 0;
    if (kind === 'noise') y = (r.next() * 2 - 1) * amp;
    else if (kind === 'sine') y = amp * Math.sin(i * f1);
    else if (kind === 'mix') y = amp * 0.6 * Math.sin(i * f1) + amp * 0.4 * Math.sin(i * f2);
    else if (kind === 'clipped') y = Math.max(-32768, Math.min(32767, 3 * amp * Math.sin(i * f1)));
    else if (kind === 'impulse') y = i % 97 === 0 ? amp : 0;
    else if (kind === 'ramp') y = ((i * 37) % 65536) - 32768;
    v.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(y))), true);
  }
  return out;
}
// sample-aligned (even byte) chunk boundaries, empty chunks included: the engine is fed whole 16-bit samples
function chunks(r, pcm) {
  const out = []; let at = 0;
  while (at < pcm.length) { const n = r.weighted([[1, () => 0], [3, () => r.int(1, 7)], [3, () => r.int(8, 600)], [1, () => r.int(600, 4000)]])() * 2; out.push(pcm.subarray(at, Math.min(pcm.length, at + n))); at += n; }
  return out;
}
const feed = (parts) => { const d = makeDownsampler(), got = []; for (const p of parts) got.push(d(p)); const all = new Uint8Array(got.reduce((n, g) => n + g.length, 0)); let o = 0; for (const g of got) { all.set(g, o); o += g.length; } return all; };

test('property: chunked downsampling equals the one-shot conversion, whatever the chunk boundaries and signal', async () => {
  await forAll('downsampler vs one-shot', r => { const n = r.weighted([[1, () => r.int(0, 60)], [4, () => r.int(60, 1500)], [2, () => r.int(1500, 9000)]])(), pcm = signal(r, n); return { pcm, parts: chunks(r, pcm) }; }, ({ pcm, parts }) => {
    const got = feed(parts), once = to16k(pcm);
    assert.ok(once.length - got.length <= 2 * 20 && got.length <= once.length, 'at most the filter look-ahead (about 24 input samples) is still waiting: ' + (once.length - got.length) + ' bytes');
    assert.deepEqual(got, once.subarray(0, got.length), 'a seam at a chunk edge');
    assert.equal(got.length % 2, 0);
  }, { seed: 8801, runs: 300 });
});

test('property: two different chunkings of the same signal give the same output', async () => {
  await forAll('downsampler chunking invariance', r => { const pcm = signal(r, r.int(0, 5000)); return { pcm, a: chunks(r, pcm), b: chunks(r, pcm) }; }, ({ a, b }) => {
    assert.deepEqual(feed(a), feed(b));
  }, { seed: 8802, runs: 200 });
});

// ---- wavDecode -------------------------------------------------------------------------------------------------------------
const isTyped = e => e instanceof ProviderError && e.code === 'bad_audio';
function mutate(r, bytes) {
  const b = Uint8Array.from(bytes), edits = r.int(1, 6);
  for (let i = 0; i < edits; i++) {
    const kind = r.pick(['flip', 'set', 'u32', 'truncate', 'insert']);
    if (!b.length) break;
    const at = r.int(0, b.length - 1);
    if (kind === 'flip') b[at] ^= 1 << r.int(0, 7);
    else if (kind === 'set') b[at] = r.int(0, 255);
    else if (kind === 'u32') { const o = r.pick([4, 16, 20, 22, 24, 28, 32, 34, 40, 44, at]); if (o + 4 <= b.length) new DataView(b.buffer).setUint32(o, r.pick([0, 1, 0xffffffff, 0x7fffffff, 0x80000000, 16, 3, r.int(0, 1e9)]), true); }
    else if (kind === 'truncate') return b.subarray(0, at);
    else return new Uint8Array([...b.subarray(0, at), ...r.array(rr => rr.int(0, 255), 1, 20), ...b.subarray(at)]);
  }
  return b;
}

test('property: wavDecode on random bytes, mutated WAVs and truncated WAVs throws only the typed bad_audio error (or returns even PCM)', async () => {
  await forAll('wavDecode', r => {
    const valid = wav(signal(r, r.int(0, 300)), r.pick([8000, 16000, 24000, 44100]));
    return r.weighted([
      [3, () => Uint8Array.from({ length: r.int(0, 200) }, () => r.int(0, 255))],
      [1, () => new Uint8Array(r.int(0, 100))],
      [5, () => mutate(r, valid)],
      [2, () => valid.subarray(0, r.int(0, valid.length))],
      [1, () => Uint8Array.from([...new TextEncoder().encode('RIFF'), 0, 0, 0, 0, ...new TextEncoder().encode('WAVE'), ...r.array(rr => rr.int(0, 255), 0, 80)])],
      [1, () => r.pick([null, undefined, 'RIFF', [1, 2, 3], new ArrayBuffer(50), { length: 60 }, 5])],
    ])();
  }, bytes => {
    let out;
    try { out = wavDecode(bytes); } catch (e) { assert.ok(isTyped(e), 'untyped error: ' + (e?.name || typeof e) + ': ' + e?.message); return; }
    assert.ok(out.pcm instanceof Uint8Array && out.pcm.length % 2 === 0);
    assert.ok(Number.isFinite(out.rate) && out.rate > 0 && out.channels > 0);
  }, { seed: 8803, runs: 600 });
});

test('property: wavDecode returns the samples of any well-formed mono WAV, and resample never throws on whole sample buffers', async () => {
  await forAll('wavDecode round trip', r => ({ pcm: signal(r, r.int(0, 400)), rate: r.pick([8000, 16000, 22050, 24000, 44100, 48000]), to: r.pick([16000, 24000, 8000, 48000, 22050, 24000]) }), ({ pcm, rate, to }) => {
    const d = wavDecode(wav(pcm, rate));
    assert.deepEqual(d.pcm, pcm);
    assert.equal(d.rate, rate);
    const out = resample(d.pcm, d.rate, to);
    assert.equal(out.length % 2, 0);
    if (rate !== to && rate !== 24000) assert.ok(Math.abs(out.length / 2 - Math.floor((pcm.length / 2) * to / rate)) <= 1);
  }, { seed: 8804, runs: 250 });
});
