// ATL-66 (record and pin) and ATL-64 (consume): how a Session uses the interaction config it was handed. The config is resolved once, by
// the Interview Durable Object (interaction-runtime.js), and pinned: the Session never asks again.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Session, clearPcmCache } from '../src/session.js';
import { SAMPLE_RATE } from '../src/speech.js';
import { DEFAULT_V0, hashConfig } from '../src/interaction.js';
import { resolveInteraction } from '../src/interaction-runtime.js';

export const clone = x => JSON.parse(JSON.stringify(x));
export const PROJECT = { title: 'Project Falcon (synthetic)', role: 'Designer', sector: 'Insurance', stage: 'Pilot', answers: [] };
export const START = (extra = {}) => JSON.stringify({ type: 'start', consent: true, csrf: 'tok', project: PROJECT, voice: 'atlas', capture: true, memory: false, ...extra });
export function frames(segments) {
  const out = [];
  for (const [sec, amp] of segments) {
    const n = Math.floor(SAMPLE_RATE * sec), pcm = new Uint8Array(n * 2), dv = new DataView(pcm.buffer);
    for (let i = 0; i < n; i++) dv.setInt16(i * 2, Math.trunc(amp * 32767 * Math.sin(2 * Math.PI * 180 * i / SAMPLE_RATE)), true);
    for (let i = 0; i < pcm.length; i += 960) out.push(pcm.slice(i, i + 960));
  }
  return out;
}
export async function interaction(edit, { version = 1, source = 'published', ms = 7 } = {}) {
  const data = clone(DEFAULT_V0); edit?.(data);
  return { version, hash: await hashConfig(data), data, source, ms };
}
const open = new Set();
test.afterEach(async () => { for (const s of open) if (!s.finished) await s.end(false); open.clear(); clearPcmCache(); });
export const until = async (cond, n = 3000) => { for (let i = 0; i < n && !cond(); i++) await new Promise(r => setImmediate(r)); assert.ok(cond(), 'condition not reached'); };
export function harness(opts = {}, aiExtra = {}) {
  const events = [], metrics = [], runs = [], calls = { talker: [], tts: [], stt: 0, talkerOpts: [], synthArgs: [] }; let t = 1000;
  const said = opts.said || ['We cut triage time by about 40% after the rollout across all three regional support teams.'];
  const ai = {
    async transcribe() { calls.stt += 1; return { text: said[calls.stt - 1] || '', language: opts.heard || null }; },
    async synthesize(text, speaker, lang) { calls.tts.push(text); calls.synthArgs.push([speaker, lang]); return new Uint8Array(4800).fill(1); },
    async *chatStream(messages, o) { calls.talker.push(messages); calls.talkerOpts.push(o?.talker ?? null); for (const d of ['Thanks. ', 'What was ', 'the baseline?']) yield d; },
    async analyst(messages) {
      const seg = JSON.parse(messages[1].content.split('\n').slice(1).join('\n')).new_segment;
      return [{ id: 'c-' + seg.item_id, name: 'record_details', arguments: JSON.stringify({ details: [{ field: 'outcome', item_id: seg.item_id, quote: 'We cut triage time by about 40%' }] }) }];
    },
    ...aiExtra,
  };
  const s = new Session({ io: { send: e => events.push(e), sendBytes: () => {}, close: () => {} }, ai, csrf: 'tok', voice: 'atlas', model: 'env-talker', now: () => t,
    sleep: () => new Promise(r => setImmediate(r)), metric: (name, v) => metrics.push({ name, ...v }), onRun: x => runs.push(x), ...opts.session });
  open.add(s);
  const tick = () => { t += 0.02; };
  const speak = async (n = 1) => { for (const f of frames([[0.6, .001], [1.2, .2], [Math.max(1.4, n), .001]])) { tick(); s.onBinary(f); } };
  return { s, events, metrics, runs, calls, tick, speak };
}

test('ATL-66: the interaction metric is emitted once with version, hash8, source and ms, and every metric carries the version', async () => {
  const ix = await interaction(c => { c.persona.challenge = 'Push gently.'; });
  const h = harness({ session: { interaction: ix } });
  const m = h.metrics.filter(x => x.name === 'interaction');
  assert.equal(m.length, 1);
  assert.deepEqual([m[0].version, m[0].hash8, m[0].source, m[0].ms], [1, ix.hash.slice(0, 8), 'published', 7]);
  assert.deepEqual(Object.keys(m[0]).sort(), ['cv', 'hash8', 'ms', 'name', 'sid', 'source', 'version']);
  assert.equal(m[0].cv, 1);
  assert.ok(!JSON.stringify(m[0]).includes('tenant'));
  await h.s.onText(START());
  await until(() => h.calls.talker.length >= 1);
  assert.ok(h.metrics.filter(x => x.name !== 'interaction').every(x => x.cv === 1));
});

test('ATL-66: no config handed in keeps the pre-Studio recording: version 0, source default, no interaction metric', async () => {
  const h = harness();
  assert.equal(h.metrics.filter(x => x.name === 'interaction').length, 0);
  assert.deepEqual([h.s.configVersion, h.s.configSource, h.s.configHash], [0, 'default', '']);
});

test('ATL-66: the notes event and the run summary record config {version, hash}', async () => {
  const ix = await interaction(c => { c.persona.challenge = 'Push gently.'; });
  const h = harness({ session: { interaction: ix } });
  await h.s.onText(START());
  await until(() => h.calls.talker.length >= 1);
  await h.s.end(true, 'client_end');
  const notes = h.events.find(e => e.type === 'notes');
  assert.deepEqual(notes.config, { version: 1, hash: ix.hash });
  assert.equal(h.runs.length, 1);
  assert.deepEqual([h.runs[0].config_version, h.runs[0].config_source, h.runs[0].config_hash], [1, 'published', ix.hash]);
});

test('ATL-66: the notes event records the config when capture is off too', async () => {
  const ix = await interaction(null, { version: 2, source: 'last-known-good' });
  const h = harness({ session: { interaction: ix } });
  await h.s.onText(START({ capture: false }));
  await h.s.end(true, 'client_end');
  assert.deepEqual(h.events.find(e => e.type === 'notes').config, { version: 2, hash: ix.hash });
});

test('ATL-66: pinned for the whole session; a publish mid-session reaches the next interview only', async () => {
  const lib = { data: clone(DEFAULT_V0), version: 1 };
  lib.data.persona.challenge = 'First version challenge.';
  const serve = async () => new Response(JSON.stringify({ version: lib.version, hash: await hashConfig(lib.data), data: lib.data }));
  const env = { LIBRARY: { idFromName: n => n, get: () => ({ fetch: serve }) } };
  const resolveNow = () => resolveInteraction({ env, identity: { user: 'u', tenant: '' }, storage: null });
  const first = await resolveNow();
  const h = harness({ session: { interaction: first } });
  await h.s.onText(START());
  await until(() => h.calls.talker.length >= 1);
  lib.version = 2; lib.data = clone(DEFAULT_V0); lib.data.persona.challenge = 'Second version challenge.'; // published while the interview runs
  await until(() => !h.s.busy());
  await h.speak();
  await until(() => h.calls.talker.length >= 2);
  await h.s.end(true, 'client_end');
  assert.deepEqual([h.runs[0].config_version, h.runs[0].config_hash], [1, first.hash]);
  assert.deepEqual(h.events.find(e => e.type === 'notes').config, { version: 1, hash: first.hash });
  const next = await resolveNow();
  assert.deepEqual([next.version, next.data.persona.challenge], [2, 'Second version challenge.']);
});

test('ATL-66: the Interview Durable Object resolves before the socket is accepted and hands the Session the pinned result (source check; workerd is not available in the unit tests)', () => {
  const src = fs.readFileSync(new URL('../src/worker.js', import.meta.url), 'utf8');
  const at = (re) => src.search(re);
  assert.ok(at(/resolveInteraction\(/) > 0, 'worker.js calls resolveInteraction');
  assert.ok(at(/resolveInteraction\(/) < at(/new WebSocketPair\(\)/), 'resolution happens before the socket is accepted, so no client message can arrive before the listener exists');
  assert.match(src, /interaction,\s*\n?/);
  assert.match(src, /this\.ctx\.storage/);
});
