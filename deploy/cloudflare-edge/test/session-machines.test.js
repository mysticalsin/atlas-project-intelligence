// ATL-76: Session regressions for the echo gate, the lifecycle phase and the derived stage. The pure tables are in
// playback-machine.test.js and session-phase.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Session, clearPcmCache } from '../src/session.js';
import { SAMPLE_RATE } from '../src/speech.js';

const PROJECT = { title: 'Project Falcon (synthetic)', role: 'Designer', sector: 'Insurance', stage: 'Pilot', answers: [] };
const START = JSON.stringify({ type: 'start', consent: true, csrf: 'tok', project: PROJECT, voice: 'asteria', capture: false });
function frames(segments) {
  const out = [];
  for (const [sec, amp] of segments) {
    const n = Math.floor(SAMPLE_RATE * sec), pcm = new Uint8Array(n * 2), dv = new DataView(pcm.buffer);
    for (let i = 0; i < n; i++) dv.setInt16(i * 2, Math.trunc(amp * 32767 * Math.sin(2 * Math.PI * 180 * i / SAMPLE_RATE)), true);
    for (let i = 0; i < pcm.length; i += 960) out.push(pcm.slice(i, i + 960));
  }
  return out;
}
const open = new Set();
function harness(said, aiExtra = () => ({}), opts = {}) {
  const events = [], calls = { talker: [], stt: 0, tts: [] }; let t = 1000, closed = false;
  const ai = { async transcribe() { calls.stt += 1; return said[calls.stt - 1] || ''; },
    async synthesize(text) { calls.tts.push(text); return new Uint8Array(4800).fill(1); },
    async *chatStream(m) { calls.talker.push(m); yield 'Great. '; yield calls.talker.length === 2 ? 'Who owned the rollout budget?' : 'What was the baseline?'; }, ...aiExtra(calls) };
  const s = new Session({ ...opts, io: { send: e => events.push(e), sendBytes() {}, close: () => { closed = true; } }, ai, csrf: 'tok', voice: 'asteria', model: 'test-talker', now: () => t, sleep: () => new Promise(r => setImmediate(r)) });
  open.add(s);
  return { s, events, calls, tick: () => { t += 0.02; }, closed: () => closed };
}
test.afterEach(async () => { for (const s of open) if (!s.finished) await s.end(false, 'test'); open.clear(); clearPcmCache(); });
const until = async (cond, n = 3000) => { for (let i = 0; i < n && !cond(); i++) await new Promise(r => setImmediate(r)); assert.ok(cond(), 'condition not reached'); };
const settle = async (n = 200) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
const say = (h, segs) => { for (const f of frames(segs)) { h.tick(); h.s.onBinary(f); } };
const ack = (h, item, ms) => h.s.onText(JSON.stringify({ type: 'playback', item_id: item, played_ms: ms }));
const warnedEcho = h => h.events.some(e => e.type === 'quality_warning' && /its own voice/.test(e.message));

test('echo gate: acks stop, her reply ends by wall clock, and the answer that reuses her words a moment later is kept', async () => {
  // Her audio is 2 s a piece: far beyond the lead, so with one early acknowledgement and then none, pacing falls back to the wall clock.
  const h = harness(['A short answer about the rollout.', 'I owned the rollout budget.'], calls => ({ async synthesize(text) { calls.tts.push(text); return new Uint8Array(96000).fill(1); } }));
  await h.s.onText(START);
  await until(() => !h.s.busy() && h.s.sentMs['agent-1'] > 0);
  h.s.playedMs[h.s.protectedItem] = 1e9;
  say(h, [[1.2, .2], [1.3, .001]]);
  await until(() => h.calls.talker.length === 2 && !h.s.busy() && h.s.live.text.includes('Who owned'));
  await ack(h, h.s.replyItem, 50); // the tab is throttled: the browser reports the start of her question, then nothing more
  assert.equal(h.s.ackStalled, true);
  say(h, [[3.0, .001]]); // three seconds of quiet: her audio is long over by the wall clock
  say(h, [[1.2, .2], [1.3, .001]]); // "I owned the rollout budget": most of her words, but the consultant's own
  await until(() => h.calls.stt === 2); await settle();
  assert.ok(h.s.history.some(m => m.role === 'user' && m.content === 'I owned the rollout budget.'), JSON.stringify(h.s.history));
  assert.equal(warnedEcho(h), false);
});

test('echo gate: speech that starts while her wall-clock-paced audio is still going out is still ignored as echo', async () => {
  const h = harness(['A short answer about the rollout.', 'Who owned the rollout budget?'], calls => ({ async synthesize(text) { calls.tts.push(text); return new Uint8Array(96000).fill(1); } }));
  await h.s.onText(START);
  await until(() => !h.s.busy() && h.s.sentMs['agent-1'] > 0);
  h.s.playedMs[h.s.protectedItem] = 1e9;
  say(h, [[1.2, .2], [1.3, .001]]);
  await until(() => h.calls.talker.length === 2 && !h.s.busy() && h.s.live.text.includes('Who owned'));
  say(h, [[0.6, .5], [1.3, .001]]); // right after her audio: the microphone hears her question
  await until(() => h.calls.stt === 2); await settle();
  assert.equal(h.s.history.filter(m => m.role === 'user').length, 1);
  assert.equal(warnedEcho(h), true);
});

test('lifecycle: microphone audio before the opening is requested is ignored (not queued), then the opening is the first reply', async () => {
  let release; const h = harness(['hello there, are you listening to me now'], () => ({}), { memory: () => new Promise(r => { release = r; }) });
  const starting = h.s.onText(START);
  await settle(5);
  assert.equal(h.events[0].type, 'ready'); assert.equal(h.s.phase, 'resolving');
  say(h, [[1.2, .2], [1.3, .001]]); // "hello" while private memory is still being recalled
  await settle();
  assert.equal(h.calls.stt, 0, 'nothing was transcribed'); assert.equal(h.s.bytesIn, 0); assert.equal(h.s.turns, 0);
  release('PRIVATE MEMORY: earlier'); await starting;
  assert.equal(h.s.phase, 'open');
  await until(() => !h.s.busy() && h.calls.talker.length === 1);
  assert.equal(h.s.replyItem, 'agent-1'); assert.equal(h.s.history.filter(m => m.role === 'user').length, 0);
  assert.equal(h.events.some(e => e.type === 'clear_audio'), false, 'no reply was started and discarded');
});

test('lifecycle: fail during the clean-end window is a no-op, and the phase walks new, open, closing, closed', async () => {
  const h = harness([]);
  assert.equal(h.s.phase, 'new');
  await h.s.onText(START); assert.equal(h.s.phase, 'open');
  let done; h.s.sttChain = new Promise(r => { done = r; }); // the clean end waits for the last words
  const sleep = h.s.sleep; h.s.sleep = () => new Promise(() => {});
  const ending = h.s.onText(JSON.stringify({ type: 'end' }));
  assert.equal(h.s.phase, 'closing'); assert.equal(h.s.alive, false);
  const errors = () => h.events.filter(e => e.type === 'error').length;
  assert.equal(h.s.fail('A second window opened.', 'voice-contract'), undefined); assert.equal(errors(), 0); assert.equal(h.s.phase, 'closing');
  assert.equal(h.s.finished, false);
  h.s.sleep = sleep; done(); await ending;
  assert.equal(h.s.phase, 'closed'); assert.equal(h.s.finished, true);
  assert.equal(h.s.fail('late', 'voice-contract'), undefined); assert.equal(errors(), 0);
});

test('lifecycle: a failed start closes from new; a second start while resolving is refused', async () => {
  const bad = harness([]); await bad.s.onText(JSON.stringify({ type: 'start', consent: true, csrf: 'nope', project: PROJECT }));
  assert.equal(bad.s.phase, 'closed'); assert.equal(bad.events[0].type, 'error');
  let release; const h = harness([], () => ({}), { memory: () => new Promise(r => { release = r; }) });
  const starting = h.s.onText(START); await settle(5);
  await h.s.onText(START);
  assert.ok(h.events.some(e => e.type === 'error' && e.code === 'voice-contract'));
  release(''); await starting; assert.equal(h.s.phase, 'closed'); assert.equal(h.s.timer, null);
});

test('stage is derived from the real state: a transcription finishing while her reply plays does not read as listening', async () => {
  const h = harness(['']);
  await h.s.onText(START);
  await until(() => !h.s.busy() && h.s.sentMs['agent-1'] > 0);
  h.s.setStage('playing', true); // a reply is playing
  let release; h.s.ai.transcribe = () => new Promise(r => { release = r; });
  const pcm = frames([[0.6, .2]]).reduce((a, f) => { const o = new Uint8Array(a.length + f.length); o.set(a); o.set(f, a.length); return o; }, new Uint8Array(0));
  const run = h.s.transcribe(pcm, { endedBy: 'silence' });
  await settle(3);
  assert.equal(h.s.stage, 'playing', 'the reply, not the transcription, is what the session is on');
  release(''); await run;
  assert.equal(h.s.stage, 'playing', 'listening would hide a stalled reply from the stall metric');
  h.s.setStage('listening');
  assert.equal(h.s.stage, 'listening');
});

test('stage: a transcription alone shows as transcribing, then listening', async () => {
  const h = harness(['']);
  await h.s.onText(START);
  await until(() => !h.s.busy() && h.s.sentMs['agent-1'] > 0);
  let release; h.s.ai.transcribe = () => new Promise(r => { release = r; });
  const run = h.s.transcribe(new Uint8Array(9600), { endedBy: 'silence' });
  await settle(3); assert.equal(h.s.stage, 'transcribing');
  release(''); await run; assert.equal(h.s.stage, 'listening');
});
