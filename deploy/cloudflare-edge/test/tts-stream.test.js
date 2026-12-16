// ATL-71: workersAI(env).synthesizeStream yields the synthesis as it arrives (even-length PCM16 chunks). No network: a fake env.AI and a fake fetch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { workersAI } from '../src/app.js';

const bytes = (...n) => Uint8Array.from(n);
const streamOf = (parts, { onCancel } = {}) => { // a ReadableStream that hands out one part per pull
  let i = 0;
  return new ReadableStream({ pull(c) { if (i < parts.length) c.enqueue(parts[i++]); else c.close(); }, cancel() { onCancel?.(); } });
};
const collect = async it => { const out = []; for await (const c of it) out.push(c); return out; };
const ENV = run => ({ AI: { run }, TTS_MODEL: '@cf/deepgram/aura-2-en', TTS_VOICE: 'harmonia' });

test('an odd byte at the end of a chunk is carried into the next one: every chunk is whole 16-bit samples', async () => {
  const ai = workersAI(ENV(async () => streamOf([bytes(1, 2, 3), bytes(4, 5, 6, 7), bytes(8)])));
  const chunks = await collect(ai.synthesizeStream('Hello.', 'atlas', 'en'));
  assert.ok(chunks.every(c => c instanceof Uint8Array && c.length > 0 && c.length % 2 === 0), 'even and never empty');
  assert.deepEqual(chunks.flatMap(c => [...c]), [1, 2, 3, 4, 5, 6, 7, 8], 'no byte lost, none reordered');
  assert.deepEqual(chunks.map(c => c.length), [2, 4, 2], 'a chunk is yielded as soon as it has a whole sample');
});

test('a final odd byte is dropped, like the whole-buffer path', async () => {
  const ai = workersAI(ENV(async () => streamOf([bytes(1, 2), bytes(3)])));
  assert.deepEqual((await collect(ai.synthesizeStream('Hi.', 'atlas', 'en'))).flatMap(c => [...c]), [1, 2]);
});

test('the first chunk is yielded before the stream has finished', async () => {
  let release; const gate = new Promise(r => { release = r; });
  const body = new ReadableStream({ async pull(c) { if (!this.sent) { this.sent = true; c.enqueue(bytes(1, 2, 3, 4)); } else { await gate; c.enqueue(bytes(5, 6)); c.close(); } } });
  const it = workersAI(ENV(async () => body)).synthesizeStream('Hi.', 'atlas', 'en')[Symbol.asyncIterator]();
  const first = await it.next();
  assert.deepEqual([...first.value], [1, 2, 3, 4]); // the second part has not been released yet
  release();
  assert.deepEqual([...(await it.next()).value], [5, 6]);
  assert.equal((await it.next()).done, true);
});

test('it asks the model exactly as synthesize does (same speaker, encoding, container and rate)', async () => {
  const seen = [];
  const run = async (model, input) => { seen.push([model, input]); return streamOf([bytes(1, 2)]); };
  const ai = workersAI({ ...ENV(run), TTS_VOICE_ES: 'celeste' });
  await collect(ai.synthesizeStream('Hello.', 'thalia', 'en')); await ai.synthesize('Hello.', 'thalia', 'en');
  await collect(ai.synthesizeStream('Hola.', 'atlas', 'es')); await ai.synthesize('Hola.', 'atlas', 'es');
  assert.deepEqual(seen[0], seen[1]); assert.deepEqual(seen[2], seen[3]);
  assert.deepEqual(seen[0][1], { text: 'Hello.', speaker: 'thalia', encoding: 'linear16', container: 'none', sample_rate: 24000 });
});

test('a binding answer that is not a stream (bytes, a Response) comes as one whole chunk', async () => {
  for (const out of [bytes(1, 2, 3, 4, 5), new Response(bytes(1, 2, 3, 4, 5)), new Uint8Array([1, 2, 3, 4, 5]).buffer]) {
    const chunks = await collect(workersAI(ENV(async () => out)).synthesizeStream('Hi.', 'atlas', 'en'));
    assert.deepEqual(chunks.map(c => [...c]), [[1, 2, 3, 4]], 'odd byte trimmed');
  }
});

test('ElevenLabs (a language the Workers AI voices cannot speak) is not streamed: one whole chunk', async () => {
  const real = globalThis.fetch; let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response(new Uint8Array(9)); };
  try {
    const chunks = await collect(workersAI({ ...ENV(async () => { throw new Error('the binding must not be called'); }), ELEVENLABS_API_KEY: 'el-key', ELEVENLABS_VOICE_ID: 'v1' }).synthesizeStream('Bonjour.', 'atlas', 'fr'));
    assert.deepEqual(chunks.map(c => c.length), [8]); assert.equal(calls, 1);
  } finally { globalThis.fetch = real; }
});

test('aborting mid-stream rejects with an AbortError and cancels the reader', async () => {
  let cancelled = false; const ctl = new AbortController();
  const body = new ReadableStream({ pull(c) { if (!this.sent) { this.sent = true; c.enqueue(bytes(1, 2)); return undefined; } return new Promise(() => {}); }, cancel() { cancelled = true; } });
  const it = workersAI(ENV(async () => body)).synthesizeStream('Hi.', 'atlas', 'en', { signal: ctl.signal })[Symbol.asyncIterator]();
  assert.deepEqual([...(await it.next()).value], [1, 2]);
  const next = it.next(); ctl.abort();
  await assert.rejects(next, e => e.name === 'AbortError');
  await new Promise(r => setImmediate(r));
  assert.equal(cancelled, true, 'the provider stream is cancelled, not left running');
});

test('aborting before the binding answers rejects, and a stream that arrives late is cancelled', async () => {
  let cancelled = false, give; const ctl = new AbortController();
  const ai = workersAI(ENV(() => new Promise(r => { give = r; })));
  const next = ai.synthesizeStream('Hi.', 'atlas', 'en', { signal: ctl.signal })[Symbol.asyncIterator]().next();
  ctl.abort();
  await assert.rejects(next, e => e.name === 'AbortError');
  give(new ReadableStream({ cancel() { cancelled = true; } })); await new Promise(r => setImmediate(r));
  assert.equal(cancelled, true);
});

test('a chunk that is a view of another type (Int16Array) keeps all its bytes, not one per element', async () => {
  const ai = workersAI(ENV(async () => streamOf([Int16Array.of(0x0201, 0x0403), new DataView(Uint8Array.of(5, 6).buffer)])));
  const chunks = await collect(ai.synthesizeStream('Hi.', 'atlas', 'en'));
  assert.deepEqual(chunks.flatMap(c => [...c]), [1, 2, 3, 4, 5, 6]);
});
