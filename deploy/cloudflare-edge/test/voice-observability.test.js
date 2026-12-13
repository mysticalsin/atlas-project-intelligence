// ATL-61: stage tracker and stall metric, sid and cv on every metric, and the per-session run summary (numbers and enum labels only).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Session, clearPcmCache } from '../src/session.js';
import { SAMPLE_RATE } from '../src/speech.js';
import { FILLERS } from '../src/languages.js';

const PROJECT = { title: 'Project Falcon (synthetic)', consultant: 'Alex', role: 'Designer', sector: 'Insurance', stage: 'Pilot', answers: [] };
const SECRET = 'SECRET-TRANSCRIPT-TEXT-DO-NOT-LOG';
const START = JSON.stringify({ type: 'start', consent: true, csrf: 'tok', project: PROJECT, voice: 'asteria', capture: true, memory: false });
const open = new Set();
test.afterEach(async () => { for (const s of open) if (!s.finished) await s.end(false, 'test'); open.clear(); clearPcmCache(); });
// The turn budget alone raced the 25 ms provider timers on fast CI runners: wait at least 1 s of wall time as well.
const until = async (cond, n = 4000) => { for (let i = 0, end = Date.now() + 1000; !cond() && (i < n || Date.now() < end); i++) await new Promise(r => setImmediate(r)); assert.ok(cond(), 'condition not reached'); };
function frames(segments) {
  const out = [];
  for (const [sec, amp] of segments) {
    const n = Math.floor(SAMPLE_RATE * sec), pcm = new Uint8Array(n * 2), dv = new DataView(pcm.buffer);
    for (let i = 0; i < n; i++) dv.setInt16(i * 2, Math.trunc(amp * 32767 * Math.sin(2 * Math.PI * 180 * i / SAMPLE_RATE)), true);
    for (let i = 0; i < pcm.length; i += 960) out.push(pcm.slice(i, i + 960));
  }
  return out;
}
function make({ ai = {}, session = {} } = {}) {
  const events = [], metrics = [], runs = []; let t = 1000, closed = false;
  const base = {
    async transcribe() { return SECRET; },
    async synthesize() { return new Uint8Array(4800).fill(1); },
    async *chatStream() { for (const d of ['Thanks. ', 'What was ', 'the baseline?']) yield d; },
    async analyst() { return []; },
  };
  const s = new Session({ ...session, io: { send: e => events.push(e), sendBytes: () => {}, close: () => { closed = true; } },
    ai: { ...base, ...ai }, csrf: 'tok', voice: 'asteria', model: 'test-talker', now: () => t, sleep: () => new Promise(r => setImmediate(r)),
    metric: (name, v) => metrics.push({ ...v, name }), onRun: r => runs.push(r) });
  open.add(s);
  return { s, events, metrics, runs, tick: sec => { t += sec; }, now: () => t, closed: () => closed,
    feed: list => { for (const f of list) { t += 0.02; s.onBinary(f); } } };
}
const stalls = h => h.metrics.filter(m => m.name === 'stall');

test('a hung synthesis emits stall{stage:synthesizing} after 8 s, once', async () => {
  const h = make({ session: { ttsTimeout: 600000 }, ai: { synthesize: (text, _v, _l, o) => FILLERS.en.includes(text) ? Promise.resolve(new Uint8Array(4800).fill(1)) // only the reply's own phrase hangs; the end aborts it
      : new Promise((_, rej) => o?.signal?.addEventListener('abort', () => rej(new Error('aborted')))) } });
  await h.s.onText(START); await until(() => h.s.stage === 'synthesizing');
  h.tick(7); h.s.watch(); assert.equal(stalls(h).length, 0, 'not yet');
  h.tick(2); h.s.watch();
  assert.equal(stalls(h).length, 1); assert.equal(stalls(h)[0].stage, 'synthesizing'); assert.ok(stalls(h)[0].s >= 8);
  h.tick(3); h.s.watch(); assert.equal(stalls(h).length, 1, 'at most once per stage per reply');
});

test('continuous noise after a turn holds the reply: stall{stage:waiting_floor}', async () => {
  let hold = false, release; const gate = new Promise(r => { release = r; });
  const h = make({ ai: { async synthesize() { if (hold) await gate; return new Uint8Array(4800).fill(1); },
    async *chatStream() { yield hold ? 'A fresh question about the rollout plan?' : 'Hello there.'; } } });
  await h.s.onText(START); await until(() => !h.s.busy());
  hold = true; // her answer to the next turn is still being synthesized while the room keeps making noise
  h.feed(frames([[0.6, .001], [1.2, .2], [1.3, .001]]));
  await until(() => h.s.stage === 'synthesizing');
  h.feed(frames([[0.3, .001], [3, .2]])); // noise that never ends
  release(); await until(() => h.s.stage === 'waiting_floor');
  h.feed(frames([[9, .2]])); h.s.watch();
  assert.ok(stalls(h).some(m => m.stage === 'waiting_floor'), JSON.stringify(stalls(h)) + h.s.stage);
});

test('the microphone watchdog ends the run with its reason and reports one summary', async () => {
  const h = make();
  await h.s.onText(START); await until(() => h.events.some(e => e.type === 'ready'));
  h.s.lastInput = h.now() - 13; h.s.watch(); await until(() => h.closed());
  assert.equal(h.runs.length, 1);
  assert.equal(h.runs[0].end_reason, 'mic_silence');
  assert.equal(h.runs[0].stop_code, 'voice-unavailable');
});

test('every metric carries sid (the affinity id) and cv, and never text', async () => {
  const h = make({ session: { configVersion: 7 } });
  await h.s.onText(START); await until(() => !h.s.busy());
  h.feed(frames([[0.6, .001], [1.2, .2], [1.3, .001]])); await until(() => h.events.some(e => e.type === 'user_text'));
  await h.s.onText(JSON.stringify({ type: 'end' })); await until(() => h.closed());
  assert.ok(h.metrics.length > 3);
  for (const m of h.metrics) { assert.equal(m.sid, h.s.affinity, m.name); assert.equal(m.cv, 7, m.name); }
  assert.ok(!JSON.stringify([h.metrics, h.runs]).includes(SECRET));
  const d = make(); await d.s.onText(START); await until(() => d.metrics.length > 0);
  assert.equal(d.metrics[0].cv, 0); assert.equal(d.s.configSource, 'default'); assert.equal(d.s.sandbox, false);
});

test('the run summary: counters, percentiles, models and config, numbers and labels only', async () => {
  const h = make({ session: { configVersion: 3, configSource: 'published', sandbox: true, configHash: 'a'.repeat(64), sttModel: 'stt-x' } });
  // ATL-68 (deliberate change): a sandbox start takes no project, so this one omits it; the run record is what the test is about.
  const { project, ...sandboxStart } = JSON.parse(START);
  await h.s.onText(JSON.stringify(sandboxStart)); await until(() => !h.s.busy());
  h.s.gapMs = []; h.s.firstAudioMs = []; // only the samples injected here
  for (const ms of [100, 200, 300, 400, 1000]) h.s.metric('reply_gap', { ms, filler: 0 });
  for (const ms of [50, 150]) h.s.metric('reply', { first_text_ms: 1, first_audio_ms: ms });
  h.s.metric('barge_in', {}); h.s.metric('barge_in', {}); h.s.metric('reply_withdrawn', {}); h.s.metric('echo_ignored', {}); h.s.metric('stt_error', {});
  h.s.metric('reply_error', {}); h.s.metric('reply_timeout', {}); h.s.metric('underrun', {}); h.s.metric('ack_timeout', {}); h.s.metric('language_switch', { language: 'fr' });
  h.tick(30);
  await h.s.onText(JSON.stringify({ type: 'end' })); await until(() => h.closed());
  const r = h.runs[0];
  assert.equal(r.end_reason, 'client_end');
  assert.equal(r.config_version, 3); assert.equal(r.config_source, 'published'); assert.equal(r.sandbox, 1); assert.equal(r.config_hash, 'a'.repeat(64));
  assert.equal(r.stt_model, 'stt-x'); assert.equal(r.tts_voice, 'asteria'); assert.equal(r.talker_model, 'test-talker');
  assert.equal(r.p50_gap_ms, 300); assert.equal(r.p95_gap_ms, 1000); assert.equal(r.p50_first_audio_ms, 50);
  assert.ok(r.duration_s >= 30);
  const c = r.counters;
  for (const [k, n] of [['barge_ins', 2], ['withdrawals', 1], ['echo_ignored', 1], ['stt_error', 1], ['reply_error', 1], ['reply_timeout', 1], ['underruns', 1], ['ack_timeout', 1], ['language_switches', 1]]) assert.equal(c[k], n, k);
  assert.equal(typeof c.turns, 'number'); assert.equal(typeof c.replies, 'number'); assert.deepEqual(c.stalls, {});
  assert.ok(!JSON.stringify(r).includes(SECRET));
});

test('a failing onRun never breaks the end', async () => {
  const h = make(); h.s.onRun = () => { throw new Error('boom'); };
  await h.s.onText(START); await until(() => h.events.some(e => e.type === 'ready'));
  await h.s.onText(JSON.stringify({ type: 'end' })); await until(() => h.closed());
  assert.equal(h.s.finished, true);
});
