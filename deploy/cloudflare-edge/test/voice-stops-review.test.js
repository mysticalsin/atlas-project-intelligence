// Review follow-ups to "voice stops" (ec161b0): flow control after an AudioContext halt, adapter timeouts that cover the
// provider call itself, honest failure accounting (no fillers, no unvoiced text recorded as heard), and clean end paths.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Session, clearPcmCache, LEAD_MS, TTS_TIMEOUT_MS, MUTE_REPLIES } from '../src/session.js';
import { workersAI } from '../src/app.js';
import { GREETINGS, FILLERS } from '../src/languages.js';
import { TIME_UP } from '../src/policy.generated.js';

const PROJECT = { title: 'Project Falcon (synthetic)', consultant: 'Alex', role: 'Designer', sector: 'Insurance', stage: 'Pilot', answers: [] };
const START = JSON.stringify({ type: 'start', consent: true, csrf: 'tok', project: PROJECT, voice: 'asteria', capture: true, memory: false });
const GAP = 'ab'.repeat(16);
const GAP_START = JSON.stringify({ type: 'start', consent: true, csrf: 'tok', project: PROJECT, capture: true, gap: GAP });
const RESOLVED = { asks: [{ id: 'G1', field: 'evidence', label: 'x', ask: 'Proof the bid needs: an audited report' }], bidAlias: 'b', referenceId: 'r', projectId: 'p' };
const open = new Set();
test.afterEach(async () => { for (const s of open) if (!s.finished) await s.end(false, 'test'); open.clear(); clearPcmCache(); });
const tick = () => new Promise(r => setImmediate(r));
const until = async (cond, n = 6000) => { for (let i = 0; i < n && !cond(); i++) await tick(); assert.ok(cond(), 'condition not reached'); };
const untilReal = async (cond, ms = 3000) => { for (const end = Date.now() + ms; Date.now() < end && !cond();) await new Promise(r => setTimeout(r, 2)); assert.ok(cond(), 'condition not reached'); };
const aiError = (code) => Object.assign(new Error('provider failure'), { name: 'AiError', code });
const abortable = o => new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
const pcm = n => new Uint8Array(n).fill(1);
const cached = t => t === GREETINGS.en || FILLERS.en.includes(t);

// virtual: sleep() advances the clock. gate: a sleep of exactly this many ms waits for release() (to hold the retry backoff).
function make({ ai = {}, session = {}, virtual = false, gate = 0 } = {}) {
  const events = [], metrics = [], sent = []; let t = 1000, closed = false, release = null;
  const base = { async transcribe() { return ''; }, async synthesize() { return pcm(4800); },
    async *chatStream() { for (const d of ['Thanks. ', 'What was ', 'the baseline?']) yield d; }, async analyst() { return []; } };
  const sleep = ms => {
    if (gate && ms === gate) return new Promise(r => { release = r; });
    if (virtual) t += ms / 1000;
    return tick();
  };
  const s = new Session({ ...session, io: { send: e => events.push(e), sendBytes: b => sent.push({ n: b.length, t }), close: () => { closed = true; } },
    ai: { ...base, ...ai }, csrf: 'tok', voice: 'asteria', model: 'm', now: () => t, sleep, metric: (name, v) => metrics.push({ ...v, name }) });
  open.add(s);
  return { s, events, metrics, sent, now: () => t, closed: () => closed, release: () => release?.(), gated: () => !!release };
}
const errors = h => h.events.filter(e => e.type === 'error');
const warnings = h => h.events.filter(e => e.type === 'quality_warning');
const ends = h => h.metrics.filter(x => x.name === 'session_end');
const total = h => h.sent.reduce((a, c) => a + c.n, 0);

// ---- B1: acknowledgements resume after an AudioContext halt ----
test('B1: after a 3 s AudioContext halt the reply is still sent at about real time (acks resume with a played deficit)', async () => {
  const REPLY = 480000; // 10 s
  const h = make({ virtual: true, ai: { async *chatStream() { yield 'A long sentence for the test.'; },
    async synthesize(text) { return pcm(cached(text) ? 4800 : REPLY); } } });
  const wanted = 4800 + REPLY; let played = 0, seen = 0, t0 = null, haltFrom = null;
  await h.s.onText(START);
  for (let i = 0; i < 20000 && !(total(h) >= wanted && h.sent.length) ; i++) {
    await tick();
    const item = h.s.currentItem, now = h.now();
    if (item && t0 === null && h.sent.length > 1) { t0 = now; haltFrom = now + 1; }
    const halted = haltFrom !== null && now >= haltFrom && now < haltFrom + 3;
    for (; seen < h.sent.length; seen++) if (!halted) played += h.sent[seen].n / 48; // dropped or flushed while halted
    if (item && h.s.sentMs[item] && !halted) await h.s.onText(JSON.stringify({ type: 'playback', item_id: item, played_ms: Math.min(played, h.s.sentMs[item]) }));
  }
  const spent = h.now() - 1000;
  assert.ok(total(h) >= wanted, 'all audio was sent');
  assert.ok(spent < 25, 'a 10 s reply with a 3 s halt took ' + spent.toFixed(1) + ' virtual s');
});

test('B1: acks only clear the stalled mode once the deficit is back within LEAD_MS; a new item returns to ack pacing', async () => {
  const h = make({ virtual: true });
  await h.s.onText(START); await until(() => !h.s.busy());
  const s = h.s; s.ackStalled = true; s.sentMs.a = 5000; s.playedMs.a = 0; s.currentItem = 'a';
  await s.onText(JSON.stringify({ type: 'playback', item_id: 'a', played_ms: 1000 }));
  assert.equal(s.ackStalled, true, 'still 4 s behind: wall-clock pacing stays');
  await s.onText(JSON.stringify({ type: 'playback', item_id: 'a', played_ms: 5000 - LEAD_MS }));
  assert.equal(s.ackStalled, false, 'back within the lead');
  s.ackStalled = true; s.sentMs.b = 100;
  await s.onText(JSON.stringify({ type: 'playback', item_id: 'b', played_ms: 20 }));
  assert.equal(s.ackStalled, true, 'a report about an item she is not sending says nothing about the one she is sending');
  s.currentItem = 'b'; // pace makes b current with its first chunk, before the browser can report it
  await s.onText(JSON.stringify({ type: 'playback', item_id: 'b', played_ms: 20 }));
  assert.equal(s.ackStalled, false, 'a new item returns to ack pacing on its first ack');
});

// ---- S1: the adapter covers AI.run itself ----
const envFor = run => ({ TALKER_MODEL: 't', TTS_MODEL: 'tts', TTS_VOICE: 'v', AI: { run } });
test('S1: chatStream stops when AI.run never returns the stream and the signal aborts', async () => {
  const ctl = new AbortController(); let opts = null;
  const ai = workersAI(envFor((_m, _i, o) => { opts = o; return new Promise(() => {}); }));
  const it = ai.chatStream([], { signal: ctl.signal, affinity: 'x' })[Symbol.asyncIterator]();
  const next = it.next().then(() => 'done', e => e.name); setTimeout(() => ctl.abort(), 10);
  assert.equal(await Promise.race([next, new Promise(r => setTimeout(() => r('hung'), 500))]), 'AbortError');
  assert.ok(opts?.signal instanceof AbortSignal, 'the signal also reaches the binding');
  assert.equal(opts.extraHeaders['x-session-affinity'], 'x');
});
test('S1: a stream that arrives after the abort is cancelled, not leaked', async () => {
  const ctl = new AbortController(); let cancelled = false, finish;
  const ai = workersAI(envFor(() => new Promise(r => { finish = () => r(new ReadableStream({ cancel() { cancelled = true; } })); })));
  const next = ai.chatStream([], { signal: ctl.signal })[Symbol.asyncIterator]().next().catch(() => 'aborted');
  ctl.abort(); assert.equal(await Promise.race([next, new Promise(r => setTimeout(() => r('hung'), 300))]), 'aborted'); finish();
  for (let i = 0; i < 50 && !cancelled; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(cancelled, true);
});
test('the first-token timeout works through the adapter even when AI.run hangs', async () => {
  let runs = 0;
  const ai = workersAI(envFor((_m, _i, o) => { runs++; return runs === 1 ? new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(new Error('x')))) : new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: {"response":"Back."}\n\n')); c.close(); } }); }));
  const h = make({ session: { llmFirstTimeout: 25 }, ai: { chatStream: ai.chatStream.bind(ai) } });
  await h.s.onText(START); await until(() => h.metrics.some(x => x.name === 'tts' && x.chars === 5));
  assert.equal(runs, 2); assert.deepEqual(errors(h), []);
});
test('ElevenLabs gets the session abort signal as well as its own timeout', async () => {
  const real = globalThis.fetch; let init = null;
  globalThis.fetch = (_u, i) => { init = i; return new Promise(() => {}); };
  try {
    const ai = workersAI({ ...envFor(() => {}), ELEVENLABS_API_KEY: 'k' });
    const ctl = new AbortController();
    const p = ai.synthesize('Bonjour.', 'atlas', 'fr', { signal: ctl.signal }).catch(e => e.name);
    await tick(); ctl.abort();
    assert.equal(await p, 'AbortError');
    assert.equal(init.signal.aborted, true, 'the fetch itself was aborted');
  } finally { globalThis.fetch = real; }
});

// ---- S2 / S3: failure accounting ----
test('the TTS timeout is 4 s', () => assert.equal(TTS_TIMEOUT_MS, 4000));

test('S2: cached acknowledgement fillers do not defeat the mute rule (talker down, fillers still play)', async () => {
  const h = make({ ai: { async *chatStream() { throw aiError(3010); } } });
  await h.s.onText(START);
  for (let i = 0; i < 10 && !h.s.finished; i++) { await until(() => !h.s.busy() || h.s.finished); if (!h.s.finished) h.s.startReply(undefined, { filler: FILLERS.en[0], turn: 1 }); }
  await until(() => h.s.finished);
  assert.equal(errors(h).length, 1); assert.equal(errors(h)[0].code, 'voice-unavailable');
  assert.ok(MUTE_REPLIES <= 10);
});
test('S2: a total TTS outage over 10 replies ends the session (greeting and fillers are cached)', async () => {
  const h = make({ ai: { async synthesize(text) { if (cached(text)) return pcm(4800); throw aiError(3040); } } });
  await h.s.onText(START);
  for (let i = 0; i < 10 && !h.s.finished; i++) { await until(() => !h.s.busy() || h.s.finished); if (!h.s.finished) h.s.startReply(undefined, { filler: FILLERS.en[0], turn: 1 }); }
  await until(() => h.s.finished);
  assert.equal(errors(h).length, 1); assert.equal(errors(h)[0].code, 'voice-unavailable');
  assert.equal(ends(h)[0].reason, 'voice_unavailable');
});
test('S3: hung TTS plus a consultant who keeps speaking still ends the session (interrupt does not hide the failures)', async () => {
  let calls = 0;
  const h = make({ session: { ttsTimeout: 20 }, ai: { async synthesize(text, _v, _l, o) { if (cached(text)) return pcm(4800); calls++; return abortable(o); } } });
  await h.s.onText(START);
  for (let i = 0; i < 8 && !h.s.finished; i++) {
    await untilReal(() => !h.s.busy() || h.s.finished); if (h.s.finished) break;
    const before = h.metrics.filter(x => x.name === 'reply_timeout').length; h.s.startReply('Say something.');
    await untilReal(() => h.metrics.filter(x => x.name === 'reply_timeout').length > before || h.s.finished); // one attempt timed out, the retry is in flight and hung: the consultant speaks
    if (!h.s.finished) h.s.interrupt();
  }
  await untilReal(() => h.s.finished);
  assert.equal(errors(h)[0]?.code, 'voice-unavailable'); assert.equal(ends(h)[0].reason, 'voice_unavailable');
});
test('S3: a successful uncached synthesis resets the run of failures', async () => {
  let n = 0;
  const h = make({ ai: { async *chatStream() { yield 'One is a sentence of some length here. '; yield 'Two is a sentence of some length here. '; yield 'Three is a sentence of some length here.'; },
    async synthesize(text) { if (cached(text)) return pcm(4800); n++; if (n % 3 !== 0) throw aiError(3040); return pcm(4800); } } });
  await h.s.onText(START); await until(() => !h.s.busy());
  for (let i = 0; i < 3; i++) { h.s.startReply('Again.'); await until(() => !h.s.busy()); }
  assert.equal(h.s.finished, false); assert.deepEqual(errors(h), []);
});

// ---- S4: unvoiced text is not recorded as heard ----
const THREE = ['One. ', 'Two is a long sentence that goes on for quite a while, with plenty of words in it. ', 'Three.'];
const failTwo = { async *chatStream() { yield* THREE; }, async synthesize(text) { if (text.startsWith('Two')) throw aiError(3040); return pcm(4800); } };
test('S4: a skipped phrase stays on screen but never reaches live.text; history tags it as not voiced', async () => {
  const h = make({ ai: failTwo });
  await h.s.onText(START); await until(() => !h.s.busy() && h.sent.length >= 3 && h.s.queue.length === 0);
  await until(() => h.events.filter(e => e.type === 'agent_text').map(e => e.text).join('').includes('Three.'));
  const shown = h.events.filter(e => e.type === 'agent_text').map(e => e.text).join('');
  assert.ok(shown.includes('Two is a long sentence'), 'on screen');
  assert.ok(!h.s.live.text.includes('Two is a long sentence'), 'not in live.text: ' + h.s.live.text);
  assert.ok(h.s.live.text.includes('One.') && h.s.live.text.includes('Three.'));
  const said = h.s.history.filter(m => m.role === 'assistant').at(-1).content;
  assert.match(said, /Two is a long sentence[^\[]*\[shown on screen, not voiced\]/);
  assert.ok(!/One\. \[shown/.test(said) && !/Three\.\s*\[shown/.test(said), 'voiced phrases are not tagged: ' + said);
});
test('S4: a reply cut short is recorded from what was voiced only', async () => {
  const h = make({ ai: failTwo });
  await h.s.onText(START); await until(() => !h.s.busy());
  h.s.history.length = 0; h.s.startReply('Again.'); await until(() => h.s.live?.item === 'agent-2' && h.s.live.text.includes('One.'));
  h.s.interrupt();
  const last = h.s.history.at(-1)?.content ?? '';
  assert.ok(!last.includes('Two is a long sentence'), 'recorded: ' + last);
});
test('S4: gap mode: a reply whose ask phrase was skipped is not an attempt', async () => {
  const h = make({ session: { gaps: async () => RESOLVED }, ai: { async *chatStream() { yield 'Thanks. '; yield 'What was the baseline?'; },
    async synthesize(text) { if (text.startsWith('What was')) throw aiError(3040); return pcm(4800); } } });
  await h.s.onText(GAP_START); await until(() => !h.s.busy() && h.s.queue.length === 0 && h.sent.length >= 2);
  await tick(); await tick();
  assert.ok(!h.s.gapAttempts.G1, 'attempts: ' + JSON.stringify(h.s.gapAttempts));
  assert.equal(h.s.openAsk, null);
});

// ---- S5 / S6 messages ----
test('S5: the microphone watchdog names a paused audio output when playback acks had stopped', async () => {
  const h = make(); await h.s.onText(START); await until(() => !h.s.busy());
  h.s.ackStalled = true; h.s.lastInput = h.now() - 13; h.s.watch(); await until(() => h.closed());
  assert.match(errors(h)[0].message, /Microphone frames stopped/); assert.match(errors(h)[0].message, /sound/i);
});
test('S6: a talker failure with no text says so, and does not claim words are shown on screen', async () => {
  const h = make({ ai: { async *chatStream() { throw aiError(3010); } } });
  await h.s.onText(START); await until(() => h.metrics.filter(x => x.name === 'reply_error').length >= 2 && !h.s.busy());
  assert.equal(warnings(h).length, 1); assert.ok(!/shown on screen/.test(warnings(h)[0].message), warnings(h)[0].message);
});

// ---- nits ----
test('reply_timeout is not reported after the session has ended', async () => {
  const h = make({ session: { ttsTimeout: 30 }, ai: { synthesize: () => new Promise(() => {}) } }); // ignores its signal, never settles
  await h.s.onText(START); await until(() => h.metrics.length > 0 || true);
  await h.s.end(false, 'socket_close');
  const n = h.metrics.filter(x => x.name === 'reply_timeout').length;
  await new Promise(r => setTimeout(r, 100));
  assert.equal(h.metrics.filter(x => x.name === 'reply_timeout').length, n);
});
test('an internal reply error ends the session with reason reply_internal (one error event)', async () => {
  let armed = false;
  const h = make({ ai: { speaks: () => { if (armed) throw new Error('boom'); return true; } } });
  await h.s.onText(START); await until(() => !h.s.busy()); armed = true;
  h.s.startReply('Say something.'); await until(() => h.s.finished);
  assert.equal(errors(h).length, 1); assert.equal(ends(h).length, 1); assert.equal(ends(h)[0].reason, 'reply_internal');
});
test('a closing reply with no audio does not wrap up the interview unheard', async () => {
  const h = make({ ai: { async *chatStream() { yield 'Thank you, goodbye. [[END]]'; }, async synthesize(text) { if (cached(text)) return pcm(4800); throw aiError(3040); } } });
  await h.s.onText(START); await until(() => !h.s.busy());
  let wrapped = 0; h.s.wrapUp = () => { wrapped++; }; h.s.turns = 1;
  h.s.startReply(TIME_UP); await until(() => !h.s.busy() && h.metrics.filter(x => x.name === 'reply_error' && x.phase === 'tts').length >= 2);
  await tick(); await tick();
  assert.equal(wrapped, 0);
});
test('a closing reply that was voiced still wraps up', async () => {
  const h = make({ ai: { async *chatStream() { yield 'Thank you, goodbye. [[END]]'; } } });
  await h.s.onText(START); await until(() => !h.s.busy());
  let wrapped = 0; h.s.wrapUp = () => { wrapped++; }; h.s.turns = 1;
  h.s.startReply(TIME_UP); await until(() => wrapped === 1);
});
test('barge-in during the retry backoff: no second attempt, no warning, no error', async () => {
  let calls = 0;
  const h = make({ gate: 250, ai: { async synthesize(text) { if (cached(text)) return pcm(4800); calls++; throw aiError(3040); } } });
  await h.s.onText(START); await until(() => h.gated());
  const before = calls; h.s.interrupt(); h.release(); await until(() => !h.s.busy() || true); await tick(); await tick();
  assert.equal(calls, before, 'no retry after the consultant spoke'); assert.deepEqual(errors(h), []); assert.equal(warnings(h).length, 0); assert.equal(h.s.finished, false);
});
test('barge-in during an in-flight retry aborts the synthesis, with no warning and no error', async () => {
  const signals = [];
  const h = make({ ai: { async synthesize(text, _v, _l, o) { if (cached(text)) return pcm(4800); signals.push(o.signal); if (signals.length === 1) throw aiError(3040); return abortable(o); } } });
  await h.s.onText(START); await until(() => signals.length >= 2);
  h.s.interrupt(); await tick(); await tick();
  assert.equal(signals[1].aborted, true, 'the in-flight retry was aborted');
  assert.deepEqual(errors(h), []); assert.equal(warnings(h).length, 0);
});
test('fail() followed by a socket close yields exactly one session_end', async () => {
  const h = make(); await h.s.onText(START); await until(() => h.events.some(e => e.type === 'ready'));
  await h.s.fail('x', 'voice-unavailable', 'voice_unavailable'); await h.s.end(false, 'socket_close');
  assert.equal(ends(h).length, 1); assert.equal(ends(h)[0].reason, 'voice_unavailable');
});
