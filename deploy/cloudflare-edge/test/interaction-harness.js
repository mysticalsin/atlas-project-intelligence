// Shared by the ATL-64 and ATL-66 Session tests: a Session over fakes (no network, a controllable clock) and a config builder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Session, clearPcmCache } from '../src/session.js';
import { SAMPLE_RATE } from '../src/speech.js';
import { DEFAULT_V0, hashConfig } from '../src/interaction.js';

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
// At least n event-loop turns AND at least 2 s of real time: work that waits on the thread pool (WebCrypto) or a short real timer can
// take longer than n turns on a loaded CI runner (ATL-71: a 26 ms failure on GitHub that never reproduces locally).
export const until = async (cond, n = 3000, ms = 2000) => { const end = Date.now() + ms; for (let i = 0; !cond() && (i < n || Date.now() < end); i++) await new Promise(r => setImmediate(r)); assert.ok(cond(), 'condition not reached'); };
export function harness(opts = {}, aiExtra = {}) {
  const events = [], metrics = [], runs = [], calls = { talker: [], tts: [], stt: 0, talkerOpts: [], synthArgs: [] }, clock = { t: 1000 };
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
  const s = new Session({ io: { send: e => events.push(e), sendBytes: () => {}, close: () => {} }, ai, csrf: 'tok', voice: 'atlas', model: 'env-talker', now: () => clock.t,
    sleep: () => new Promise(r => setImmediate(r)), metric: (name, v) => metrics.push({ name, ...v }), onRun: x => runs.push(x), ...opts.session });
  open.add(s);
  const tick = () => { clock.t += 0.02; };
  const speak = async (silence = 1.4) => { for (const f of frames([[0.6, .001], [1.2, .2], [silence, .001]])) { tick(); s.onBinary(f); } };
  return { s, events, metrics, runs, calls, tick, speak, clock };
}
