// ATL-71: the Session's streaming speech path. A piece's audio is sent as its chunks arrive (not after the whole synthesis), in order across
// pipelined pieces, with one retry only before the first byte, a quiet end after a mid-stream failure, a gap timeout, and no change at all
// when the switch is off. Fakes only: a controllable synthesizeStream, no network, real (small) timers for the timeouts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { clearPcmCache } from '../src/session.js';
import { GREETINGS, FILLERS } from '../src/languages.js';
const spoken = calls => calls.tts.filter(t => !FILLERS.en.includes(t));
import { START, interaction, until, harness } from './interaction-harness.js';

const waitFor = async (cond, ms = 3000) => { const end = Date.now() + ms; while (!cond() && Date.now() < end) await new Promise(r => setTimeout(r, 5)); assert.ok(cond(), 'condition not reached'); }; // real time, for the gap timeout
const settle = () => new Promise(r => setImmediate(r));
const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
const ON = () => interaction(c => { c.voice.streaming = true; });
// A synthesizeStream whose chunks the test hands out by hand. streams[i] is the i-th call.
function fakeStream(streams) {
  return async function* (text, speaker, lang, { signal } = {}) {
    const s = { text, signal, queue: [], err: null, ended: false, wake: null,
      push(n, fill = 1) { this.queue.push(new Uint8Array(n).fill(fill)); this.poke(); }, end() { this.ended = true; this.poke(); }, fail(e = new Error('boom')) { this.err = e; this.poke(); }, poke() { const w = this.wake; this.wake = null; w?.(); } };
    streams.push(s);
    signal?.addEventListener('abort', () => s.poke(), { once: true });
    for (;;) {
      if (signal?.aborted) throw abortError();
      if (s.queue.length) { yield s.queue.shift(); continue; }
      if (s.err) throw s.err;
      if (s.ended) return;
      await new Promise(r => { s.wake = r; });
    }
  };
}
async function make({ on = true, stream = true, session = {}, ai = {} } = {}) {
  const streams = [], sent = [], events = [], metrics = []; // own metric sink: the shared harness lets a metric's own `name` field (an error name) replace the metric name
  const extra = { ...(stream ? { synthesizeStream: fakeStream(streams) } : {}), ...ai };
  const h = harness({ session: { interaction: on ? await ON() : await interaction(null), metric: (name, v) => metrics.push({ ...v, name }), io: { send: e => events.push(e), sendBytes: b => sent.push([b.length, b[0]]), close: () => {} }, ...session } }, extra);
  return { ...h, streams, sent, events, metrics };
}
const begin = async h => { await h.s.onText(START()); await until(() => h.streams.length >= 1 && h.sent.length >= 5); await settle(); }; // the greeting (4800 bytes) is out
const texts = h => h.events.filter(e => e.type === 'agent_text').map(e => e.text);
const named = (h, n) => h.metrics.filter(m => m.name === n);

test('first audio is sent before the stream has finished, with the piece text on the first slice', async () => {
  const h = await make(); await begin(h);
  assert.equal(h.streams[0].text, 'Thanks.');
  const greeting = h.sent.length; // the cached/whole-path greeting is already out (4800 bytes)
  h.streams[0].push(2000); // 960 + 960 + 80, the stream has NOT ended
  await until(() => h.sent.length === greeting + 3);
  assert.deepEqual(h.sent.slice(greeting).map(x => x[0]), [960, 960, 80]);
  assert.ok(texts(h).includes(' Thanks.'), 'the text arrives with its first audio');
  assert.equal(h.streams[0].ended, false);
  h.streams[0].push(960); await until(() => h.sent.length === greeting + 4); // more of the same piece, no text again
  assert.equal(texts(h).filter(t => t === ' Thanks.').length, 1);
  h.streams[0].end(); h.streams[1].end();
});

test('pipelined pieces: later pieces synthesise ahead but their audio waits its turn', async () => {
  const h = await make(); await begin(h); await until(() => h.streams.length === 2);
  const greeting = h.sent.length;
  h.streams[1].push(960, 2); await settle(); await settle();
  assert.equal(h.sent.length, greeting, 'the second piece has audio but the first is not finished');
  h.streams[0].push(960, 1); await until(() => h.sent.length === greeting + 1);
  h.streams[0].end(); await until(() => h.sent.length === greeting + 2);
  assert.deepEqual(h.sent.slice(greeting), [[960, 1], [960, 2]], 'first piece, then the second');
  h.streams[1].push(960, 2); await until(() => h.sent.length === greeting + 3); h.streams[1].end();
  await until(() => !h.s.busy());
  assert.deepEqual(texts(h), [GREETINGS.en, ' Thanks.', ' What was the baseline?']);
});

test('a failure before the first byte is retried once; the audio of the retry is the only audio', async () => {
  const h = await make(); await begin(h);
  h.streams[0].fail(Object.assign(new Error('x'), { code: 7 }));
  await until(() => h.streams.filter(s => s.text === 'Thanks.').length === 2);
  assert.deepEqual(named(h, 'reply_error').map(m => [m.phase, m.retry, m.code]), [['tts', 1, 7]]);
  const greeting = h.sent.length; const again = h.streams.filter(s => s.text === 'Thanks.')[1];
  again.push(960, 3); await until(() => h.sent.length === greeting + 1); again.end(); h.streams.find(s => s.text.startsWith('What')).end();
  await until(() => !h.s.busy());
  assert.equal(h.sent.filter(x => x[1] === 3).length, 1);
});

test('a second failure before any audio skips the piece: its words are shown unvoiced, never retried a third time', async () => {
  const h = await make(); await begin(h);
  h.streams[0].fail(); await until(() => h.streams.filter(s => s.text === 'Thanks.').length === 2);
  h.streams.filter(s => s.text === 'Thanks.')[1].fail();
  await until(() => h.events.some(e => e.type === 'quality_warning'));
  assert.ok(texts(h).includes(' Thanks.'), 'the words are shown (marked unvoiced), as on the whole path');
  assert.equal(h.streams.filter(s => s.text === 'Thanks.').length, 2);
  h.streams.find(s => s.text.startsWith('What')).end();
});

test('a failure after audio started ends the piece: no repeat, a partial metric, a cut-short warning, the piece marked cut off in history, the reply goes on', async () => {
  const h = await make(); await begin(h);
  const greeting = h.sent.length;
  h.streams[0].push(960, 1); await until(() => h.sent.length === greeting + 1);
  h.streams[0].fail(Object.assign(new Error('cut'), { code: 5 }));
  await until(() => named(h, 'reply_error').length === 1);
  assert.deepEqual(named(h, 'reply_error').map(m => [m.phase, m.partial, m.retry, m.code]), [['tts', 1, undefined, 5]]);
  h.streams[1].push(960, 2); await until(() => h.sent.length === greeting + 2); h.streams[1].end();
  await until(() => !h.s.busy());
  assert.equal(h.streams.filter(s => s.text === 'Thanks.').length, 1, 'never synthesised again');
  assert.deepEqual(h.sent.slice(greeting), [[960, 1], [960, 2]]);
  assert.equal(h.events.filter(e => e.type === 'quality_warning').length, 1, 'the consultant is told the reply was cut short');
  assert.match(h.events.find(e => e.type === 'quality_warning').message, /cut short/);
  const said = h.s.history.filter(m => m.role === 'assistant').at(-1).content; // never recorded as said: the clipped piece carries the cut marker, the whole piece is not history
  assert.ok(said.includes('Thanks. [cut off]'), said);
  assert.ok(!said.includes('Thanks. What'), 'no unmarked run-on of the cut piece into the next');
});

test('a gap between chunks longer than the gap timeout ends the piece quietly and aborts the provider stream', async () => {
  const h = await make({ session: { ttsTimeout: 5000, ttsGapTimeout: 30 } }); await begin(h);
  const greeting = h.sent.length;
  h.streams[0].push(960, 1); await until(() => h.sent.length === greeting + 1);
  await until(() => h.streams[0].signal.aborted);
  await until(() => named(h, 'reply_timeout').length === 1);
  assert.deepEqual(named(h, 'reply_timeout')[0].phase, 'tts');
  await until(() => named(h, 'reply_error').some(m => m.partial === 1));
  assert.equal(h.streams.filter(s => s.text === 'Thanks.').length, 1, 'no retry after audio');
  h.streams[1].end();
});

test('no first chunk within ttsTimeout: aborted and retried once, before any audio', async () => {
  const h = await make({ session: { ttsTimeout: 30, ttsGapTimeout: 5000 } }); await begin(h);
  await until(() => h.streams.filter(s => s.text === 'Thanks.').length === 2);
  assert.ok(h.streams[0].signal.aborted);
  assert.equal(named(h, 'reply_timeout')[0].phase, 'tts');
  h.streams.filter(s => s.text === 'Thanks.')[1].end(); h.streams.find(s => s.text.startsWith('What')).end();
});

test('an interruption aborts the stream and nothing more is sent', async () => {
  const h = await make(); await begin(h);
  const greeting = h.sent.length;
  h.streams[0].push(960, 1); await until(() => h.sent.length === greeting + 1);
  h.s.interrupt();
  await until(() => h.streams[0].signal.aborted && h.streams[1].signal.aborted);
  h.streams[0].push(960, 1); await settle(); await settle();
  assert.equal(h.sent.length, greeting + 1);
  await until(() => !h.s.speaking);
});

test('a complete short piece is cached; the next time it plays from the cache through the old path with no stream call', async () => {
  const h = await make(); await begin(h);
  h.streams[0].push(4800, 1); h.streams[0].end(); h.streams[1].push(960, 2); h.streams[1].end();
  await until(() => !h.s.busy());
  const second = await make(); await second.s.onText(START());
  await until(() => !second.s.busy());
  assert.equal(second.streams.length, 0, 'every piece was complete and short, so all come from the cache');
  assert.ok(!second.calls.tts.includes('Thanks.') && !second.calls.tts.includes('What was the baseline?'));
  assert.deepEqual(second.sent.filter(x => x[1] === 1).length > 0, true);
});

test('a piece cut off by a failure is not cached: the next session streams it again', async () => {
  const h = await make(); await begin(h);
  h.streams[0].push(960, 1); h.streams[0].fail(); h.streams[1].end();
  await until(() => !h.s.busy());
  const second = await make(); await begin(second);
  assert.equal(second.streams[0].text, 'Thanks.');
  second.streams[0].end(); second.streams[1]?.end();
});

test('switch off, or an adapter without synthesizeStream: today\'s whole path, no stream call', async () => {
  for (const opts of [{ on: false }, { on: true, stream: false }]) {
    clearPcmCache();
    const h = await make(opts); await h.s.onText(START());
    await until(() => !h.s.busy() && spoken(h.calls).length >= 3);
    assert.deepEqual(spoken(h.calls), [GREETINGS.en, 'Thanks.', 'What was the baseline?']);
    assert.equal(h.streams.length, 0);
    assert.equal(named(h, 'tts').every(m => m.streamed === undefined && m.first_ms === undefined), true);
  }
});

test('metrics: a streamed piece reports first_ms and streamed:1 on its tts metric; the greeting keeps the old shape', async () => {
  const h = await make(); await begin(h);
  h.streams[0].push(4800, 1); await until(() => h.sent.length >= 10); h.streams[0].end(); h.streams[1].push(960, 2); h.streams[1].end();
  await until(() => !h.s.busy());
  const tts = named(h, 'tts');
  const own = m => Object.keys(m).filter(k => !['sid', 'cv', 'name'].includes(k));
  assert.deepEqual(own(tts[0]), ['ms', 'audio_ms', 'chars', 'cached']);
  const streamed = tts.filter(m => m.streamed === 1);
  assert.equal(streamed.length, 2);
  for (const m of streamed) { assert.ok(Number.isFinite(m.first_ms) && m.first_ms <= m.ms, JSON.stringify(m)); assert.equal(m.cached, 0); }
  assert.equal(streamed[0].audio_ms, 100);
});
test('run summary: counters.streamed is 1 when a piece was streamed, 0 when the run did not stream', async () => {
  const on = await make(); await begin(on); on.streams[0].end(); on.streams[1].end(); await until(() => !on.s.busy()); await on.s.end(true, 'client_end');
  assert.equal(on.runs[0].counters.streamed, 1);
  clearPcmCache();
  const off = await make({ on: false }); await off.s.onText(START()); await until(() => !off.s.busy()); await off.s.end(true, 'client_end');
  assert.equal(off.runs[0].counters.streamed, 0);
});

test('run summary: counters.streamed is the session\'s own flag; a tally of the same name cannot overwrite it', async () => {
  const h = await make({ on: false }); await h.s.onText(START()); await until(() => !h.s.busy());
  h.s.tallies.streamed = 99; await h.s.end(true, 'client_end');
  assert.equal(h.runs[0].counters.streamed, 0);
});

test('a retried piece is timed from its successful attempt, and its tts metric says retry:1', async () => {
  const clock = { t: 1000 };
  const h = await make({ session: { now: () => clock.t, sleep: async ms => { if (ms === 250) clock.t += 0.5; else await settle(); } } }); await begin(h); // only the retry backoff moves the clock
  clock.t += 3; h.streams[0].fail(); // the failed attempt took 3 s, the backoff 0.5 s
  await until(() => h.streams.filter(s => s.text === 'Thanks.').length === 2);
  const again = h.streams.filter(s => s.text === 'Thanks.')[1];
  clock.t += 0.25; again.push(960, 3); await settle(); await settle(); clock.t += 0.25; again.end(); h.streams.find(s => s.text.startsWith('What')).end();
  await until(() => !h.s.busy());
  const m = named(h, 'tts').find(x => x.chars === 7 && x.streamed === 1);
  assert.equal(m.retry, 1);
  assert.equal(m.first_ms, 250); assert.equal(m.ms, 500);
  assert.equal(named(h, 'tts').filter(x => x.retry).length, 1, 'only the retried piece carries it');
});

test('partial failures (audio was heard) do not count toward the voice-unavailable limit, however many in a row', async () => {
  const talk = async function* () { for (const d of ['Thanks. ', 'What was the baseline for triage time before the rollout began in the three regions? ', 'And how did you measure the same thing again once the new process was in place?']) yield d; };
  const h = await make({ session: { ttsTimeout: 5000, ttsGapTimeout: 20 }, ai: { chatStream: talk } }); await h.s.onText(START());
  for (let i = 0; i < 3; i++) { // each piece: some audio, then silence past the gap timeout
    await waitFor(() => h.streams.length > i); const st = h.streams[i];
    st.push(960, i + 1); await waitFor(() => st.signal.aborted);
  }
  await waitFor(() => named(h, 'reply_error').filter(m => m.partial === 1).length === 3);
  await waitFor(() => !h.s.busy());
  assert.equal(h.streams.length, 3);
  assert.ok(h.events.every(e => !(e.type === 'error' || e.code === 'voice-unavailable')), JSON.stringify(h.events.filter(e => e.type === 'error')));
  assert.equal(h.s.finished, false);
  assert.equal(h.s.ttsFails, 0, 'a clipped piece is not a failed one');
});

test('order is strict when a later piece finishes streaming before the earlier one', async () => {
  const h = await make(); await begin(h); await until(() => h.streams.length === 2);
  const greeting = h.sent.length;
  h.streams[1].push(1920, 2); h.streams[1].end(); await settle(); await settle();
  assert.equal(h.sent.length, greeting, 'nothing of the later piece is sent first');
  h.streams[0].push(960, 1); await until(() => h.sent.length === greeting + 1);
  h.streams[0].push(960, 1); h.streams[0].end(); await until(() => !h.s.busy());
  assert.deepEqual(h.sent.slice(greeting).map(x => x[1]), [1, 1, 2, 2], 'the whole earlier piece, then the whole later one');
  assert.deepEqual(texts(h), [GREETINGS.en, ' Thanks.', ' What was the baseline?']);
});

test('after streamed pieces the stage has left synthesizing and no synthesis is counted as in flight', async () => {
  const h = await make(); await begin(h); await until(() => h.streams.length === 2);
  assert.ok(h.s.synthing > 0);
  h.streams[0].push(960, 1); h.streams[0].end(); h.streams[1].push(960, 2); h.streams[1].end();
  await until(() => !h.s.busy());
  assert.equal(h.s.synthing, 0);
  assert.notEqual(h.s.replyStage, 'synthesizing');
  assert.ok(!['synthesizing'].includes(h.s.stage), h.s.stage);
});

test('an interruption during the retry backoff sends nothing, does not retry, and leaves no unhandled rejection', async () => {
  const rejections = []; const onRej = e => rejections.push(e); process.on('unhandledRejection', onRej);
  try {
    let release; const gate = new Promise(r => { release = r; }); let backoff = 0;
    const h = await make({ session: { sleep: async ms => { if (ms === 250) { backoff++; await gate; } else await settle(); } } }); await begin(h);
    const greeting = h.sent.length;
    h.streams[0].fail(); await until(() => backoff === 1);
    h.s.interrupt(); release();
    await until(() => !h.s.speaking);
    for (let i = 0; i < 5; i++) await settle();
    assert.equal(h.sent.length, greeting, 'nothing pushed');
    assert.equal(h.streams.filter(s => s.text === 'Thanks.').length, 1, 'no second attempt for a withdrawn reply');
    assert.deepEqual(rejections, []);
  } finally { process.off('unhandledRejection', onRej); }
});

test('ttsFails after a partial failure: neither counted as a failure nor reset by it', async () => {
  const h = await make(); await begin(h); await until(() => h.streams.length === 2);
  h.streams[0].fail(); await until(() => h.streams.filter(s => s.text === 'Thanks.').length === 2);
  h.streams.filter(s => s.text === 'Thanks.')[1].fail(); // a whole failure: one counted
  await until(() => h.s.ttsFails === 1);
  h.streams[1].push(960, 2); h.streams[1].fail();
  await until(() => named(h, 'reply_error').some(m => m.partial === 1));
  await until(() => !h.s.busy());
  assert.equal(h.s.ttsFails, 1);
});

// Golden: the scripted reply through today's whole path. The golden is captured by running the off path (the original code route);
// the switch absent from the config, and the switch off with a streaming adapter present, must produce the same bytes and events.
const noTime = e => Object.fromEntries(Object.entries(e).filter(([k]) => !/^(t|ts|at|time|timestamp)$|_ms$/.test(k)));
async function scripted({ absent = false, stream = true }) {
  clearPcmCache();
  const bytes = [], events = [];
  const cfg = await interaction(c => { if (absent) delete c.voice.streaming; else c.voice.streaming = false; });
  const h = await make({ on: false, stream, session: { interaction: cfg, io: { send: e => events.push(e), sendBytes: b => bytes.push(Buffer.from(b).toString('hex')), close: () => {} } } });
  await h.s.onText(START()); await until(() => !h.s.busy() && spoken(h.calls).length >= 3);
  return { bytes, events: events.map(noTime), streamCalls: h.streams.length, wholeCalls: h.calls.tts.length };
}
test('golden: with the switch off, and with it absent, the bytes and events equal the original whole path', async () => {
  const golden = await scripted({ stream: false }); // no streaming adapter at all: the original path
  assert.ok(golden.bytes.length >= 15 && golden.events.some(e => e.type === 'agent_text'), 'the golden is a real run');
  const off = await scripted({}); // switch off, adapter present
  const absent = await scripted({ absent: true }); // switch absent from the config, adapter present
  for (const [name, run] of [['off', off], ['absent', absent]]) {
    assert.equal(run.streamCalls, 0, name + ': synthesizeStream is never called');
    assert.deepEqual(run.bytes, golden.bytes, name + ': the same audio bytes');
    assert.deepEqual(run.events, golden.events, name + ': the same events');
    assert.equal(run.wholeCalls, golden.wholeCalls);
  }
});
