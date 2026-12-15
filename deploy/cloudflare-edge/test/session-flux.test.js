// ATL-73: the Session's optional Flux turn engine (sandbox only). Flux decides when a turn ends and supplies its transcript; the energy detector
// keeps onset, echo, barge-in and held-onset. Fakes only: a controllable openFlux, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { clearPcmCache } from '../src/session.js';
import { TALKER_ALLOWLIST, hashConfig, DEFAULT_V0 } from '../src/interaction.js';
import { PROJECT, clone, until, harness, frames } from './interaction-harness.js';

const START_SB = (extra = {}) => JSON.stringify({ type: 'start', consent: true, csrf: 'tok', voice: 'atlas', capture: true, memory: false, ...extra });
const draftIx = async (edit, source = 'draft') => { const data = clone(DEFAULT_V0); edit?.(data); return { version: 0, hash: await hashConfig(data), data, source, draft: 'e'.repeat(32), ms: 5 }; };
const FLUX = c => { c.turnEngine = 'flux-en'; };
const settle = () => new Promise(r => setImmediate(r));

// A fake adapter.openFlux. Each open is recorded; the test drives events and drops by hand.
function fakeFlux({ fail = null, hang = false } = {}) {
  const opened = [];
  const openFlux = async opts => {
    if (hang) return new Promise(() => {});
    if (fail) throw fail;
    const f = { opts, sent: [], closed: false, handlers: {},
      send(b) { if (!f.closed) f.sent.push(b); }, close() { f.closed = true; },
      onEvent(fn) { f.handlers.event = fn; }, onClose(fn) { f.handlers.close = fn; },
      emit(e) { f.handlers.event?.(e); }, drop(reason = 'closed') { f.handlers.close?.(reason); } };
    opened.push(f); return f;
  };
  return { openFlux, opened };
}
async function make({ edit = FLUX, sandbox = true, flux = fakeFlux(), noAdapter = false, source = 'draft', session = {}, opts = {} } = {}) {
  const ix = await draftIx(edit, source);
  const h = harness({ ...opts, session: { interaction: ix, sandbox, admin: false, ...session } }, noAdapter ? {} : { openFlux: flux.openFlux });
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

test('every accepted frame goes to Flux resampled to 16 kHz (2/3 the bytes), the agent speaking or not', async () => {
  const h = await make(); await begin(h);
  const f = h.flux.opened[0];
  feed(h, [[0.2, 0.001]]); // frames of 960 bytes at 24 kHz
  assert.equal(f.sent.length, 10);
  assert.ok(f.sent.every(b => b instanceof Uint8Array && b.length === 640), '16 kHz: 640 bytes per 960');
  feed(h, [[0.6, 0.2]]); // speech while the greeting may still be playing
  assert.equal(f.sent.length, 40);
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
