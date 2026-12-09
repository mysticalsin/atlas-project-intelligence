// ATL-75: OpenAI Realtime and Gemini Live speech-to-speech engines (admin sandbox only). A fake socket stands in for the
// WebSocket; nothing here opens a connection or uses a key. Event names are UNVERIFIED against the live docs (see the decision doc).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngine, ENGINES, OPENAI, GEMINI } from '../src/s2s-engines.js';
import { NotConfigured, ProviderError, b64encode, b64decode } from '../src/voice-providers.js';

const KEY = 'sk-test-SECRET-9876543210';
const POLICY = 'You are ATLAS.\n\nORDER OF THE INTERVIEW\n- one question per turn\n';
const pcmOf = (n, f = i => (i % 100) * 50 - 2500) => { const b = new Uint8Array(n * 2), v = new DataView(b.buffer); for (let i = 0; i < n; i++) v.setInt16(i * 2, f(i), true); return b; };
const tick = () => new Promise(r => setImmediate(r));

function fakeSocket() {
  const L = {}, s = { sent: [], closes: [] };
  s.send = d => s.sent.push(JSON.parse(d));
  s.addEventListener = (t, fn) => { (L[t] ||= []).push(fn); };
  s.emit = (t, e = {}) => (L[t] || []).forEach(fn => fn(e));
  s.msg = obj => s.emit('message', { data: typeof obj === 'string' ? obj : JSON.stringify(obj) });
  s.close = (code, reason) => { s.closes.push([code, reason]); s.emit('close', { code, reason }); };
  return s;
}
function rig(kind, { env = {}, opts = {}, socket = fakeSocket(), connectError } = {}) {
  const log = { audio: [], transcript: [], interrupt: 0, errors: [], closes: [], connects: [] };
  const connect = async (url, headers) => { log.connects.push({ url, headers }); if (connectError) throw connectError; return socket; };
  const handlers = {
    instructions: POLICY, language: undefined, connect,
    onAudio: a => log.audio.push(a), onTranscript: t => log.transcript.push(t), onInterrupt: () => { log.interrupt++; },
    onError: e => log.errors.push(e), onClose: r => log.closes.push(r), ...opts,
  };
  const engine = createEngine(kind, { OPENAI_API_KEY: KEY, GEMINI_API_KEY: KEY, ...env }, handlers);
  return { engine, socket, log };
}
const noLeak = log => { const { connects, ...out } = log; const all = JSON.stringify(out); /* what the host sees: the connect call itself legitimately carries the key */ assert.ok(!all.includes(KEY), 'key leaked'); assert.ok(!/generativelanguage|openai\.com/.test(all), 'url leaked'); };
const openAiReady = async r => { const p = r.engine.start(); await tick(); r.socket.msg({ type: 'session.created', session: { id: 's1' } }); assert.equal(await p, true); };
const geminiReady = async r => { const p = r.engine.start(); await tick(); r.socket.msg({ setupComplete: {} }); assert.equal(await p, true); };

test('kinds and models: a missing key is not_configured and nothing connects; unknown kind, model or voice is refused', () => {
  assert.deepEqual(Object.keys(ENGINES).sort(), ['gemini-live', 'openai-realtime']);
  for (const e of Object.values(ENGINES)) assert.equal(e.sandbox_only, true);
  const connect = async () => { throw new Error('must not connect'); };
  const base = { instructions: POLICY, connect, onAudio() {}, onTranscript() {}, onError() {}, onClose() {} };
  assert.throws(() => createEngine('openai-realtime', {}, base), e => e instanceof NotConfigured && e.code === 'not_configured' && e.secret === 'OPENAI_API_KEY' && e.blocked === 'BLOCKED_EXTERNAL');
  assert.throws(() => createEngine('gemini-live', { GEMINI_API_KEY: ' ' }, base), e => e.code === 'not_configured' && e.secret === 'GEMINI_API_KEY');
  assert.throws(() => createEngine('openai-realtime', { OPENAI_API_KEY: KEY }, { ...base, model: 'gpt-4o' }), e => e.code === 'not_allowed');
  assert.throws(() => createEngine('gemini-live', { GEMINI_API_KEY: KEY }, { ...base, voice: 'marin' }), e => e.code === 'not_allowed');
  assert.throws(() => createEngine('openai-realtime', { OPENAI_API_KEY: KEY }, { ...base, voice: 'zeus' }), e => e.code === 'not_allowed');
  assert.throws(() => createEngine('elevenlabs', { OPENAI_API_KEY: KEY }, base), e => e.code === 'not_allowed');
  assert.throws(() => createEngine('openai-live', { OPENAI_API_KEY: KEY }, base), e => e instanceof ProviderError && e.code === 'not_implemented');
  assert.throws(() => createEngine('openai-realtime', { OPENAI_API_KEY: KEY }, { ...base, instructions: '  ' }), e => e.code === 'bad_request');
  for (const m of ['gpt-realtime-2.1', 'gpt-realtime-2.1-mini']) createEngine('openai-realtime', { OPENAI_API_KEY: KEY }, { ...base, model: m });
  for (const m of ['gemini-4-live', 'gemini-3.8-live']) createEngine('gemini-live', { GEMINI_API_KEY: KEY }, { ...base, model: m });
});

test('OpenAI handshake: auth header, nothing sent and no audio accepted before session.created, then one session.update', async () => {
  const r = rig('openai-realtime', { opts: { language: 'fr', voice: 'openai:cedar' } });
  const p = r.engine.start();
  await tick();
  assert.equal(r.log.connects.length, 1);
  assert.equal(r.log.connects[0].url, 'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1');
  assert.deepEqual(r.log.connects[0].headers, { Authorization: 'Bearer ' + KEY });
  r.engine.sendAudio(pcmOf(480));
  assert.deepEqual(r.socket.sent, [], 'no frame before session.created');
  r.socket.msg({ type: 'session.created', session: {} });
  assert.equal(await p, true);
  assert.equal(r.socket.sent.length, 1);
  const u = r.socket.sent[0];
  assert.equal(u.type, 'session.update');
  assert.equal(u.session.type, 'realtime');
  assert.ok(u.session.instructions.startsWith(POLICY), 'the assembled talker policy is the system prompt');
  assert.match(u.session.instructions.slice(POLICY.length), /fr/);
  assert.deepEqual(u.session.output_modalities, ['audio']);
  assert.deepEqual(u.session.audio.input, { format: { type: 'audio/pcm', rate: 24000 }, turn_detection: { type: 'semantic_vad' }, transcription: { model: 'gpt-live-transcribe' } });
  assert.deepEqual(u.session.audio.output, { format: { type: 'audio/pcm', rate: 24000 }, voice: 'cedar' });
  const mini = rig('openai-realtime', { opts: { model: 'gpt-realtime-2.1-mini' } });
  await openAiReady(mini);
  assert.equal(mini.log.connects[0].url, 'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
  assert.equal(mini.socket.sent[0].session.audio.output.voice, 'marin');
  assert.equal(mini.socket.sent[0].session.instructions, POLICY, 'no language, no addition');
  noLeak(r.log);
});

test('OpenAI audio: input is base64 append frames of the PCM, output deltas become PCM bytes', async () => {
  const r = rig('openai-realtime');
  await openAiReady(r);
  const chunk = pcmOf(480);
  r.engine.sendAudio(chunk);
  assert.deepEqual(r.socket.sent.at(-1), { type: 'input_audio_buffer.append', audio: b64encode(chunk) });
  const out = pcmOf(1200);
  r.socket.msg({ type: 'response.output_audio.delta', item_id: 'it1', delta: b64encode(out) });
  assert.equal(r.log.audio.length, 1);
  assert.deepEqual(r.log.audio[0], out);
  r.socket.msg({ type: 'response.output_audio.delta', item_id: 'it1', delta: '' });
  assert.equal(r.log.audio.length, 1, 'an empty delta is not audio');
  r.engine.sendAudio(new Uint8Array(0));
  assert.equal(r.socket.sent.length, 2, 'empty input is not framed');
});

test('OpenAI transcripts: user final, assistant partial and final', async () => {
  const r = rig('openai-realtime');
  await openAiReady(r);
  r.socket.msg({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u1', transcript: 'We cut churn.' });
  r.socket.msg({ type: 'response.output_audio_transcript.delta', item_id: 'a1', delta: 'Which ' });
  r.socket.msg({ type: 'response.output_audio_transcript.delta', item_id: 'a1', delta: 'metric?' });
  r.socket.msg({ type: 'response.output_audio_transcript.done', item_id: 'a1', transcript: 'Which metric?' });
  assert.deepEqual(r.log.transcript, [
    { role: 'user', text: 'We cut churn.', final: true },
    { role: 'assistant', text: 'Which ', final: false },
    { role: 'assistant', text: 'metric?', final: false },
    { role: 'assistant', text: 'Which metric?', final: true },
  ]);
});

test('OpenAI interruption: speech_started tells the host, stale audio is dropped, interrupt(playedMs) truncates once with the played time', async () => {
  const r = rig('openai-realtime');
  await openAiReady(r);
  r.engine.interrupt(500); // nothing is playing yet: nothing to truncate
  assert.equal(r.socket.sent.length, 1);
  r.socket.msg({ type: 'response.output_audio.delta', item_id: 'it7', delta: b64encode(pcmOf(100)) });
  r.socket.msg({ type: 'input_audio_buffer.speech_started', audio_start_ms: 10, item_id: 'u2' });
  assert.equal(r.log.interrupt, 1);
  r.socket.msg({ type: 'response.output_audio.delta', item_id: 'it7', delta: b64encode(pcmOf(100)) });
  assert.equal(r.log.audio.length, 1, 'audio of the cut reply is dropped');
  r.engine.interrupt(1234.9);
  assert.deepEqual(r.socket.sent.at(-1), { type: 'conversation.item.truncate', item_id: 'it7', content_index: 0, audio_end_ms: 1234 });
  const n = r.socket.sent.length;
  r.engine.interrupt(2000);
  assert.equal(r.socket.sent.length, n, 'one truncate per reply');
  r.socket.msg({ type: 'response.created', response: { id: 'r2' } });
  r.socket.msg({ type: 'response.output_audio.delta', item_id: 'it8', delta: b64encode(pcmOf(100)) });
  assert.equal(r.log.audio.length, 2, 'the next reply plays');
  r.engine.interrupt(-5);
  assert.equal(r.socket.sent.at(-1).audio_end_ms, 0, 'a negative time is clamped');
  assert.equal(r.socket.sent.at(-1).item_id, 'it8');
});

test('OpenAI errors: a provider error event gives a code only; a connect failure gives network with no url or key', async () => {
  const r = rig('openai-realtime');
  await openAiReady(r);
  r.socket.msg({ type: 'error', error: { type: 'invalid_request_error', code: 'invalid_api_key', message: `Incorrect API key provided: ${KEY}` } });
  r.socket.msg({ type: 'error', error: { code: 'rate_limit_exceeded', message: 'slow down ' + KEY } });
  r.socket.msg({ type: 'error', error: { code: 'weird', message: 'secret body' } });
  assert.deepEqual(r.log.errors, [{ code: 'auth' }, { code: 'rate_limited' }, { code: 'provider_error' }]);
  r.socket.emit('error', { message: `connection reset wss://api.openai.com/?k=${KEY}` });
  assert.deepEqual(r.log.errors.at(-1), { code: 'network' });
  noLeak(r.log);
  const f = rig('openai-realtime', { connectError: new TypeError(`fetch failed https://api.openai.com/v1/realtime ${KEY}`) });
  assert.equal(await f.engine.start(), false);
  assert.deepEqual(f.log.errors, [{ code: 'network' }]);
  assert.deepEqual(f.log.closes, ['error']);
  noLeak(f.log);
  r.socket.msg('not json');
  assert.deepEqual(r.log.errors.at(-1), { code: 'bad_response' });
});

test('Gemini handshake: key in the URL only, setup first, no audio accepted before setupComplete', async () => {
  const r = rig('gemini-live', { opts: { voice: 'Kore', language: 'es' } });
  const p = r.engine.start();
  await tick();
  assert.equal(r.log.connects.length, 1);
  const { url, headers } = r.log.connects[0];
  assert.equal(url, 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=' + KEY);
  assert.deepEqual(headers, {});
  assert.equal(r.socket.sent.length, 1);
  const s = r.socket.sent[0].setup;
  assert.equal(s.model, 'models/gemini-4-live');
  assert.deepEqual(s.generationConfig, { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } } });
  assert.ok(s.systemInstruction.parts[0].text.startsWith(POLICY));
  assert.match(s.systemInstruction.parts[0].text.slice(POLICY.length), /es/);
  assert.deepEqual([s.inputAudioTranscription, s.outputAudioTranscription], [{}, {}]);
  r.engine.sendAudio(pcmOf(480));
  assert.equal(r.socket.sent.length, 1, 'no audio before setupComplete');
  r.socket.msg({ setupComplete: {} });
  assert.equal(await p, true);
  const d = rig('gemini-live');
  await geminiReady(d);
  assert.equal(d.socket.sent[0].setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Zephyr');
  assert.equal(d.socket.sent[0].setup.systemInstruction.parts[0].text, POLICY);
  const live = rig('gemini-live', { opts: { model: 'gemini-3.8-live' } });
  await geminiReady(live);
  assert.equal(live.socket.sent[0].setup.model, 'models/gemini-3.8-live');
  noLeak(r.log);
});

test('Gemini audio: 24 kHz in is resampled to 16 kHz without losing samples across chunks; output parts are 24 kHz PCM', async () => {
  const r = rig('gemini-live');
  await geminiReady(r);
  const sizes = [1000, 481, 1000, 919]; // 3400 samples in odd chunks
  for (const n of sizes) r.engine.sendAudio(pcmOf(n));
  const frames = r.socket.sent.slice(1);
  assert.ok(frames.every(f => f.realtimeInput.audio.mimeType === 'audio/pcm;rate=16000'));
  const samples = frames.reduce((n, f) => n + b64decode(f.realtimeInput.audio.data).length / 2, 0);
  assert.equal(samples, 2266, 'all 3399 whole triples of the 3400 input samples are converted; one sample waits for the next chunk');
  const a = pcmOf(300), b = pcmOf(200);
  r.socket.msg({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: b64encode(a) } }, { text: 'ignored' }, { inlineData: { mimeType: 'audio/pcm;rate=24000', data: b64encode(b) } }] } } });
  assert.deepEqual(r.log.audio, [a, b]);
  const up = pcmOf(160);
  r.socket.msg({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=16000', data: b64encode(up) } }] } } });
  assert.ok(Math.abs(r.log.audio[2].length - 480) <= 4, 'a reply at another rate is converted to 24 kHz');
  // A binary frame (bytes, not text) carrying the same JSON is read too.
  const bin = new TextEncoder().encode(JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { data: b64encode(a) } }] } } }));
  r.socket.emit('message', { data: bin.buffer });
  assert.equal(r.log.audio.length, 4);
  assert.deepEqual(r.log.audio[3], a);
});

test('Gemini interruption: interrupted tells the host to drop its queue and closes the spoken text; nothing is sent, the next turn plays', async () => {
  const r = rig('gemini-live');
  await geminiReady(r);
  const part = n => ({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: b64encode(pcmOf(n)) } }] } } });
  r.socket.msg(part(100));
  r.socket.msg({ serverContent: { outputTranscription: { text: 'Which met' } } });
  r.socket.msg({ serverContent: { interrupted: true } });
  assert.equal(r.log.interrupt, 1);
  assert.deepEqual(r.log.transcript.at(-1), { role: 'assistant', text: 'Which met', final: true });
  const n = r.socket.sent.length;
  r.engine.interrupt(900); // Gemini has no truncate: the engine sends nothing
  assert.equal(r.socket.sent.length, n);
  r.socket.msg(part(50));
  assert.equal(r.log.audio.length, 2, 'the server stopped the cut turn by itself, so the next audio is the next turn');
});

test('Gemini transcripts: partial pieces as they arrive, one final per role at turnComplete', async () => {
  const r = rig('gemini-live');
  await geminiReady(r);
  r.socket.msg({ serverContent: { inputTranscription: { text: 'We cut ' } } });
  r.socket.msg({ serverContent: { inputTranscription: { text: 'churn.' } } });
  r.socket.msg({ serverContent: { outputTranscription: { text: 'Which metric?' } } });
  r.socket.msg({ serverContent: { turnComplete: true } });
  r.socket.msg({ serverContent: { turnComplete: true } });
  assert.deepEqual(r.log.transcript, [
    { role: 'user', text: 'We cut ', final: false }, { role: 'user', text: 'churn.', final: false },
    { role: 'assistant', text: 'Which metric?', final: false },
    { role: 'user', text: 'We cut churn.', final: true }, { role: 'assistant', text: 'Which metric?', final: true },
  ]);
});

test('Gemini errors and handshake failure: codes only, no key or URL, start resolves false', async () => {
  const r = rig('gemini-live');
  await geminiReady(r);
  r.socket.msg({ error: { code: 403, status: 'PERMISSION_DENIED', message: `API key ${KEY} not valid` } });
  r.socket.msg({ error: { code: 429, message: 'quota ' + KEY } });
  r.socket.msg({ error: { code: 500, message: 'x' } });
  assert.deepEqual(r.log.errors, [{ code: 'auth' }, { code: 'rate_limited' }, { code: 'provider_unavailable' }]);
  r.socket.msg('not json');
  assert.deepEqual(r.log.errors.at(-1), { code: 'bad_response' });
  noLeak(r.log);
  const f = rig('gemini-live', { connectError: new Error(`getaddrinfo ${GEMINI.url}?key=${KEY}`) });
  assert.equal(await f.engine.start(), false);
  assert.deepEqual(f.log.errors, [{ code: 'network' }]);
  noLeak(f.log);
  const c = rig('gemini-live');
  const p = c.engine.start(); await tick();
  c.socket.emit('close', { code: 1008, reason: `API key ${KEY}` });
  assert.equal(await p, false);
  assert.deepEqual(c.log.errors, [{ code: 'handshake_failed' }]);
  assert.deepEqual(c.log.closes, ['server_closed']);
  noLeak(c.log);
});

test('close is idempotent, safe before start, and stops everything; a server close is reported once', async () => {
  const r = rig('openai-realtime');
  r.engine.close();
  assert.deepEqual(r.log.closes, ['client']);
  assert.equal(r.log.connects.length, 0);
  assert.equal(await r.engine.start(), false, 'a closed engine does not start');
  assert.equal(r.log.connects.length, 0);
  const s = rig('openai-realtime');
  await openAiReady(s);
  s.engine.close(); s.engine.close();
  assert.equal(s.socket.closes.length, 1);
  assert.deepEqual(s.log.closes, ['client']);
  const n = s.socket.sent.length;
  s.engine.sendAudio(pcmOf(100)); s.engine.interrupt(10);
  s.socket.msg({ type: 'response.output_audio.delta', item_id: 'z', delta: b64encode(pcmOf(10)) });
  assert.equal(s.socket.sent.length, n); assert.equal(s.log.audio.length, 0);
  const t = rig('gemini-live');
  await geminiReady(t);
  t.socket.emit('close', { code: 1006 });
  t.engine.close();
  assert.deepEqual(t.log.closes, ['server_closed']);
  assert.equal(t.socket.closes.length, 0, 'the server already closed it: no second close call');
});

test('the 60 minute session limit closes the engine once, and close clears the timer', async () => {
  const r = rig('openai-realtime', { opts: { maxSessionMs: 25 } });
  await openAiReady(r);
  await new Promise(res => setTimeout(res, 80));
  assert.deepEqual(r.log.closes, ['session_limit']);
  assert.equal(r.socket.closes.length, 1);
  r.engine.close();
  assert.equal(r.log.closes.length, 1);
  const q = rig('gemini-live', { opts: { maxSessionMs: 25 } });
  await geminiReady(q);
  q.engine.close();
  await new Promise(res => setTimeout(res, 60));
  assert.deepEqual(q.log.closes, ['client'], 'no limit close after a client close');
  assert.equal(OPENAI.maxSessionMs, 60 * 60 * 1000);
  assert.equal(GEMINI.maxSessionMs, 60 * 60 * 1000);
});

test('a throwing host callback does not break the engine', async () => {
  const r = rig('openai-realtime', { opts: { onAudio() { throw new Error('host bug'); } } });
  await openAiReady(r);
  r.socket.msg({ type: 'response.output_audio.delta', item_id: 'q', delta: b64encode(pcmOf(10)) });
  r.socket.msg({ type: 'response.output_audio_transcript.done', item_id: 'q', transcript: 'ok' });
  assert.equal(r.log.transcript.length, 1);
});
