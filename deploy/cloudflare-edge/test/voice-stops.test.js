// "Voice stops" fixes: one TTS or LLM failure is not fatal, flow control survives missing acknowledgements,
// hung providers time out, and every end path reports one session_end metric (numbers and enum labels only).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Session, clearPcmCache } from '../src/session.js';
import { workersAI } from '../src/app.js';
import { GREETINGS, FILLERS } from '../src/languages.js';
import { SAMPLE_RATE } from '../src/speech.js';

const PROJECT = { title: 'Project Falcon (synthetic)', consultant: 'Alex', role: 'Designer', sector: 'Insurance', stage: 'Pilot', answers: [] };
const SECRET = 'SECRET-TRANSCRIPT-TEXT-DO-NOT-LOG';
const START = JSON.stringify({ type: 'start', consent: true, csrf: 'tok', project: PROJECT, voice: 'asteria', capture: true, memory: false });
const open = new Set();
test.afterEach(async () => { for (const s of open) if (!s.finished) await s.end(false, 'test'); open.clear(); clearPcmCache(); });
// The turn budget alone raced the 25 ms provider timers on fast CI runners: wait at least 1 s of wall time as well.
const until = async (cond, n = 4000) => { for (let i = 0, end = Date.now() + 1000; !cond() && (i < n || Date.now() < end); i++) await new Promise(r => setImmediate(r)); assert.ok(cond(), 'condition not reached'); };
const aiError = (code, message = SECRET) => Object.assign(new Error(message), { name: 'AiError', code });

// virtual: sleep() advances the clock, so wall-clock behaviour is measurable without waiting.
function make({ ai = {}, session = {}, virtual = false } = {}) {
  const events = [], metrics = [], sent = []; let t = 1000, closed = false;
  const base = {
    async transcribe() { return ''; },
    async synthesize() { return new Uint8Array(4800).fill(1); },
    async *chatStream() { for (const d of ['Thanks. ', 'What was ', 'the baseline?']) yield d; },
    async analyst() { return []; },
  };
  const s = new Session({ ...session, io: { send: e => events.push(e), sendBytes: b => sent.push({ n: b.length, t }), close: () => { closed = true; } },
    ai: { ...base, ...ai }, csrf: 'tok', voice: 'asteria', model: 'm', now: () => t,
    sleep: virtual ? ms => { t += ms / 1000; return new Promise(r => setImmediate(r)); } : () => new Promise(r => setImmediate(r)),
    metric: (name, v) => metrics.push({ ...v, name }) });
  open.add(s);
  return { s, events, metrics, sent, tick: sec => { t += sec; }, now: () => t, closed: () => closed };
}
const run = async h => { await h.s.onText(START); await until(() => !h.s.busy() && h.events.some(e => e.type === 'ready')); };
const errors = h => h.events.filter(e => e.type === 'error');
const warnings = h => h.events.filter(e => e.type === 'quality_warning');
const spokenText = (calls) => calls.filter(c => !FILLERS.en.includes(c) && c !== GREETINGS.en);

test('a transient TTS failure is retried once and the reply continues', async () => {
  const calls = []; let failed = false;
  const h = make({ ai: { async synthesize(text) { calls.push(text); if (text === 'What was the baseline?' && !failed) { failed = true; throw aiError(3040); } return new Uint8Array(4800).fill(1); } } });
  await run(h);
  assert.deepEqual(spokenText(calls), ['Thanks.', 'What was the baseline?', 'What was the baseline?']);
  assert.equal(errors(h).length, 0);
  assert.equal(h.s.finished, false);
  assert.equal(warnings(h).length, 0);
});

test('a persistent TTS failure skips that phrase, warns without ending, and keeps its text and the next phrase', async () => {
  const calls = [];
  const h = make({ ai: {
    async *chatStream() { for (const d of ['One. ', 'Two is a long sentence that goes on for quite a while, with plenty of words in it. ', 'Three.']) yield d; },
    async synthesize(text) { calls.push(text); if (text.startsWith('Two')) throw aiError(3040); return new Uint8Array(4800).fill(1); } } });
  await run(h);
  assert.deepEqual(errors(h), [], 'no fatal error event');
  assert.equal(h.s.finished, false);
  assert.equal(warnings(h).length, 1);
  assert.ok(calls.includes('Three.'), 'the phrase after the failed one is still spoken');
  const shown = h.events.filter(e => e.type === 'agent_text').map(e => e.text).join('');
  assert.ok(shown.includes('Two is a long sentence that goes on for quite a while'), 'the skipped phrase stays on screen');
  const m = h.metrics.filter(x => x.name === 'reply_error' && x.phase === 'tts');
  assert.ok(m.length >= 1 && m.every(x => x.code === 3040));
  assert.ok(!JSON.stringify([h.metrics, h.events.filter(e => e.type !== 'agent_text')]).includes(SECRET), 'error message text never reaches a metric or an event');
});

test('an LLM failure before any text is retried once', async () => {
  let n = 0; const calls = [];
  const h = make({ ai: { async *chatStream() { n++; if (n === 1) throw aiError(3010); yield 'Hello there.'; },
    async synthesize(text) { calls.push(text); return new Uint8Array(4800).fill(1); } } });
  await run(h);
  assert.equal(n, 2);
  assert.ok(calls.includes('Hello there.'));
  assert.deepEqual(errors(h), []);
  assert.ok(h.metrics.some(x => x.name === 'reply_error' && x.phase === 'llm' && x.code === 3010));
});

test('an LLM failure after partial text ends the reply with what was received, as a warning', async () => {
  const calls = [];
  const h = make({ ai: { async *chatStream() { yield 'First part. '; throw aiError(3010); },
    async synthesize(text) { calls.push(text); return new Uint8Array(4800).fill(1); } } });
  await run(h);
  assert.deepEqual(errors(h), []);
  assert.equal(h.s.finished, false);
  assert.ok(calls.includes('First part.'));
  assert.equal(warnings(h).length, 1);
});

test('an LLM that fails twice before any text is a warning, not the end of the interview', async () => {
  const h = make({ ai: { async *chatStream() { throw aiError(3010); } } });
  await h.s.onText(START); await until(() => h.metrics.filter(x => x.name === 'reply_error').length >= 2 && !h.s.busy());
  assert.deepEqual(errors(h), []);
  assert.equal(h.s.finished, false);
  assert.equal(warnings(h).length, 1);
});

test('three replies in a row with no sound at all are unrecoverable: one fatal error', async () => {
  const h = make({ ai: { async *chatStream() { throw aiError(3010); } } });
  await h.s.onText(START);
  for (let i = 0; i < 4 && !h.s.finished; i++) { await until(() => !h.s.busy()); if (!h.s.finished) h.s.startReply('Say something.'); }
  await until(() => h.s.finished);
  assert.equal(errors(h).length, 1);
  assert.equal(errors(h)[0].code, 'voice-unavailable');
});

test('a hung synthesis times out, is retried, then skipped (reply_timeout, no fatal error)', async () => {
  const calls = [];
  const h = make({ session: { ttsTimeout: 25 }, ai: {
    async *chatStream() { for (const d of ['One. ', 'Two is a long sentence that goes on for quite a while, with plenty of words in it. ', 'Three.']) yield d; },
    async synthesize(text, _v, _l, o) { calls.push(text); if (text.startsWith('Two')) return new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(new Error('aborted')))); return new Uint8Array(4800).fill(1); } } });
  await run(h);
  assert.deepEqual(errors(h), []);
  assert.equal(calls.filter(c => c.startsWith('Two')).length, 2);
  assert.ok(calls.includes('Three.'));
  assert.ok(h.metrics.some(x => x.name === 'reply_timeout' && x.phase === 'tts'));
});

test('a talker that sends no first token times out and the retry (with a fresh abort signal) speaks', async () => {
  let n = 0; const signals = [];
  const h = make({ session: { llmFirstTimeout: 25 }, ai: { async *chatStream(_m, o) { n++; signals.push(o.signal); if (n === 1) await new Promise(r => o.signal.addEventListener('abort', r)); else yield 'Back again.'; } } });
  await run(h);
  assert.equal(n, 2);
  assert.equal(signals[0].aborted, true, 'the hung attempt was aborted');
  assert.deepEqual(errors(h), []);
  assert.ok(h.metrics.some(x => x.name === 'reply_timeout' && x.phase === 'llm'));
});

test('a talker that stalls between tokens ends the reply with what was voiced', async () => {
  const calls = [];
  const h = make({ session: { llmGapTimeout: 25 }, ai: { async *chatStream(_m, o) { yield 'Thanks. '; await new Promise(r => o.signal.addEventListener('abort', r)); },
    async synthesize(text) { calls.push(text); return new Uint8Array(4800).fill(1); } } });
  await run(h);
  assert.deepEqual(errors(h), []);
  assert.ok(calls.includes('Thanks.'));
  assert.ok(h.metrics.some(x => x.name === 'reply_timeout' && x.phase === 'llm'));
});

test('an abandoned reply closes the talker stream (no inference leak)', async () => {
  let closedStream = false, h;
  h = make({ ai: { async *chatStream() { try { yield 'One. '; h.s.gen += 1; yield 'Two. '; yield 'Three.'; } finally { closedStream = true; } } } });
  await h.s.onText(START); await until(() => closedStream);
});

test('talker finish_reason "length" is counted as reply_truncated', async () => {
  const h = make({ ai: { async *chatStream(_m, o) { yield 'Cut short.'; o.onFinish('length'); } } });
  await run(h);
  assert.ok(h.metrics.some(x => x.name === 'reply_truncated'));
});

// Flow control: no acknowledgements at all (older client, background tab).
test('without acknowledgements playback falls back to wall-clock pacing instead of one chunk per second', async () => {
  const h = make({ virtual: true, ai: { async *chatStream() { yield 'A long sentence for the test.'; },
    async synthesize() { return new Uint8Array(144000).fill(1); } } }); // 3 s of audio
  const t0 = h.now();
  await h.s.onText(START);
  await until(() => h.sent.reduce((a, c) => a + c.n, 0) >= 144000 * 2);
  const spent = h.now() - t0; // opening line plus the first reply (6 s of audio), in virtual seconds
  assert.ok(spent < 14, 'sent 6 s of audio in ' + spent.toFixed(1) + ' virtual s');
  assert.equal(h.metrics.filter(x => x.name === 'ack_timeout').length >= 1, true);
});

test('an acknowledged client is still paced by its acknowledgements (no ack_timeout)', async () => {
  const h = make({ virtual: true, ai: { async *chatStream() { yield 'A long sentence for the test.'; }, async synthesize() { return new Uint8Array(14400).fill(1); } } });
  await h.s.onText(START);
  for (let i = 0; i < 200 && !h.s.finished; i++) {
    await new Promise(r => setImmediate(r));
    const item = h.s.currentItem; if (item && h.s.sentMs[item]) await h.s.onText(JSON.stringify({ type: 'playback', item_id: item, played_ms: h.s.sentMs[item] }));
  }
  assert.equal(h.metrics.filter(x => x.name === 'ack_timeout').length, 0);
});

// session_end: one metric per session on every end path.
const ends = h => h.metrics.filter(x => x.name === 'session_end');
const startedOnly = async h => { await h.s.onText(START); await until(() => h.events.some(e => e.type === 'ready')); };
const speechFrame = () => { const f = new Uint8Array(960); return f; };

test('session_end: client End', async () => {
  const h = make(); await startedOnly(h); await h.s.onText(JSON.stringify({ type: 'end' })); await until(() => h.closed());
  assert.equal(ends(h).length, 1); assert.equal(ends(h)[0].reason, 'client_end');
  for (const k of ['elapsed_s', 'replies', 'played_ms']) assert.equal(typeof ends(h)[0][k], 'number', k);
});
test('session_end: client discard', async () => {
  const h = make(); await startedOnly(h); await h.s.onText(JSON.stringify({ type: 'discard' })); await until(() => h.closed());
  assert.equal(ends(h).length, 1); assert.equal(ends(h)[0].reason, 'client_discard');
});
test('session_end: End after ATLAS closed the interview is wrap_up', async () => {
  const h = make(); await startedOnly(h); h.s.wrapped = true; await h.s.onText(JSON.stringify({ type: 'end' })); await until(() => h.closed());
  assert.equal(ends(h)[0].reason, 'wrap_up');
});
test('session_end: socket close and socket error', async () => {
  const h = make(); await startedOnly(h); await h.s.end(false, 'socket_close');
  assert.equal(ends(h).length, 1); assert.equal(ends(h)[0].reason, 'socket_close');
  await h.s.end(false, 'socket_error'); assert.equal(ends(h).length, 1, 'only one per session');
});
test('session_end: 12 s of microphone silence', async () => {
  const h = make(); await startedOnly(h); h.s.lastInput = h.now() - 13; h.s.watch(); await until(() => h.closed());
  assert.equal(ends(h)[0].reason, 'mic_silence');
  assert.ok(errors(h).some(e => e.code === 'voice-unavailable'));
});
test('session_end: audio over the realtime frame budget', async () => {
  const h = make(); await startedOnly(h);
  for (let i = 0; i < 400 && !h.s.finished; i++) h.s.onBinary(speechFrame());
  await until(() => h.closed()); assert.equal(ends(h)[0].reason, 'frame_budget');
});
test('session_end: time up', async () => {
  const h = make({ session: { maxSeconds: 60 } }); await startedOnly(h); h.tick(61); h.s.watch(); await until(() => h.closed());
  assert.equal(ends(h)[0].reason, 'time_up');
});
test('session_end: newest window wins', async () => {
  const h = make(); await startedOnly(h); await h.s.fail('This interview continued in another window.', 'voice-contract', 'newest_window');
  assert.equal(ends(h)[0].reason, 'newest_window');
});
test('session_end: an unsupported event is an error end with its code', async () => {
  const h = make(); await startedOnly(h); await h.s.onText(JSON.stringify({ type: 'nonsense' })); await until(() => h.closed());
  assert.match(ends(h)[0].reason, /^error/);
});

// The Workers AI adapter.
const sseStream = (chunks, { onCancel } = {}) => new ReadableStream({ start(c) { for (const s of chunks) c.enqueue(new TextEncoder().encode(s)); c.close(); }, cancel() { onCancel?.(); } });
const envFor = run => ({ TALKER_MODEL: 't', TTS_MODEL: 'tts', AI: { run } });

test('chatStream keeps the final SSE line when the stream ends without a trailing newline', async () => {
  const ai = workersAI(envFor(async () => sseStream(['data: {"response":"Hel"}\n\ndata: {"response":"lo"}'])));
  const got = []; for await (const d of ai.chatStream([])) got.push(d);
  assert.deepEqual(got, ['Hel', 'lo']);
});

test('chatStream cancels the reader when the consumer abandons it', async () => {
  let cancelled = false;
  const ai = workersAI(envFor(async () => new ReadableStream({ pull(c) { c.enqueue(new TextEncoder().encode('data: {"response":"x"}\n\n')); }, cancel() { cancelled = true; } })));
  for await (const _ of ai.chatStream([])) break;
  for (let i = 0; i < 50 && !cancelled; i++) await new Promise(r => setTimeout(r, 5)); // the cancel travels through the decoder pipe
  assert.equal(cancelled, true);
});

test('chatStream cancels a hung read when the signal aborts', async () => {
  let cancelled = false; const ctl = new AbortController();
  const ai = workersAI(envFor(async () => new ReadableStream({ pull() { return new Promise(() => {}); }, cancel() { cancelled = true; } })));
  const it = ai.chatStream([], { signal: ctl.signal })[Symbol.asyncIterator]();
  const next = it.next(); setTimeout(() => ctl.abort(), 10);
  const r = await Promise.race([next, new Promise(res => setTimeout(() => res('hung'), 500))]);
  assert.notEqual(r, 'hung'); assert.equal(cancelled, true);
});

test('chatStream reports finish_reason', async () => {
  const ai = workersAI(envFor(async () => sseStream(['data: {"choices":[{"delta":{"content":"Hi"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n'])));
  let reason = null; const got = []; for await (const d of ai.chatStream([], { onFinish: r => { reason = r; } })) got.push(d);
  assert.deepEqual(got, ['Hi']); assert.equal(reason, 'length');
});

test('synthesize rejects when its signal aborts (a hung provider call)', async () => {
  const ai = workersAI({ TTS_MODEL: 'tts', TTS_VOICE: 'v', AI: { run: () => new Promise(() => {}) } });
  const ctl = new AbortController(); setTimeout(() => ctl.abort(), 10);
  await assert.rejects(ai.synthesize('Hi.', 'atlas', 'en', { signal: ctl.signal }), { name: 'AbortError' });
  await assert.rejects(ai.synthesize('Hi.', 'atlas', 'en', { signal: AbortSignal.abort() }), { name: 'AbortError' });
});
