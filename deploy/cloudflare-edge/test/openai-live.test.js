// ATL-130: the GPT-Live (gpt-live-1.1) engine behind the createEngine interface, admin sandbox only. A fake socket stands in for the
// WebSocket; nothing here opens a connection or uses a real key. Wire names follow the OpenAI pages read on 2026-12-10; the voice list
// and the delegation backend names are UNVERIFIED (see handoff/decisions/ATL-74-openai-google-voices.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngine, ENGINES, OPENAI_LIVE, CUSTOM_MODEL } from '../src/s2s-engines.js';
import { NotConfigured, ProviderError, b64encode } from '../src/voice-providers.js';

const KEY = 'sk-test-LIVE-SECRET-0123456789';
const POLICY = 'You are ATLAS.\n\nORDER OF THE INTERVIEW\n- one question per turn\n';
const pcmOf = n => { const b = new Uint8Array(n * 2), v = new DataView(b.buffer); for (let i = 0; i < n; i++) v.setInt16(i * 2, (i % 100) * 50 - 2500, true); return b; };
const tick = () => new Promise(r => setImmediate(r));

function fakeSocket() {
  const L = {}, s = { sent: [], closes: [] };
  s.send = d => s.sent.push(JSON.parse(d));
  s.addEventListener = (t, fn) => { (L[t] ||= []).push(fn); };
  s.emit = (t, e = {}) => (L[t] || []).forEach(fn => fn(e));
  s.msg = obj => s.emit('message', { data: JSON.stringify(obj) });
  s.close = (code, reason) => { s.closes.push([code, reason]); s.emit('close', { code, reason }); };
  return s;
}
function rig({ opts = {}, env = {}, socket = fakeSocket() } = {}) {
  const log = { audio: [], transcript: [], errors: [], closes: [], connects: [] };
  const connect = async (url, headers) => { log.connects.push({ url, headers }); return socket; };
  const engine = createEngine('openai-live', env, { sandbox: true, key: KEY, instructions: POLICY, connect,
    onAudio: a => log.audio.push(a), onTranscript: t => log.transcript.push(t), onError: e => log.errors.push(e), onClose: r => log.closes.push(r), ...opts });
  return { engine, socket, log };
}
const ready = async r => { const p = r.engine.start(); await tick(); r.socket.msg({ type: 'session.started', session: { id: 'ls_1' } }); assert.equal(await p, true); };
const noLeak = r => { const { connects, ...seen } = r.log; const all = JSON.stringify(seen); assert.ok(!all.includes(KEY), 'key leaked to the host'); assert.ok(!/openai\.com/.test(all), 'url leaked'); };

test('openai-live is a sandbox engine with gpt-live-1.1 only; the sandbox gate comes before everything, then the key', () => {
  assert.ok(ENGINES['openai-live'], 'openai-live is on the engine list');
  assert.equal(ENGINES['openai-live'].sandbox_only, true);
  assert.equal(ENGINES['openai-live'].processor, 'openai');
  assert.deepEqual([...OPENAI_LIVE.models], ['gpt-live-1.1']);
  assert.equal(OPENAI_LIVE.defaultVoice, 'marin');
  assert.ok(OPENAI_LIVE.voices.includes('marin') && OPENAI_LIVE.voices.includes('pearl'));
  assert.ok(OPENAI_LIVE.backends.includes(OPENAI_LIVE.defaultBackend));
  const base = { instructions: POLICY, connect: async () => { throw new Error('must not connect'); } };
  for (const bad of [{}, { sandbox: false }, { sandbox: 'yes' }])
    assert.throws(() => createEngine('openai-live', {}, { ...base, ...bad }), e => e instanceof ProviderError && e.code === 'sandbox_only');
  assert.throws(() => createEngine('openai-live', {}, { ...base, key: KEY, model: 'nope/../x' }), e => e.code === 'sandbox_only', 'sandbox first, even before the model check');
  // The key comes from the caller: an env secret alone is not read by the new engine.
  assert.throws(() => createEngine('openai-live', { OPENAI_API_KEY: KEY }, { ...base, sandbox: true }), e => e instanceof NotConfigured && e.code === 'not_configured' && e.secret === 'OPENAI_API_KEY');
  assert.throws(() => createEngine('openai-live', {}, { ...base, sandbox: true, key: '   ' }), e => e.code === 'not_configured');
});

test('openai-live allowlists: model, voice and delegation backend; a custom model only when asked for and well formed', () => {
  const base = { sandbox: true, key: KEY, instructions: POLICY, connect: async () => fakeSocket() };
  createEngine('openai-live', {}, base);
  createEngine('openai-live', {}, { ...base, model: 'gpt-live-1.1', voice: 'openai:pearl' });
  assert.throws(() => createEngine('openai-live', {}, { ...base, model: 'gpt-realtime-2.1' }), e => e.code === 'not_allowed');
  assert.throws(() => createEngine('openai-live', {}, { ...base, voice: 'cedar' }), e => e.code === 'not_allowed');
  assert.throws(() => createEngine('openai-live', {}, { ...base, voice: 'google:marin' }), e => e.code === 'not_allowed');
  assert.throws(() => createEngine('openai-live', {}, { ...base, backend: 'gpt-4o' }), e => e.code === 'not_allowed');
  createEngine('openai-live', {}, { ...base, model: 'gpt-live-1.2-preview', customModel: true });
  for (const bad of ['Gpt-Live', 'a', 'x/y', 'gpt live', '-lead', 'a'.repeat(82)]) {
    assert.equal(CUSTOM_MODEL.test(bad), false, bad);
    assert.throws(() => createEngine('openai-live', {}, { ...base, model: bad, customModel: true }), e => e.code === 'not_allowed', bad);
  }
  assert.throws(() => createEngine('openai-live', {}, { ...base, model: 'gpt-live-1.2-preview', customModel: 'yes' }), e => e.code === 'not_allowed', 'only customModel: true');
  // The same custom-model rule on the existing engines (sandbox only).
  createEngine('openai-realtime', { OPENAI_API_KEY: KEY }, { ...base, model: 'gpt-realtime-2.2', customModel: true });
  assert.throws(() => createEngine('openai-realtime', { OPENAI_API_KEY: KEY }, { ...base, model: 'gpt-realtime-2.2' }), e => e.code === 'not_allowed');
});

test('openai-live handshake: Bearer header, no query string, session.start first with the exact shape, ready only on session.started', async () => {
  const r = rig({ opts: { voice: 'pearl', language: 'fr' } });
  const p = r.engine.start();
  await tick();
  assert.deepEqual(r.log.connects, [{ url: 'wss://api.openai.com/v1/live/sessions', headers: { Authorization: 'Bearer ' + KEY } }]);
  assert.equal(r.socket.sent.length, 1);
  const s = r.socket.sent[0];
  assert.equal(s.type, 'session.start');
  assert.ok(s.session.instructions.startsWith(POLICY));
  assert.match(s.session.instructions.slice(POLICY.length), /fr/);
  assert.deepEqual({ ...s.session, instructions: '' }, { model: 'gpt-live-1.1', instructions: '', audio: { format: { type: 'audio/pcm', rate: 24000 }, output: { voice: 'pearl' } },
    delegation: { type: 'responses', responses: { model: OPENAI_LIVE.defaultBackend, tool_choice: 'none' } } });
  assert.equal(JSON.stringify(s).includes(KEY), false, 'the key is in the upgrade header only');
  r.engine.sendAudio(pcmOf(240));
  r.socket.msg({ type: 'session.output_audio.delta', delta: b64encode(pcmOf(10)) });
  assert.equal(r.socket.sent.length, 1, 'no audio sent before session.started');
  assert.equal(r.log.audio.length, 0, 'no audio played before session.started');
  let settled = false; p.then(() => { settled = true; });
  await tick();
  assert.equal(settled, false);
  r.socket.msg({ type: 'session.started', session: {} });
  assert.equal(await p, true);
  const d = rig({ opts: { backend: OPENAI_LIVE.backends.at(-1) } });
  await ready(d);
  assert.equal(d.socket.sent[0].session.audio.output.voice, 'marin', 'marin is the default voice');
  assert.equal(d.socket.sent[0].session.delegation.responses.model, OPENAI_LIVE.backends.at(-1));
  assert.equal(d.socket.sent[0].session.instructions, POLICY);
  noLeak(r); noLeak(d);
});

test('openai-live audio and transcripts: base64 append in, output_audio.delta out as PCM, both transcript deltas', async () => {
  const r = rig();
  await ready(r);
  const chunk = pcmOf(480);
  r.engine.sendAudio(chunk);
  assert.deepEqual(r.socket.sent.at(-1), { type: 'session.input_audio.append', audio: b64encode(chunk) });
  r.engine.sendAudio(new Uint8Array(0));
  assert.equal(r.socket.sent.length, 2, 'empty input is not framed');
  const out = pcmOf(1200);
  r.socket.msg({ type: 'session.output_audio.delta', delta: b64encode(out) });
  assert.deepEqual(r.log.audio, [out]);
  r.socket.msg({ type: 'session.output_audio.delta', delta: b64encode(new Uint8Array([1, 2, 3])) });
  assert.deepEqual(r.log.audio[1], new Uint8Array([1, 2]), 'an odd byte is dropped');
  r.socket.msg({ type: 'session.output_audio.delta', delta: '' });
  assert.equal(r.log.audio.length, 2, 'an empty delta is not audio');
  r.socket.msg({ type: 'session.output_audio.delta', delta: '%%%not base64' });
  assert.deepEqual(r.log.errors, [{ code: 'bad_response' }]);
  r.socket.msg({ type: 'session.input_transcript.delta', delta: 'We cut churn' });
  r.socket.msg({ type: 'session.output_transcript.delta', delta: 'Which metric?' });
  assert.deepEqual(r.log.transcript, [{ role: 'user', text: 'We cut churn', final: false }, { role: 'assistant', text: 'Which metric?', final: false }]);
  noLeak(r);
});

test('openai-live end: an error event ends the session even after ready (code only); session.closed ends it; close() sends session.close', async () => {
  const a = rig();
  await ready(a);
  a.socket.msg({ type: 'error', error: { code: 'invalid_api_key', message: 'Incorrect API key provided: ' + KEY } });
  assert.deepEqual(a.log.errors, [{ code: 'auth' }]);
  assert.deepEqual(a.log.closes, ['error']);
  assert.equal(a.socket.closes.length, 1);
  a.engine.sendAudio(pcmOf(10));
  assert.equal(a.socket.sent.filter(f => f.type === 'session.input_audio.append').length, 0, 'nothing is sent after the end');
  noLeak(a);

  const b = rig();
  await ready(b);
  b.socket.msg({ type: 'session.closed', reason: 'max_duration' });
  assert.deepEqual(b.log.closes, ['server_closed']);
  assert.equal(b.socket.closes.length, 1, 'the socket is closed once');

  const c = rig();
  await ready(c);
  c.engine.close();
  assert.deepEqual(c.socket.sent.at(-1), { type: 'session.close' });
  assert.deepEqual(c.log.closes, ['client']);
  c.engine.close();
  assert.deepEqual(c.log.closes, ['client'], 'close is idempotent');

  const e = rig();
  const p = e.engine.start(); await tick();
  e.socket.msg({ type: 'error', error: { code: 'rate_limit_exceeded' } });
  assert.equal(await p, false, 'an error before session.started fails the start');
  assert.deepEqual(e.log.errors, [{ code: 'rate_limited' }]);
});
