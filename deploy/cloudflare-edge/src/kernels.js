// ATL-82: JavaScript adapters around the Rust kernels (rust/atlas-kernels). Each adapter copies inputs into the module's
// scratch memory, calls the kernel and copies the result out; they are the "as called in production" shape that
// dev/kernel-bench.mjs measures. `ready` is false when the module did not load, and no adapter may be called then.
import { exports as wasm } from './wasm.js';
import { FIR } from './fir.js';

export const ready = wasm !== null;
const enc = new TextEncoder(), dec = new TextDecoder();
let mem8 = null, memBuf = null;
const bytesAt = (ptr, len) => { if (memBuf !== wasm.memory.buffer) { memBuf = wasm.memory.buffer; mem8 = new Uint8Array(memBuf); } return mem8.subarray(ptr, ptr + len); };

if (ready) { // the filter taps are computed once, in JS, and handed over bit for bit
  const taps = new Float64Array(wasm.memory.buffer, wasm.taps_ptr(), 96);
  taps.set(FIR[0], 0); taps.set(FIR[1], 48);
}

export function to16k(pcm) {
  const n = pcm.length >> 1, m = Math.floor(n * 2 / 3), p = wasm.scratch(n * 2 + m * 2);
  bytesAt(p, n * 2).set(n * 2 === pcm.length ? pcm : pcm.subarray(0, n * 2));
  wasm.to16k(p, n, p + n * 2);
  return bytesAt(p + n * 2, m * 2).slice();
}

export function rms(pcm) {
  const n = pcm.length >> 1;
  if (!n) return 0;
  const p = wasm.scratch(n * 2);
  bytesAt(p, n * 2).set(n * 2 === pcm.length ? pcm : pcm.subarray(0, n * 2));
  return wasm.rms(p, n);
}

// The rounded per-frame mean of `channels` int16 samples read from bytes[body ...]; a mono 16-bit PCM Uint8Array out.
export function downmix(bytes, body, frames, channels) {
  const inLen = frames * channels * 2, p = wasm.scratch(inLen + frames * 2);
  bytesAt(p, inLen).set(bytes.subarray(body, body + inLen));
  wasm.downmix(p, frames, channels, p + inLen);
  return bytesAt(p + inLen, frames * 2).slice();
}

export function isEcho(text, agent) {
  const cap = (text.length + agent.length) * 3 + 8, p = wasm.scratch(cap);
  const a = enc.encodeInto(text, bytesAt(p, text.length * 3)).written, b = enc.encodeInto(agent, bytesAt(p + a, agent.length * 3)).written;
  return wasm.is_echo(p, a, p + a, b) === 1;
}

// Pack strings (UTF-8) with a u32 length table: [lens | data]. Returns the scratch layout.
function pack(strings, extra) {
  const n = strings.length; let cap = 0; for (const s of strings) cap += s.length * 3;
  const lensAt = extra, dataAt = lensAt + n * 4, outAt = dataAt + cap, p = wasm.scratch(outAt + n * 64);
  const lens = new DataView(wasm.memory.buffer, p + lensAt, n * 4); let off = 0;
  for (let i = 0; i < n; i++) { const w = enc.encodeInto(strings[i], bytesAt(p + dataAt + off, strings[i].length * 3)).written; lens.setUint32(i * 4, w, true); off += w; }
  return { p, n, lensAt, dataAt, outAt };
}
const unhex = (p, n) => { const s = dec.decode(bytesAt(p, n * 64)), out = new Array(n); for (let i = 0; i < n; i++) out[i] = s.slice(i * 64, i * 64 + 64); return out; };

export function sha256HexMany(strings) {
  if (!strings.length) return [];
  const k = pack(strings, 0);
  wasm.sha256_hex_many(k.p + k.dataAt, k.p + k.lensAt, k.n, k.p + k.outAt);
  return unhex(k.p + k.outAt, k.n);
}

export function hmacHexMany(key, strings) {
  if (!strings.length) return [];
  const keyBytes = enc.encode(String(key ?? ''));
  const k = pack(strings, keyBytes.length + 8 - (keyBytes.length % 8));
  const keyAt = 0; bytesAt(k.p + keyAt, keyBytes.length).set(keyBytes);
  wasm.hmac_hex_many(k.p + keyAt, keyBytes.length, k.p + k.dataAt, k.p + k.lensAt, k.n, k.p + k.outAt);
  return unhex(k.p + k.outAt, k.n);
}
