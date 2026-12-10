// ATL-82: differential tests. The JavaScript implementations are the reference; each Rust kernel must equal them exactly
// (resampling is bit-exact too: the filter taps are passed in from JS and the sum order is the same, so no LSB tolerance is
// needed). Seeded random inputs (>= 500 per kernel) plus edge cases. Also pins the committed .wasm hash.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { to16kJs as to16k, isEcho, rms } from '../src/speech.js';
import { sha256Hex, hmacHex } from '../src/audit-chain.js';
import * as K from '../src/kernels.js';

let seed = 987654321;
const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const pcm = n => { const o = new Uint8Array(n * 2), v = new DataView(o.buffer), mode = int(0, 3); for (let i = 0; i < n; i++) v.setInt16(i * 2, mode === 0 ? int(-32768, 32767) : mode === 1 ? Math.round(12000 * Math.sin(i / 7)) : mode === 2 ? (i % 2 ? 32767 : -32768) : int(-50, 50), true); return o; };
const hex = b => Buffer.from(b).toString('hex');

test('the committed wasm is the pinned build and loads', () => {
  const bytes = readFileSync(new URL('../src/atlas_kernels.wasm', import.meta.url));
  const pin = readFileSync(new URL('../generated/WASM_SHA256.txt', import.meta.url), 'utf8').trim().split(/\s+/)[0];
  assert.equal(createHash('sha256').update(bytes).digest('hex'), pin);
  assert.equal(K.ready, true);
  assert.ok(bytes.length < 64 * 1024, 'small: ' + bytes.length);
});

test('to16k: Rust equals the JS reference exactly on 600 random inputs and the edges', () => {
  const sizes = [0, 1, 2, 3, 4, 5, 47, 48, 49, 50, 96, 97, 480, 481, 24000];
  for (let i = 0; i < 600; i++) sizes.push(int(0, 3000));
  for (const n of sizes) { const p = pcm(n); assert.equal(hex(K.to16k(p)), hex(to16k(p)), 'n=' + n); }
  const odd = pcm(100).subarray(0, 199); // odd byte length: the trailing byte is ignored by both
  assert.equal(hex(K.to16k(odd)), hex(to16k(odd)));
  const off = new Uint8Array(1001); off.set(pcm(500), 1); const view = off.subarray(1, 1001); // a view at an odd byteOffset
  assert.equal(hex(K.to16k(view)), hex(to16k(view)));
  const big = pcm(8 * 24000); assert.equal(hex(K.to16k(big)), hex(to16k(big)));
});

test('rms equals the JS reference exactly', () => {
  for (let i = 0; i < 600; i++) { const p = pcm(int(0, 2000)); assert.equal(K.rms(p), rms(p)); }
  assert.equal(K.rms(new Uint8Array(0)), 0);
  const view = new Uint8Array(9); view.set(pcm(4), 1); assert.equal(K.rms(view.subarray(1, 9)), rms(view.subarray(1, 9)));
});

const refMix = (bytes, body, frames, ch) => { // the loop in voice-providers.js wavDecode
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.length), out = new Uint8Array(frames * 2), ov = new DataView(out.buffer), frame = 2 * ch;
  for (let i = 0; i < frames; i++) { let sum = 0; for (let c = 0; c < ch; c++) sum += v.getInt16(body + i * frame + c * 2, true); ov.setInt16(i * 2, Math.round(sum / ch), true); }
  return out;
};
test('downmix equals the wavDecode loop exactly (channels 1 to 7, ties and negatives)', () => {
  for (let i = 0; i < 700; i++) {
    const ch = int(1, 7), frames = int(0, 400), body = int(0, 9), data = pcm(frames * ch + 8), bytes = new Uint8Array(body + data.length); bytes.set(data, body);
    assert.equal(hex(K.downmix(bytes, body, frames, ch)), hex(refMix(bytes, body, frames, ch)), `ch=${ch} frames=${frames}`);
  }
  const ties = new Uint8Array(8), tv = new DataView(ties.buffer); tv.setInt16(0, 1, true); tv.setInt16(2, 0, true); tv.setInt16(4, -1, true); tv.setInt16(6, 0, true);
  assert.equal(hex(K.downmix(ties, 0, 2, 2)), hex(refMix(ties, 0, 2, 2))); // 0.5 -> 1 and -0.5 -> -0 (Math.round)
});

const WORDS = ['the', 'and', 'delivery', "don't", 'café', 'ÉQUIPE', 'straße', 'ΣΑΣ', 'data_ai', '中文', 'हिन्दी', '١٢٣', '42', 'İstanbul', 'café́', 'K', 'x', '😀', 'o’brien'];
const sentence = n => Array.from({ length: n }, () => WORDS[int(0, WORDS.length - 1)]).join(rnd() < 0.5 ? ' ' : ', ');
test('isEcho: Rust equals the JS reference on 800 random unicode texts and edges', () => {
  for (let i = 0; i < 800; i++) {
    const a = sentence(int(0, 12)), b = rnd() < 0.5 ? a + ' ' + sentence(int(0, 6)) : sentence(int(0, 12));
    assert.equal(K.isEcho(a, b), isEcho(a, b), JSON.stringify([a, b]));
  }
  for (const [a, b] of [['', ''], ['a b', 'a b'], ['a b c', ''], ['a b c', 'a b c'], ['A B C', 'a b c'], ["it's it's it's", "it's"], ['a b c d e f g h i j', 'a b c d e f g x y z'], ['a b c d e f g h i j', 'a b c d e f g h x y'], ['ΣΑΣ a b', 'σας'], ['\ud800 a b c', 'a b c'], ['a\u0000b c d', 'a b c d']]) assert.equal(K.isEcho(a, b), isEcho(a, b), JSON.stringify([a, b]));
  const long = 'word '.repeat(5000); assert.equal(K.isEcho(long, long), isEcho(long, long));
});
test('isEcho: every code point is classified as the JS regex does', () => {
  let text = ''; for (let cp = 0; cp < 0x110000; cp++) { if (cp >= 0xd800 && cp <= 0xdfff) continue; text += String.fromCodePoint(cp) + ' x '; if (text.length > 4000) { assert.equal(K.isEcho(text + 'a b', text), isEcho(text + 'a b', text)); assert.equal(K.isEcho('a b c ' + text, 'a b'), isEcho('a b c ' + text, 'a b')); text = ''; } }
});

test('sha256 and HMAC batches equal the JS audit-chain implementation', () => {
  const msgs = ['', 'abc', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(63), 'a'.repeat(64), 'a'.repeat(65), 'café 中文 😀', '["0",1,"x"]'.repeat(100)];
  for (let i = 0; i < 600; i++) msgs.push(Array.from({ length: int(0, 300) }, () => String.fromCharCode(int(32, 0x2fff))).join(''));
  assert.deepEqual(K.sha256HexMany(msgs), msgs.map(sha256Hex));
  for (const key of ['', 'k', 'subject-v1:secret', 'x'.repeat(64), 'y'.repeat(65), 'z'.repeat(200), 'café key']) assert.deepEqual(K.hmacHexMany(key, msgs), msgs.map(m => hmacHex(key, m)), 'key ' + key.length);
  assert.deepEqual(K.sha256HexMany([]), []);
  assert.equal(K.sha256HexMany(['abc'])[0], 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'); // FIPS 180-2 vector
});

test('without the wasm file the module is not ready and speech.to16k falls back to the JS path', async () => {
  const { mkdtempSync, cpSync, rmSync, writeFileSync } = await import('node:fs'), { tmpdir } = await import('node:os'), { join } = await import('node:path'), { pathToFileURL } = await import('node:url');
  const dir = mkdtempSync(join(tmpdir(), 'atlas-nowasm-'));
  try {
    for (const f of ['speech.js', 'fir.js', 'kernels.js', 'wasm.js']) cpSync(new URL('../src/' + f, import.meta.url), join(dir, f));
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}'); // no atlas_kernels.wasm beside wasm.js
    const bare = await import(pathToFileURL(join(dir, 'speech.js')).href), k = await import(pathToFileURL(join(dir, 'kernels.js')).href);
    assert.equal(k.ready, false);
    const p = pcm(2400); assert.equal(hex(bare.to16k(p)), hex(to16k(p)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('speech.to16k is the kernel when ready and gives the JS answer either way', async () => {
  const { to16k: production } = await import('../src/speech.js');
  const p = pcm(4800);
  assert.equal(hex(production(p)), hex(to16k(p)));
});
