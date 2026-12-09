// The WASM side of dev/kernel-bench-core.mjs: each function is the shape production code would call, built on src/kernels.js.
// makeDown mirrors s2s-engines.js makeDownsampler with its to16k injected (JS reference or Rust); wavDecode mirrors
// voice-providers.js wavDecode with the channel-mix loop swapped; verifyRows is the audit chain's per-row check, batched.
import { createHash, createHmac } from 'node:crypto'; // Workers: needs the nodejs_compat flag (bench-only here)
import * as k from '../src/kernels.js';

const concat = (a, b) => { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };
export function makeDown(to16k) { // same bookkeeping as makeDownsampler (FIR_HALF = 24)
  let buf = new Uint8Array(0), next = 0;
  return pcm => {
    buf = concat(buf, pcm.length % 2 ? pcm.subarray(0, pcm.length - 1) : pcm);
    const n = buf.length >> 1, out = to16k(buf), m = out.length >> 1;
    let i = next; while (i < m && ((3 * i) >> 1) + 24 <= n - 1) i++;
    const emitted = out.slice(next * 2, i * 2), drop = Math.floor(Math.max(0, ((3 * i) >> 1) - 23) / 3) * 3;
    buf = buf.slice(drop * 2); next = i - (drop * 2) / 3;
    return emitted;
  };
}

function wavDecode(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.length), tag = o => String.fromCharCode(...bytes.subarray(o, o + 4));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a WAV');
  let fmt = null, off = 12;
  while (off + 8 <= bytes.length) {
    const id = tag(off), size = v.getUint32(off + 4, true), body = off + 8;
    if (id === 'fmt ') fmt = { format: v.getUint16(body, true), channels: v.getUint16(body + 2, true), rate: v.getUint32(body + 4, true), bits: v.getUint16(body + 14, true) };
    else if (id === 'data') {
      const end = Math.min(bytes.length, body + size), n = Math.floor((end - body) / (2 * fmt.channels));
      return { pcm: k.downmix(bytes, body, n, fmt.channels), rate: fmt.rate, channels: fmt.channels };
    }
    off = body + size + (size & 1);
  }
  throw new Error('no data');
}

function verifyRows(key, rows) { // true when every row's hash and commit match (the verifyChain per-row checks, one batch)
  const hashes = k.sha256HexMany(rows.map(r => JSON.stringify([r.prev_hash, String(r.id ?? ''), String(r.action ?? ''), String(r.at ?? ''), String(r.commit ?? '')])));
  const commits = k.hmacHexMany(key, rows.map(r => JSON.stringify([Number(r.seq), String(r.id ?? ''), String(r.action ?? ''), String(r.at ?? ''), String(r.actor ?? ''), String(r.detail ?? ''), String(r.prev_hash ?? '')])));
  for (let i = 0; i < rows.length; i++) if (hashes[i] !== rows[i].hash || commits[i] !== rows[i].commit) return false;
  return true;
}

const rowText = r => JSON.stringify([r.prev_hash, String(r.id ?? ''), String(r.action ?? ''), String(r.at ?? ''), String(r.commit ?? '')]);
const commitText = r => JSON.stringify([Number(r.seq), String(r.id ?? ''), String(r.action ?? ''), String(r.at ?? ''), String(r.actor ?? ''), String(r.detail ?? ''), String(r.prev_hash ?? '')]);
function verifyRowsNodeCrypto(key, rows) { // the same per-row checks through node:crypto (synchronous createHash / createHmac)
  for (const r of rows) {
    if (createHash('sha256').update(rowText(r)).digest('hex') !== r.hash || createHmac('sha256', key).update(commitText(r)).digest('hex') !== r.commit) return false;
  }
  return true;
}

export default { verifyRowsNodeCrypto, to16k: k.to16k, rms: k.rms, isEcho: k.isEcho, wavDecode, verifyRows };
