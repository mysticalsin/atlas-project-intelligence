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
