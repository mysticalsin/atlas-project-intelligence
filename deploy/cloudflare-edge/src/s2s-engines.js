// ATL-75: whole speech-to-speech engines for the admin studio sandbox: OpenAI Realtime and Gemini Live. SANDBOX ONLY (Tony,
// 2026-12-09): OpenAI and Google are not approved processors, so nothing here is wired into a consultant session. One interface:
//   createEngine(kind, env, {instructions, voice, language, model, connect, maxSessionMs, onAudio, onTranscript, onInterrupt, onError, onClose})
//     -> {start(): Promise<boolean>, sendAudio(pcm24k), interrupt(playedMs), close()}
// Audio is 24 kHz mono 16-bit PCM both ways (Gemini takes 16 kHz in; the engine converts). `instructions` is Atlas's assembled talker
// policy and is the provider's system prompt. In this mode the per-turn ledger and evidence tools are NOT in the loop: the provider's
// model talks directly. Both engines expose input and output transcripts so the ledger and the evidence analyst can run afterwards.
// The wire names are UNVERIFIED against the live docs (this build had no network); each lives in the OPENAI or GEMINI table below.
// Errors reach onError as {code} only: never a provider message, a URL or a key. A missing key is not_configured, with no connection.
import { NotConfigured, ProviderError, b64encode, b64decode, resample } from './voice-providers.js';
import { PROVIDER_VOICES } from './interaction.js';

const HOUR_MS = 60 * 60 * 1000, HANDSHAKE_MS = 10000;

export const OPENAI = Object.freeze({
  secret: 'OPENAI_API_KEY', url: 'wss://api.openai.com/v1/realtime', models: Object.freeze(['gpt-realtime-2.1', 'gpt-realtime-2.1-mini']),
  voices: Object.freeze(PROVIDER_VOICES.filter(v => v.provider === 'openai').map(v => v.voice)), defaultVoice: 'marin', maxSessionMs: HOUR_MS,
  transcriptionModel: 'gpt-live-transcribe',
  // UNVERIFIED event names (client and server).
  ev: Object.freeze({ created: 'session.created', update: 'session.update', append: 'input_audio_buffer.append', audioDelta: 'response.output_audio.delta',
    speechStarted: 'input_audio_buffer.speech_started', truncate: 'conversation.item.truncate', responseCreated: 'response.created',
    userDone: 'conversation.item.input_audio_transcription.completed', userDelta: 'conversation.item.input_audio_transcription.delta',
    textDelta: 'response.output_audio_transcript.delta', textDone: 'response.output_audio_transcript.done', error: 'error' }),
});
export const GEMINI = Object.freeze({
  secret: 'GEMINI_API_KEY', url: 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
  models: Object.freeze(['gemini-4-live', 'gemini-3.8-live']), voices: Object.freeze(PROVIDER_VOICES.filter(v => v.provider === 'google').map(v => v.voice)),
  defaultVoice: 'Zephyr', maxSessionMs: HOUR_MS, inRate: 16000,
});

// Sandbox only. `processor` names who receives the audio. There is no publish path for any engine.
export const ENGINES = Object.freeze({
  'openai-realtime': Object.freeze({ spec: OPENAI, processor: 'openai', sandbox_only: true }),
  'gemini-live': Object.freeze({ spec: GEMINI, processor: 'google', sandbox_only: true }),
});

// The default connection for a Worker: an upgrade fetch, accepted. Untested live (no network in this build).
export async function connectWebSocket(url, headers = {}) {
  const res = await fetch(url.replace(/^wss:/, 'https:'), { headers: { Upgrade: 'websocket', ...headers } });
  const ws = res.webSocket;
  if (!ws) throw new ProviderError('network');
  ws.accept();
  return ws;
}

const safe = fn => (...a) => { try { return fn?.(...a); } catch { /* a host callback bug never breaks the engine */ } };
const langOf = l => (typeof l === 'string' && /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(l) ? l : undefined);
const clampMs = ms => (Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0);
const concat = (a, b) => { if (!a.length) return b; const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };
function parseFrame(data) {
  try {
    const text = typeof data === 'string' ? data : new TextDecoder().decode(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
    const m = JSON.parse(text);
    return m && typeof m === 'object' && !Array.isArray(m) ? m : null;
  } catch { return null; }
}
function openaiCode(code) {
  if (code === 'invalid_api_key' || code === 'authentication_error') return 'auth';
  if (code === 'rate_limit_exceeded' || code === 'insufficient_quota') return 'rate_limited';
  return 'provider_error';
}
function geminiCode(e) {
  const c = Number(e?.code), s = String(e?.status || '');
  if (c === 401 || c === 403 || /PERMISSION_DENIED|UNAUTHENTICATED/.test(s)) return 'auth';
  if (c === 429 || /RESOURCE_EXHAUSTED/.test(s)) return 'rate_limited';
  if (c === 400) return 'bad_request';
  if (c >= 500) return 'provider_unavailable';
  return 'provider_error';
}

export function createEngine(kind, env, h = {}) {
  if (kind === 'openai-live') throw new ProviderError('not_implemented', 'GPT-Live (gpt-live-1.1) is a named stub: its wire shape is UNVERIFIED and it is not built');
  const entry = ENGINES[kind];
  if (!entry) throw new ProviderError('not_allowed', 'this engine kind is not on the sandbox allowlist');
  const { spec } = entry, gemini = kind === 'gemini-live';
  const model = h.model ?? spec.models[0];
  if (!spec.models.includes(model)) throw new ProviderError('not_allowed', 'this model is not on the sandbox allowlist');
  const voice = String(h.voice ?? spec.defaultVoice).replace(/^(openai|google):/, '');
  if (!spec.voices.includes(voice)) throw new ProviderError('not_allowed', 'this voice is not on the sandbox allowlist');
  if (typeof h.instructions !== 'string' || !h.instructions.trim()) throw new ProviderError('bad_request', 'instructions (the talker policy) are required');
  const key = typeof env?.[spec.secret] === 'string' ? env[spec.secret].trim() : '';
  if (!key) throw new NotConfigured(spec.secret);

  const language = langOf(h.language);
  const instructions = h.instructions + (language ? `\n\nRespond in the language with code ${language}.` : '');
  const connect = h.connect || connectWebSocket, maxMs = h.maxSessionMs ?? spec.maxSessionMs;
  const onAudio = safe(h.onAudio), onTranscript = safe(h.onTranscript), onInterrupt = safe(h.onInterrupt), onError = safe(h.onError), onClose = safe(h.onClose);

  let sock = null, ready = false, closed = false, startPromise = null, resolveStart = null, limitTimer = null, handshakeTimer = null;
  const timer = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; };
  const fail = code => onError({ code });
  const send = obj => { try { sock.send(JSON.stringify(obj)); } catch { fail('network'); } };
  const finish = (reason, closeSocket = true) => {
    if (closed) return;
    closed = true; ready = false;
    clearTimeout(limitTimer); clearTimeout(handshakeTimer);
    if (closeSocket && sock) { try { sock.close(1000, reason); } catch { /* already closed */ } }
    resolveStart?.(false); resolveStart = null;
    onClose(reason);
  };
  const markReady = () => {
    if (ready || closed) return;
    ready = true; clearTimeout(handshakeTimer);
    limitTimer = timer(() => finish('session_limit'), maxMs);
    resolveStart?.(true); resolveStart = null;
  };

  // ---- OpenAI Realtime ------------------------------------------------------------------------------------------------------
  const E = OPENAI.ev;
  let itemId = null, dropping = false, truncated = false, sentUpdate = false;
  const openai = {
    url: `${OPENAI.url}?model=${encodeURIComponent(model)}`, headers: { Authorization: 'Bearer ' + key },
    onOpen() {},
    message(m) {
      switch (m.type) {
        case E.created:
          if (sentUpdate) break;
          sentUpdate = true;
          send({ type: E.update, session: { type: 'realtime', instructions, output_modalities: ['audio'], audio: {
            input: { format: { type: 'audio/pcm', rate: 24000 }, turn_detection: { type: 'semantic_vad' }, transcription: { model: OPENAI.transcriptionModel } },
            output: { format: { type: 'audio/pcm', rate: 24000 }, voice } } } });
          markReady();
          break;
        case E.responseCreated: dropping = false; itemId = null; truncated = false; break;
        case E.audioDelta: {
          if (!ready || dropping || typeof m.delta !== 'string') break;
          if (m.item_id !== itemId) { itemId = m.item_id ?? null; truncated = false; }
          let bytes; try { bytes = b64decode(m.delta); } catch { fail('bad_response'); break; }
          if (bytes.length >= 2) onAudio(bytes.length % 2 ? bytes.subarray(0, bytes.length - 1) : bytes);
          break;
        }
        case E.speechStarted: dropping = true; onInterrupt(); break;
        case E.userDone: onTranscript({ role: 'user', text: String(m.transcript ?? ''), final: true }); break;
        case E.userDelta: onTranscript({ role: 'user', text: String(m.delta ?? ''), final: false }); break;
        case E.textDelta: onTranscript({ role: 'assistant', text: String(m.delta ?? ''), final: false }); break;
        case E.textDone: onTranscript({ role: 'assistant', text: String(m.transcript ?? ''), final: true }); break;
        case E.error: fail(openaiCode(m.error?.code)); break;
        default: break; // session.updated, rate_limits.updated and the rest are not needed
      }
    },
    audio(pcm) { send({ type: E.append, audio: b64encode(pcm) }); },
    interrupt(playedMs) {
      if (!itemId || truncated) return;
      truncated = true;
      send({ type: E.truncate, item_id: itemId, content_index: 0, audio_end_ms: clampMs(playedMs) });
    },
  };

  // ---- Gemini Live ------------------------------------------------------------------------------------------------------------
  let pending = new Uint8Array(0), said = { user: '', assistant: '' };
  const flush = roles => { for (const role of roles) if (said[role]) { onTranscript({ role, text: said[role], final: true }); said[role] = ''; } };
  const gem = {
    // The key goes in the URL query by Google's design. This string is never logged, returned or placed in an error.
    url: `${GEMINI.url}?key=${encodeURIComponent(key)}`, headers: {},
    onOpen() {
      send({ setup: { model: 'models/' + model, generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } },
        systemInstruction: { parts: [{ text: instructions }] }, inputAudioTranscription: {}, outputAudioTranscription: {} } });
    },
    message(m) {
      if (m.setupComplete !== undefined) { markReady(); return; }
      if (m.error) { fail(geminiCode(m.error)); return; }
      const sc = m.serverContent;
      if (!sc || !ready) return;
      for (const p of sc.modelTurn?.parts ?? []) {
        const d = p?.inlineData;
        if (typeof d?.data !== 'string') continue;
        let bytes; try { bytes = b64decode(d.data); } catch { fail('bad_response'); continue; }
        const rate = Number(/rate=(\d+)/.exec(String(d.mimeType ?? ''))?.[1]) || 24000;
        if (rate !== 24000) bytes = resample(bytes.length % 2 ? bytes.subarray(0, bytes.length - 1) : bytes, rate, 24000);
        if (bytes.length >= 2) onAudio(bytes.length % 2 ? bytes.subarray(0, bytes.length - 1) : bytes);
      }
      if (typeof sc.inputTranscription?.text === 'string') { said.user += sc.inputTranscription.text; onTranscript({ role: 'user', text: sc.inputTranscription.text, final: false }); }
      if (typeof sc.outputTranscription?.text === 'string') { said.assistant += sc.outputTranscription.text; onTranscript({ role: 'assistant', text: sc.outputTranscription.text, final: false }); }
      // The server stops generating on its own; the host flushes the audio it has queued.
      if (sc.interrupted) { onInterrupt(); flush(['assistant']); }
      if (sc.turnComplete) flush(['user', 'assistant']);
    },
    audio(pcm) {
      // 24 kHz to 16 kHz takes 3 samples to 2: carry the remainder so no sample is lost between chunks.
      const all = concat(pending, pcm), usable = Math.floor(all.length / 6) * 6;
      pending = all.slice(usable);
      if (!usable) return;
      const out = resample(all.subarray(0, usable), 24000, GEMINI.inRate);
      send({ realtimeInput: { audio: { data: b64encode(out), mimeType: `audio/pcm;rate=${GEMINI.inRate}` } } });
    },
    interrupt() {}, // Gemini has no truncate: the server cuts the turn and the host drops its queue
  };
  const proto = gemini ? gem : openai;

  const onFrame = e => {
    if (closed) return;
    const m = parseFrame(e?.data);
    if (!m) { fail('bad_response'); return; }
    proto.message(m);
  };
  return {
    start() {
      if (startPromise) return startPromise;
      if (closed) return Promise.resolve(false);
      startPromise = new Promise(resolve => { resolveStart = resolve; });
      (async () => {
        try { sock = await connect(proto.url, proto.headers); }
        catch { fail('network'); finish('error', false); return; }
        if (closed) { try { sock.close(1000, 'client'); } catch { /* ignore */ } return; }
        sock.addEventListener('message', onFrame);
        sock.addEventListener('error', () => { if (!closed) fail('network'); });
        sock.addEventListener('close', () => {
          if (closed) return;
          if (!ready) fail('handshake_failed');
          finish('server_closed', false);
        });
        handshakeTimer = timer(() => { if (!ready) { fail('timeout'); finish('error'); } }, h.handshakeMs ?? HANDSHAKE_MS);
        proto.onOpen();
      })();
      return startPromise;
    },
    sendAudio(pcm) { if (ready && !closed && pcm?.length) proto.audio(pcm); },
    interrupt(playedMs) { if (ready && !closed) proto.interrupt(playedMs); },
    close() { finish('client'); },
  };
}
