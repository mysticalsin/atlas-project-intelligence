// ATL-73: the Session's optional Flux turn engine (sandbox only). Flux decides when a turn ends and supplies its transcript; the energy detector
// keeps onset, echo, barge-in and held-onset. Fakes only: a controllable openFlux, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { clearPcmCache, FLUX_EOT_TIMEOUT_MS } from '../src/session.js';
import { TALKER_ALLOWLIST, hashConfig, DEFAULT_V0 } from '../src/interaction.js';
import { to16k } from '../src/speech.js';
import { PROJECT, clone, until, harness, frames } from './interaction-harness.js';

const START_SB = (extra = {}) => JSON.stringify({ type: 'start', consent: true, csrf: 'tok', voice: 'atlas', capture: true, memory: false, ...extra });
const draftIx = async (edit, source = 'draft') => { const data = clone(DEFAULT_V0); edit?.(data); return { version: 0, hash: await hashConfig(data), data, source, draft: 'e'.repeat(32), ms: 5 }; };
const FLUX = c => { c.turnEngine = 'flux-en'; };
const settle = () => new Promise(r => setImmediate(r));

// A fake adapter.openFlux. Each open is recorded; the test drives events and drops by hand.
function fakeFlux({ fail = null, hang = false } = {}) {
  const opened = [], ref = { s: null };
  const openFlux = async opts => {
    if (hang) return new Promise(() => {});
    if (fail) throw fail;
    const f = { opts, sent: [], closed: false, handlers: {},
      send(b) { if (!f.closed) f.sent.push(b); }, close() { f.closed = true; },
      onEvent(fn) { f.handlers.event = fn; }, onClose(fn) { f.handlers.close = fn; },
      // A test event with no window of its own gets one that starts at the session's current energy onset (a turn Flux heard as the consultant's own).
      emit(e) { const o = ref.s?.fluxOnset ?? 0; f.handlers.event?.(e.event === 'EndOfTurn' && e.audio_window_start === undefined ? { audio_window_start: o, audio_window_end: o + 2, ...e } : e); }, drop(reason = 'closed') { f.handlers.close?.(reason); } };
    opened.push(f); return f;
  };
  return { openFlux, opened, ref };
}
async function make({ edit = FLUX, sandbox = true, flux = fakeFlux(), noAdapter = false, source = 'draft', session = {}, opts = {} } = {}) {
  clearPcmCache(); // a second session in one test must synthesise its own greeting
  const ix = await draftIx(edit, source);
  const h = harness({ ...opts, session: { interaction: ix, sandbox, admin: false, ...session } }, noAdapter ? {} : { openFlux: flux.openFlux });
  if (flux.ref) flux.ref.s = h.s;
  return { ...h, flux };
}
const named = (h, n) => h.metrics.filter(m => m.name === n);
const begin = async (h, extra) => { await h.s.onText(START_SB(extra)); await until(() => h.calls.tts.length >= 1); };

test('engine selection: sandbox + flux-en + English + an adapter opens one Flux socket', async () => {
  const h = await make(); await begin(h);
  assert.equal(h.flux.opened.length, 1);
  assert.equal(h.flux.opened[0].opts.eotTimeoutMs, 5000);
  assert.deepEqual(named(h, 'turn_engine').map(m => m.engine), ['flux-en']);
  assert.equal(named(h, 'turn_engine_switch').length, 0);
});

test('a classic config never opens Flux', async () => {
  const h = await make({ edit: null }); await begin(h);
  assert.equal(h.flux.opened.length, 0);
  assert.deepEqual(named(h, 'turn_engine').map(m => m.engine), ['classic']);
});

test('outside the sandbox flux-en is refused with the config and never runs: v0, classic, no socket', async () => {
  const h = await make({ sandbox: false }); await begin(h, { project: PROJECT });
  assert.equal(h.flux.opened.length, 0);
  assert.equal(h.s.configSource, 'v0');
  assert.equal(named(h, 'turn_engine').length, 0, 'a consultant session logs nothing new');
});

test('a non-English session stays on classic with one switch metric (language)', async () => {
  const h = await make(); await begin(h, { language: 'es' });
  assert.equal(h.flux.opened.length, 0);
  assert.deepEqual(named(h, 'turn_engine_switch').map(m => [m.from, m.to, m.reason]), [['flux-en', 'classic', 'language']]);
});

test('an adapter without openFlux stays on classic with one switch metric (unavailable)', async () => {
  const h = await make({ noAdapter: true }); await begin(h);
  assert.deepEqual(named(h, 'turn_engine_switch').map(m => m.reason), ['unavailable']);
});

// Golden: with Flux not selected, the audio bytes and events equal a run with no Flux adapter at all.
const noTime = e => Object.fromEntries(Object.entries(e).filter(([k]) => !/^(t|ts|at|time|timestamp)$|_ms$/.test(k)));
async function scripted({ adapter, edit = null, sandbox = true, source = 'draft', start = START_SB() }) {
  clearPcmCache();
  const bytes = [], events = [], flux = fakeFlux();
  const h = await make({ edit, sandbox, source, flux, noAdapter: !adapter, session: { io: { send: e => events.push(e), sendBytes: b => bytes.push(Buffer.from(b).toString('hex')), close: () => {} } } });
  await h.s.onText(start); await until(() => h.calls.tts.length >= 1 && !h.s.busy());
  await h.speak(); await until(() => h.calls.talker.length >= 2 && !h.s.busy());
  return { bytes, events: events.map(noTime), opened: flux.opened.length };
}
test('golden: classic config, with or without a Flux adapter, and flux-en outside the sandbox: same bytes and events as no adapter', async () => {
  const golden = await scripted({ adapter: false });
  assert.ok(golden.bytes.length >= 3 && golden.events.some(e => e.type === 'agent_text') && golden.events.some(e => e.type === 'user_text'), 'the golden is a real run');
  const withAdapter = await scripted({ adapter: true });
  assert.equal(withAdapter.opened, 0);
  assert.deepEqual(withAdapter.bytes, golden.bytes); assert.deepEqual(withAdapter.events, golden.events);
  // a consultant session with a draft config: refused, v0 runs, Flux never opens; its events equal a v0 run without the adapter
  const refused = await scripted({ adapter: true, edit: FLUX, sandbox: false, start: JSON.stringify({ type: 'start', consent: true, csrf: 'tok', project: PROJECT, voice: 'atlas', capture: true, memory: false }) });
  const refusedNo = await scripted({ adapter: false, edit: FLUX, sandbox: false, start: JSON.stringify({ type: 'start', consent: true, csrf: 'tok', project: PROJECT, voice: 'atlas', capture: true, memory: false }) });
  assert.equal(refused.opened, 0);
  assert.deepEqual(refused.bytes, refusedNo.bytes); assert.deepEqual(refused.events, refusedNo.events);
});

// ---- step 4: frames out, EndOfTurn in ---------------------------------------------------------------------------------------------
const READY = async h => { await begin(h); await until(() => !h.s.busy()); };
const EOT = (transcript, extra = {}) => ({ event: 'EndOfTurn', turn_index: 0, transcript, end_of_turn_confidence: 0.9, words: [], ...extra });
const userTexts = h => h.events.filter(e => e.type === 'user_text').map(e => e.text);
const feed = (h, segs) => { for (const f of frames(segs)) { h.tick(); h.s.onBinary(f); } };

test('every accepted frame goes to Flux resampled to 16 kHz (about 2/3 the bytes), the agent speaking or not', async () => {
  const h = await make(); await begin(h);
  const f = h.flux.opened[0], total = () => f.sent.reduce((n, b) => n + b.length, 0);
  feed(h, [[0.2, 0.001]]); // 10 frames of 960 bytes at 24 kHz = 9600 bytes
  assert.ok(f.sent.every(b => b instanceof Uint8Array && b.length % 2 === 0));
  assert.ok(total() <= 6400 && total() >= 6400 - 100, 'about 2/3 of 9600, less the filter lead: ' + total());
  feed(h, [[0.6, 0.2]]);
  assert.ok(total() <= 25600 && total() >= 25600 - 100, 'and on through speech: ' + total());
});

test('review 3: the resampled stream is continuous across frames (one downsampler per socket): equal to resampling the whole microphone stream at once', async () => {
  const h = await make(); await begin(h);
  const f = h.flux.opened[0], input = frames([[0.5, 0.3]]); // one continuous 180 Hz sine, cut into 20 ms frames
  for (const fr of input) { h.tick(); h.s.onBinary(fr); }
  const whole = new Uint8Array(input.length * 960); input.forEach((fr, i) => whole.set(fr, i * 960));
  const sent = new Uint8Array(f.sent.reduce((n, b) => n + b.length, 0)); let at = 0; for (const b of f.sent) { sent.set(b, at); at += b.length; }
  assert.deepEqual([...sent], [...to16k(whole).subarray(0, sent.length)], 'no click at a 20 ms join');
});

test('EndOfTurn ends an open turn: its transcript is the turn (no nova-3 call) and the reply follows', async () => {
  const h = await make(); await READY(h);
  const stt0 = h.calls.stt, talker0 = h.calls.talker.length;
  feed(h, [[0.6, 0.001], [1.2, 0.2], [2.0, 0.001]]);
  await settle(); await settle();
  assert.equal(h.calls.talker.length, talker0, 'the silence timers do not end a turn in Flux mode');
  assert.deepEqual(userTexts(h), []);
  h.flux.opened[0].emit(EOT('We cut triage time by about 40% after the rollout.', { end_of_turn_confidence: 0.93, words: [{}, {}, {}] }));
  await until(() => h.calls.talker.length === talker0 + 1);
  assert.deepEqual(userTexts(h), ['We cut triage time by about 40% after the rollout.']);
  assert.equal(h.calls.stt, stt0, 'nova-3 was never called');
  const m = named(h, 'flux_turn');
  assert.equal(m.length, 1); assert.equal(m[0].eot_conf, 0.93); assert.equal(m[0].words, 10);
  assert.ok(m[0].ms_since_quiet >= 1900 && m[0].ms_since_quiet <= 2100, 'quiet since the last sound: ' + m[0].ms_since_quiet);
});

test('EndOfTurn with no open turn, or an empty transcript, is ignored with a flux_ignored metric; the open turn waits for a real one', async () => {
  const h = await make(); await READY(h);
  const f = h.flux.opened[0], talker0 = h.calls.talker.length;
  f.emit(EOT('Hello there from nowhere.')); // nobody is speaking
  await settle();
  assert.deepEqual(named(h, 'flux_ignored').map(m => m.reason), ['no_turn']);
  feed(h, [[0.6, 0.001], [1.2, 0.2], [0.5, 0.001]]);
  f.emit(EOT('   ')); await settle();
  assert.deepEqual(named(h, 'flux_ignored').map(m => m.reason), ['no_turn', 'empty']);
  assert.equal(h.calls.talker.length, talker0);
  assert.equal(h.s.turnDetector.active, false, 'review 5: an empty end of turn closes the turn as a blip');
  feed(h, [[1.0, 0.001], [0.6, 0.001], [1.2, 0.2], [0.5, 0.001]]); // the next turn
  f.emit(EOT('The baseline was forty minutes per ticket.'));
  await until(() => h.calls.talker.length === talker0 + 1);
  assert.deepEqual(userTexts(h), ['The baseline was forty minutes per ticket.']);
  for (const ev of ['Update', 'StartOfTurn', 'EagerEndOfTurn', 'TurnResumed']) f.emit({ event: ev, transcript: 'x y z' }); // not used in v1
  await settle(); assert.equal(userTexts(h).length, 1);
});

test('the shared echo check still applies: a turn whose onset may be her echo and whose words are hers is dropped', async () => {
  const h = await make(); await READY(h);
  const f = h.flux.opened[0], greeting = h.calls.tts[0], talker0 = h.calls.talker.length;
  feed(h, [[0.6, 0.001], [1.2, 0.2], [0.5, 0.001]]);
  h.s.echoable = true; // set at onset by the energy path when the sound began over her audio
  h.s.live = { item: 'agent-x', text: 'Thanks. What was the baseline for the ticket triage time before the change?' };
  f.emit(EOT('what was the baseline for the ticket triage time before the change'));
  await until(() => named(h, 'echo_ignored').length === 1);
  assert.deepEqual(userTexts(h), []); assert.equal(h.calls.talker.length, talker0);
  assert.ok(greeting);
});

test('barge-in stays on the energy path: sustained speech over her audible reply cuts it, with no Flux event at all', async () => {
  const h = await make(); await READY(h);
  h.s.playedMs[h.s.protectedItem] = 1e9; // the greeting has played
  h.s.queue.push({ gen: h.s.gen, item: 'agent-1', bytes: new Uint8Array(960) }); // her reply is audible
  feed(h, [[0.1, 0.001], [0.6, 0.5]]);
  assert.equal(named(h, 'barge_in').length, 1);
  assert.ok(h.events.some(e => e.type === 'clear_audio'));
  assert.equal(named(h, 'flux_turn').length + named(h, 'flux_ignored').length, 0, 'Flux was not involved');
});

// ---- step 5: fallbacks ------------------------------------------------------------------------------------------------------------
const switches = h => named(h, 'turn_engine_switch').map(m => m.reason);

test('stall: a turn quiet for eot_timeout_ms + 1.5 s with no EndOfTurn is transcribed by nova-3 and counted; the engine stays Flux after one', async () => {
  const h = await make({ opts: { said: ['Our baseline was forty minutes per ticket, measured over March.'] } }); await READY(h);
  const f = h.flux.opened[0], talker0 = h.calls.talker.length;
  feed(h, [[0.6, 0.001], [1.2, 0.2], [FLUX_EOT_TIMEOUT_MS / 1000 + 1.0, 0.001]]);
  await settle(); assert.equal(h.calls.stt, 0, 'not yet: inside the margin');
  feed(h, [[0.7, 0.001]]);
  await until(() => h.calls.talker.length === talker0 + 1);
  assert.equal(h.calls.stt, 1, 'the buffered audio went to the classic transcriber');
  assert.deepEqual(userTexts(h), ['Our baseline was forty minutes per ticket, measured over March.']);
  assert.equal(named(h, 'flux_stall').length, 1);
  assert.deepEqual(switches(h), []); assert.equal(f.closed, false); assert.equal(h.s.engine, 'flux-en');
});

test('two stalls in a session switch the whole session to classic: one switch metric, the socket closed, silence timers back', async () => {
  const h = await make({ opts: { said: ['First answer about the rollout plan.', 'Second answer about the baseline measure.', 'Third answer, now on the silence rule.'] } }); await READY(h);
  const f = h.flux.opened[0];
  for (let i = 0; i < 2; i++) { feed(h, [[0.6, 0.001], [1.2, 0.2], [FLUX_EOT_TIMEOUT_MS / 1000 + 1.7, 0.001]]); await until(() => h.calls.stt === i + 1); await until(() => !h.s.busy() && userTexts(h).length === i + 1); }
  assert.equal(named(h, 'flux_stall').length, 2);
  assert.deepEqual(switches(h), ['stalls']); assert.equal(f.closed, true); assert.equal(h.s.engine, 'flux-en>classic');
  const sent = f.sent.length;
  feed(h, [[0.6, 0.001], [1.2, 0.2], [1.6, 0.001]]); // classic: the silence rule ends this turn
  await until(() => userTexts(h).length === 3);
  assert.equal(f.sent.length, sent, 'nothing more is sent to a closed socket');
  assert.deepEqual(switches(h), ['stalls'], 'still one');
});

test('a socket error mid-session: classic for the rest, one switch metric; the turn in flight finishes through the classic rules', async () => {
  const h = await make({ opts: { said: ['We rolled it out to three regional teams.'] } }); await READY(h);
  const f = h.flux.opened[0];
  feed(h, [[0.6, 0.001], [1.2, 0.2]]); // a turn is open
  f.drop('error');
  assert.deepEqual(switches(h), ['socket_error']); assert.equal(f.closed, true);
  feed(h, [[1.6, 0.001]]);
  await until(() => userTexts(h).length === 1);
  assert.equal(h.calls.stt, 1, 'the in-flight turn was transcribed by nova-3');
  f.drop('closed'); f.emit(EOT('ignored late words here')); await settle();
  assert.deepEqual(switches(h), ['socket_error']); assert.equal(userTexts(h).length, 1);
});

test('a socket that closes by itself is socket_closed, once', async () => {
  const h = await make(); await READY(h);
  h.flux.opened[0].drop('closed'); h.flux.opened[0].drop('error');
  assert.deepEqual(switches(h), ['socket_closed']);
});

test('opening fails: classic from the start, one switch metric open_failed, the interview goes on', async () => {
  const h = await make({ flux: fakeFlux({ fail: new Error('no flux today') }) }); await begin(h);
  assert.deepEqual(switches(h), ['open_failed']);
  assert.deepEqual(named(h, 'turn_engine').map(m => m.engine), ['classic']);
  assert.equal(h.s.engine, 'flux-en>classic');
  feed(h, [[0.6, 0.001], [1.2, 0.2], [1.6, 0.001]]);
  await until(() => userTexts(h).length === 1); // classic works
});

test('opening hangs: open_timeout after fluxTimeout; a socket that opens late is closed', async () => {
  let late; const flux = { opened: [], openFlux: () => new Promise(r => { late = r; }) };
  const h = await make({ flux, session: { fluxTimeout: 20 } }); await begin(h);
  assert.deepEqual(switches(h), ['open_timeout']);
  const f = { closed: false, send() {}, close() { f.closed = true; }, onEvent() {}, onClose() {} };
  late(f); await settle(); await settle();
  assert.equal(f.closed, true);
});

test('the session end closes the Flux socket', async () => {
  const h = await make(); await READY(h);
  await h.s.end(false);
  assert.equal(h.flux.opened[0].closed, true);
  assert.deepEqual(switches(h), []);
});

// ---- step 6: the run summary -------------------------------------------------------------------------------------------------------
test('run summary: turn_engine and counters.flux_turns for a Flux run, a Flux run that fell back, and a classic run', async () => {
  const on = await make(); await READY(on);
  feed(on, [[0.6, 0.001], [1.2, 0.2], [0.4, 0.001]]); on.flux.opened[0].emit(EOT('We cut triage time by about 40% after the rollout.'));
  await until(() => userTexts(on).length === 1);
  await on.s.end(true, 'client_end');
  assert.equal(on.runs[0].turn_engine, 'flux-en'); assert.equal(on.runs[0].counters.flux_turns, 1);

  const fell = await make(); await READY(fell);
  fell.flux.opened[0].drop('error'); await fell.s.end(false, 'client_end');
  assert.equal(fell.runs[0].turn_engine, 'flux-en>classic'); assert.equal(fell.runs[0].counters.flux_turns, 0);

  const classic = await make({ edit: null }); await READY(classic); await classic.s.end(false, 'client_end');
  assert.equal(classic.runs[0].turn_engine, 'classic'); assert.equal(classic.runs[0].counters.flux_turns, 0);

  // Flux requested but never ran (open failed, not English, no adapter): the summary says so, the switch metric keeps the reason
  const failed = await make({ flux: fakeFlux({ fail: new Error('x') }) }); await begin(failed); await failed.s.end(false, 'client_end');
  assert.equal(failed.runs[0].turn_engine, 'flux-en>classic');
  const es = await make(); await begin(es, { language: 'es' }); await es.s.end(false, 'client_end');
  assert.equal(es.runs[0].turn_engine, 'flux-en>classic'); assert.deepEqual(switches(es), ['language']);
});

test('run summary: flux_turns is the session\'s own count, not a tally a metric name could bump', async () => {
  const h = await make({ edit: null }); await READY(h);
  h.s.tallies.flux_turns = 99; await h.s.end(false, 'client_end');
  assert.equal(h.runs[0].counters.flux_turns, 0);
});

// ---- review fix 1 and 2: Flux's audio clock ------------------------------------------------------------------------------------------
const W = (word, start) => ({ word, start, end: start + 0.2 });
const clock = h => h.s.fluxBytes / 48000; // seconds of microphone audio sent to Flux

test('review 1: words Flux timed before the energy onset (her echo tail) are cut from the turn; the consultant\'s words stay', async () => {
  const h = await make(); await READY(h);
  const f = h.flux.opened[0], talker0 = h.calls.talker.length;
  feed(h, [[0.6, 0.001], [1.2, 0.2], [0.5, 0.001]]);
  const on = h.s.fluxOnset;
  assert.ok(on > 0 && on < clock(h), 'the onset is on the Flux audio clock: ' + on);
  const echo = ['What', 'was', 'the', 'baseline', 'then'].map((w, i) => W(w, on - 1.5 + i * 0.2)), mine = ['We', 'cut', 'triage', 'time'].map((w, i) => W(w, on + 0.1 + i * 0.2));
  f.emit(EOT('What was the baseline then? We cut triage time.', { audio_window_start: on - 1.5, audio_window_end: on + 1.2, words: [...echo, ...mine] }));
  await until(() => h.calls.talker.length === talker0 + 1);
  assert.deepEqual(userTexts(h), ['We cut triage time']);
  assert.equal(named(h, 'flux_turn')[0].trimmed, 5);
});

test('review 1: with no word times, a turn whose window began before the onset is dropped to the stall net (nova-3), not accepted unchecked', async () => {
  const h = await make({ opts: { said: ['We cut triage time by forty percent.'] } }); await READY(h);
  const f = h.flux.opened[0], talker0 = h.calls.talker.length;
  feed(h, [[0.6, 0.001], [1.2, 0.2], [0.5, 0.001]]);
  f.emit(EOT('What was the baseline then? We cut triage time.', { audio_window_start: h.s.fluxOnset - 1.5, audio_window_end: h.s.fluxOnset + 1.2 }));
  await settle();
  assert.deepEqual(named(h, 'flux_ignored').map(m => m.reason), ['unaligned']); assert.deepEqual(userTexts(h), []);
  feed(h, [[FLUX_EOT_TIMEOUT_MS / 1000 + 1.7, 0.001]]);
  await until(() => h.calls.talker.length === talker0 + 1);
  assert.equal(h.calls.stt, 1); assert.deepEqual(userTexts(h), ['We cut triage time by forty percent.']);
  // no window and no word times at all: also unaligned
  const g = await make(); await READY(g); feed(g, [[0.6, 0.001], [1.2, 0.2], [0.5, 0.001]]);
  g.flux.opened[0].emit(EOT('Some words here now.', { audio_window_start: null, audio_window_end: null })); await settle();
  assert.deepEqual(named(g, 'flux_ignored').map(m => m.reason), ['unaligned']);
});
test('review 2: an EndOfTurn for an earlier sound (its window ended before this onset) is stale: ignored, and it does not end the turn in progress', async () => {
  const h = await make(); await READY(h);
  const f = h.flux.opened[0], talker0 = h.calls.talker.length;
  feed(h, [[0.6, 0.001], [1.2, 0.2], [0.5, 0.001]]);
  const on = h.s.fluxOnset;
  f.emit(EOT('Yes.', { audio_window_start: on - 6, audio_window_end: on - 4 })); await settle();
  assert.deepEqual(named(h, 'flux_ignored').map(m => m.reason), ['stale']);
  assert.equal(h.calls.talker.length, talker0); assert.deepEqual(userTexts(h), []);
  f.emit(EOT('The real answer about the baseline.', { audio_window_start: on, audio_window_end: on + 1.5 }));
  await until(() => h.calls.talker.length === talker0 + 1);
  assert.deepEqual(userTexts(h), ['The real answer about the baseline.']);
});

test('review 2: a late EndOfTurn for a blip that went to nova-3 does not end the next turn early or duplicate its words', async () => {
  const h = await make({ opts: { said: ['No.'] } }); await READY(h);
  const f = h.flux.opened[0], talker0 = h.calls.talker.length;
  feed(h, [[0.6, 0.001], [0.1, 0.2], [1.0, 0.001]]); // a short sound: closed as a blip, later transcribed by nova-3
  const blipAt = h.s.fluxOnset;
  feed(h, [[2.0, 0.001], [0.6, 0.001], [1.2, 0.2], [0.4, 0.001]]); // the next turn begins
  assert.ok(h.s.fluxOnset > blipAt + 1);
  f.emit(EOT('No.', { audio_window_start: blipAt, audio_window_end: blipAt + 0.8 })); // Flux's late answer for the blip
  await settle();
  assert.deepEqual(named(h, 'flux_ignored').map(m => m.reason), ['stale']);
  assert.equal(h.s.turnDetector.active, true, 'the turn in progress is still open');
});

test('review 4: an active stored version with turnEngine flux-en runs classic for a consultant with the config\'s other settings applied (not v0)', async () => {
  const flux = fakeFlux();
  const ix = await draftIx(c => { c.turnEngine = 'flux-en'; c.persona.challenge = 'Push gently, once, on the baseline.'; }, 'published'); ix.version = 3; delete ix.draft;
  const h = harness({ session: { interaction: ix, sandbox: false, admin: false } }, { openFlux: flux.openFlux });
  assert.equal(h.s.configSource, 'published'); assert.equal(h.s.configVersion, 3);
  assert.equal(named(h, 'interaction_rejected').length, 0);
  await h.s.onText(JSON.stringify({ type: 'start', consent: true, csrf: 'tok', project: PROJECT, voice: 'atlas', capture: true, memory: false }));
  await until(() => h.calls.talker.length >= 1);
  assert.ok(h.calls.talker[0][0].content.includes('Push gently, once, on the baseline.'), 'the stored version\'s other settings apply');
  assert.equal(flux.opened.length, 0); assert.equal(h.s.engine, 'classic'); assert.equal(named(h, 'turn_engine').length, 0);
});

test('review 5: an empty EndOfTurn closes the open turn as a blip: no transcription, no stall count, the session carries on', async () => {
  const h = await make({ opts: { said: ['should never be used'] } }); await READY(h);
  const f = h.flux.opened[0], talker0 = h.calls.talker.length;
  feed(h, [[0.6, 0.001], [1.2, 0.2], [0.5, 0.001]]);
  f.emit(EOT('')); await settle();
  assert.equal(h.s.turnDetector.active, false);
  feed(h, [[FLUX_EOT_TIMEOUT_MS / 1000 + 2.0, 0.001]]); await settle(); await settle();
  assert.equal(named(h, 'flux_stall').length, 0, 'no stall');
  assert.equal(h.calls.stt, 0, 'nova-3 was not called'); assert.equal(h.calls.talker.length, talker0);
  assert.equal(h.s.fluxStalls, 0); assert.ok(named(h, 'blip').length >= 1);
  // a stale empty event must not close the turn in progress
  feed(h, [[0.6, 0.001], [1.2, 0.2], [0.4, 0.001]]);
  f.emit(EOT('', { audio_window_start: h.s.fluxOnset - 8, audio_window_end: h.s.fluxOnset - 6 })); await settle();
  assert.equal(h.s.turnDetector.active, true);
  assert.equal(named(h, 'flux_ignored').at(-1).reason, 'stale');
});
