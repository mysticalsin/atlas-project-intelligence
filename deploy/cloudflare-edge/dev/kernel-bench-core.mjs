// ATL-82 kernel benchmark core. Environment neutral: runs in Node (dev/kernel-bench.mjs) and inside workerd, the Workers
// runtime (dev/kernel-bench-workerd.mjs). Times each candidate JS kernel and the Rust kernel as production code would call it
// (JS to WASM copy in, call, copy out). Every number is the median of several fixed-time rounds after a warm-up, so both
// engines are JIT-warm: the steady state of a Worker isolate that has served a few requests. JS/WASM >= 2 is the adoption bar.
// JEV scoring and ranking are out of scope for ATL-82 (coordinator, 2026-12-09): not benchmarked, not implemented, not touched.
import { to16kJs, isEcho, rms } from '../src/speech.js';
import { wavDecode } from '../src/voice-providers.js';
import { rowHash, contentCommit, GENESIS } from '../src/audit-chain.js';
import K, { makeDown } from './kernel-adapters.mjs';

export const TURN_MS = 800; // nominal voice turn for "share of a request" (an assumption, printed with the table)

export function runBench({ quick = false } = {}) {
  let seed = 12345;
  const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const pcmOf = samples => { const o = new Uint8Array(samples * 2), v = new DataView(o.buffer); let ph = 0; for (let i = 0; i < samples; i++) { ph += 0.05 + 0.02 * Math.sin(i / 3000); v.setInt16(i * 2, Math.round(9000 * Math.sin(ph) + (rnd() - 0.5) * 3000), true); } return o; };
  const VOCAB = 'delivery pipeline customer insurance migration platform cloud data governance risk compliance analytics modernisation stakeholder adoption outcome budget sprint integration security latency telemetry onboarding'.split(' ');
  const wordsOf = n => Array.from({ length: n }, () => VOCAB[Math.floor(rnd() * VOCAB.length)] + (rnd() < 0.2 ? Math.floor(rnd() * 50) : '')).join(' ');
  const wavOf = (seconds, rate, channels) => {
    const n = Math.round(seconds * rate), data = pcmOf(n * channels), out = new Uint8Array(44 + data.length), v = new DataView(out.buffer);
    const tag = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    tag(0, 'RIFF'); v.setUint32(4, 36 + data.length, true); tag(8, 'WAVE'); tag(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, channels, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * channels * 2, true); v.setUint16(32, channels * 2, true); v.setUint16(34, 16, true); tag(36, 'data'); v.setUint32(40, data.length, true); out.set(data, 44);
    return out;
  };

  const now = () => globalThis.performance.now(), BUDGET_MS = quick ? 60 : 150, ROUNDS = quick ? 3 : 5;
  function perCall(fn) {
    const t0 = now(); let calls = 0;
    while (now() - t0 < 60) { fn(); calls++; } // warm-up (JIT tier-up in both engines)
    const inner = Math.max(1, Math.floor(calls * BUDGET_MS / 60)), samples = []; // each round lasts about BUDGET_MS, far above the 1 ms timer step of workerd
    for (let r = 0; r < ROUNDS; r++) { const s = now(); for (let i = 0; i < inner; i++) fn(); samples.push((now() - s) / inner); }
    samples.sort((a, b) => a - b); return samples[samples.length >> 1] * 1000; // microseconds per call
  }
  const rows = [];
  function bench(group, size, jsFn, wasmFn, perTurn = 1) {
    const js = perCall(jsFn), wasm = wasmFn ? perCall(wasmFn) : null;
    rows.push({ group, size, js_us: +js.toFixed(2), wasm_us: wasm == null ? null : +wasm.toFixed(2), speedup: wasm == null ? null : +(js / wasm).toFixed(2), share_of_turn_pct: +((js * perTurn / 1000) / TURN_MS * 100).toFixed(4) });
  }

  // 1. 24k to 16k. turnComplete calls to16k once per turn on the last 8 s; the Gemini path runs 20 ms frames (50 per second).
  for (const [label, samples] of [['20 ms (480 smp)', 480], ['1 s (24000 smp)', 24000], ['8 s (192000 smp)', 192000]]) {
    const pcm = pcmOf(samples); bench('resample 24k->16k', label, () => to16kJs(pcm), () => K.to16k(pcm), label.startsWith('20') ? 50 : 1);
  }
  { const frames = Array.from({ length: 50 }, () => pcmOf(480)), jsDown = makeDown(to16kJs), wasmDown = makeDown(K.to16k); let i = 0, j = 0;
    bench('downsampler stream', '20 ms frame', () => jsDown(frames[i++ % 50]), () => wasmDown(frames[j++ % 50]), 50); }
  // 2. echo check (once or twice per utterance)
  for (const n of [30, 80]) { const text = wordsOf(n), agent = wordsOf(n * 2); bench('isEcho', `${n} words vs ${n * 2}`, () => isEcho(text, agent), () => K.isEcho(text, agent), 2); }
  { const t = 'café équipe déploiement données '.repeat(12), a = t.replace('café', 'x'); bench('isEcho', 'unicode 48 words', () => isEcho(t, a), () => K.isEcho(t, a), 2); }
  // 3. frame level (EnergyTurns.feed computes rms on every 20 ms frame)
  { const f = pcmOf(480); bench('rms', '20 ms frame', () => rms(f), () => K.rms(f), 50); }
  // 4. wavDecode (once per provider audio response)
  for (const [label, s, rate, ch] of [['1 s 24k mono', 1, 24000, 1], ['5 s 24k mono', 5, 24000, 1], ['10 s 24k mono', 10, 24000, 1], ['10 s 48k stereo', 10, 48000, 2]]) {
    const w = wavOf(s, rate, ch); bench('wavDecode', label, () => wavDecode(w), () => K.wavDecode(w), 1);
  }
  // 5. audit verify (not wired in production: kernel measured only). Per row: one rowHash and one contentCommit (HMAC) over JSON text.
  { const key = 'subject-v1:bench-key', slice = []; let prev = GENESIS;
    for (let i = 0; i < 5000; i++) { const r = { seq: i + 1, id: 'evt-' + i, action: 'consent', at: '2026-12-09T10:00:00.000Z', actor: 'user:' + (i % 97), detail: '{"k":' + i + ',"note":"x"}', prev_hash: prev }; r.commit = contentCommit(key, r); r.hash = rowHash(prev, r); prev = r.hash; slice.push(r); }
    // A 5000-row slice is timed and scaled (hashing 200k rows per sample would run for minutes); the per-row cost is flat.
    const js = perCall(() => { for (const r of slice) if (rowHash(r.prev_hash, r) !== r.hash || contentCommit(key, r) !== r.commit) throw new Error('bad'); });
    const wasm = perCall(() => { if (!K.verifyRows(key, slice)) throw new Error('bad'); });
    const nodeCrypto = perCall(() => { if (!K.verifyRowsNodeCrypto(key, slice)) throw new Error('bad'); });
    for (const n of quick ? [20000] : [20000, 200000]) { const scale = n / slice.length;
      rows.push({ group: 'audit verify (vs pure JS)', size: `${n} rows`, js_us: +(js * scale).toFixed(0), wasm_us: +(wasm * scale).toFixed(0), speedup: +(js / wasm).toFixed(2), share_of_turn_pct: null });
      rows.push({ group: 'audit verify (vs node:crypto)', size: `${n} rows`, js_us: +(nodeCrypto * scale).toFixed(0), wasm_us: +(wasm * scale).toFixed(0), speedup: +(nodeCrypto / wasm).toFixed(2), share_of_turn_pct: null }); }
  }
  return rows;
}

const fmt = us => us >= 1000 ? (us / 1000).toFixed(2) + ' ms' : us.toFixed(1) + ' us';
export function table(rows, engine) {
  const out = [`| kernel | size | JS | WASM (incl. copies) | JS/WASM | JS share of a ${TURN_MS} ms turn |`, '|---|---|---|---|---|---|'];
  for (const r of rows) out.push(`| ${r.group} | ${r.size} | ${fmt(r.js_us)} | ${fmt(r.wasm_us)} | ${r.speedup}x | ${r.share_of_turn_pct == null ? 'n/a (not per request)' : r.share_of_turn_pct + '%'} |`);
  out.push('', `Engine: ${engine}. Share assumes a ${TURN_MS} ms nominal voice turn and the per-turn call counts in the source (a 20 ms frame is called 50 times per audio second).`);
  return out.join('\n');
}
