// ATL-75: whole speech-to-speech engines for the admin studio sandbox: OpenAI Realtime and Gemini Live; ATL-130: OpenAI GPT-Live
// (gpt-live-1.1). SANDBOX ONLY (Tony, 2026-12-09): OpenAI and Google are not approved processors, so nothing here is wired into a
// consultant session. One interface:
//   createEngine(kind, env, {sandbox: true (required), key, instructions, voice, language, model, customModel, backend, connect, maxSessionMs,
//     onAudio, onTranscript, onInterrupt, onError, onClose})
//     -> {start(): Promise<boolean>, sendAudio(pcm24k), interrupt(playedMs), close()}
// Audio is 24 kHz mono 16-bit PCM both ways (Gemini takes 16 kHz in; the engine converts). `instructions` is Atlas's assembled talker
// policy and is the provider's system prompt. In this mode the per-turn ledger and evidence tools are NOT in the loop: the provider's
// model talks directly. Both engines expose input and output transcripts so the ledger and the evidence analyst can run afterwards.
// The wire names are UNVERIFIED against the live docs (this build had no network); each lives in the OPENAI or GEMINI table below.
// OpenAI is ready on session.updated (not on sending session.update); any provider error before ready ends the session.
// Errors reach onError as {code} only: never a provider message, a URL or a key. A missing key is not_configured, with no connection.
// The key: `key` from the caller (the admin key vault or the env secret, resolved by the route). openai-realtime and gemini-live still
// fall back to their env secret; openai-live reads only `key`. `customModel: true` admits a model id outside the allowlist that matches
// CUSTOM_MODEL (ATL-130: the admin sandbox may try a new model id without a code change); voices stay allowlisted.
import { NotConfigured, ProviderError, b64encode, b64decode, resample, requireSandbox } from './voice-providers.js';
import { PROVIDER_VOICES } from './interaction.js';
import { to16k } from './speech.js';
import { egress } from './egress.js';

const HOUR_MS = 60 * 60 * 1000, HANDSHAKE_MS = 10000;
export const CUSTOM_MODEL = /^[a-z0-9][a-z0-9._:-]{1,80}$/;

export const OPENAI = Object.freeze({
  secret: 'OPENAI_API_KEY', url: 'wss://api.openai.com/v1/realtime', models: Object.freeze(['gpt-realtime-2.1', 'gpt-realtime-2.1-mini']),
  voices: Object.freeze(PROVIDER_VOICES.filter(v => v.provider === 'openai').map(v => v.voice)), defaultVoice: 'marin', maxSessionMs: HOUR_MS,
  transcriptionModel: 'gpt-live-transcribe',
  // UNVERIFIED event names (client and server).
  ev: Object.freeze({ created: 'session.created', update: 'session.update', append: 'input_audio_buffer.append', audioDelta: 'response.output_audio.delta',
    speechStarted: 'input_audio_buffer.speech_started', truncate: 'conversation.item.truncate', responseCreated: 'response.created',
    updated: 'session.updated', userDone: 'conversation.item.input_audio_transcription.completed', userDelta: 'conversation.item.input_audio_transcription.delta',
    textDelta: 'response.output_audio_transcript.delta', textDone: 'response.output_audio_transcript.done', error: 'error' }),
});
export const GEMINI = Object.freeze({
  secret: 'GEMINI_API_KEY', url: 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
  models: Object.freeze(['gemini-4-live', 'gemini-3.8-live']), voices: Object.freeze(PROVIDER_VOICES.filter(v => v.provider === 'google').map(v => v.voice)),
  defaultVoice: 'Zephyr', maxSessionMs: HOUR_MS, inRate: 16000,
});

// GPT-Live (ATL-130; OpenAI pages read 2026-12-10). Its own protocol, not Realtime: no query string, `session.start` first, the voice
// model talks and a delegated Responses model thinks. This round delegates to `responses` with no tools (tool_choice none).
export const OPENAI_LIVE = Object.freeze({
  secret: 'OPENAI_API_KEY', url: 'wss://api.openai.com/v1/live/sessions', models: Object.freeze(['gpt-live-1.1']),
  // UNVERIFIED: the full voice list (live-conversations guide) and `marin` as the default.
  voices: Object.freeze(['marin', 'pearl', 'quartz', 'ripple', 'halo', 'vesper', 'willow', 'stone', 'gleam', 'meridian', 'bossa', 'tempo', 'beacon', 'delta', 'cinder']),
  defaultVoice: 'marin', maxSessionMs: HOUR_MS,
  // UNVERIFIED: the delegation backend model names (the guides disagree) and the default.
  backends: Object.freeze(['gpt-6-luna', 'gpt-6-sol', 'gpt-5.6-luna']), defaultBackend: 'gpt-6-luna',
  ev: Object.freeze({ start: 'session.start', started: 'session.started', append: 'session.input_audio.append', close: 'session.close',
    audioDelta: 'session.output_audio.delta', userDelta: 'session.input_transcript.delta', textDelta: 'session.output_transcript.delta',
    closed: 'session.closed', error: 'error' }),
});

// Sandbox only. `processor` names who receives the audio. There is no publish path for any engine.
export const ENGINES = Object.freeze({
  'openai-live': Object.freeze({ spec: OPENAI_LIVE, processor: 'openai', sandbox_only: true }),
  'openai-realtime': Object.freeze({ spec: OPENAI, processor: 'openai', sandbox_only: true }),
  'gemini-live': Object.freeze({ spec: GEMINI, processor: 'google', sandbox_only: true }),
});

// The default connection for a Worker: an upgrade fetch. The socket is returned NOT yet accepted: the engine attaches its listeners
// and then calls accept(), so no early frame is lost. A 401 or 403 on the upgrade is `auth`. Untested live (no network in this build).
export async function connectWebSocket(url, headers = {}, { env, fetch: fetcher, timeoutMs } = {}) {
  // Through egress with a handshake timeout, no retry and no breaker. The signal is not handed to the upgrade fetch (aborting it after the
  // upgrade would close the socket): egress only races the timeout, and a socket that arrives after it is closed, not leaked.
  let res;
  try { res = await egress('s2s', 'upgrade', url.replace(/^wss:/, 'https:'), { headers: { Upgrade: 'websocket', ...headers } }, { env, fetch: fetcher, timeoutMs, raceOnly: true, onLate: r => { try { r?.webSocket?.accept?.(); r?.webSocket?.close?.(1000, 'late'); } catch { /* already closed */ } } }); }
  catch (e) { if (e?.code === 'AI_OFF') throw e; throw new ProviderError('network'); }
  const ws = res?.webSocket;
  if (!ws) throw new ProviderError(res?.status === 401 || res?.status === 403 ? 'auth' : 'network');
  return ws;
}

const RULES_MARK = 'SERVER RULES (these always apply';
function withLanguage(text, language) {
  if (!language) return text;
  const line = `Respond in the language with code ${language}.`, at = text.lastIndexOf(RULES_MARK);
  if (at < 0) return `${text}\n\n${line}`;
  const head = text.slice(0, at).replace(/\s+$/, '');
  return `${head}\n\n${line}\n\n${text.slice(at)}`;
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

// 24 kHz to 16 kHz across chunks with the filter's history. speech.js to16k clamps at the buffer edges, which would put a click at
// every chunk seam, so this keeps FIR_HALF samples of context on both sides: an output sample is emitted only when its whole filter
// window is present, and the input is trimmed in multiples of 3 samples (3 in is 2 out) so the output phase never moves. Output
// equals the one-shot to16k of the whole stream. The last ~24 input samples (1 ms) wait for the next chunk, by design.
const FIR_HALF = 24; // mirrors speech.js FIR_HALF (not exported there); a test compares against one-shot to16k
export function makeDownsampler() {
  let buf = new Uint8Array(0), base = 0, next = 0; // base: stream index of buf[0] (a multiple of 3); next: first unemitted output in buf
  return pcm => {
    const whole = pcm.length - (pcm.length % 2);
    buf = concat(buf, whole === pcm.length ? pcm : pcm.subarray(0, whole));
    const n = buf.length >> 1, out = to16k(buf), m = out.length >> 1;
    let k = next;
    while (k < m && ((3 * k) >> 1) + FIR_HALF <= n - 1) k++;
    const emitted = out.slice(next * 2, k * 2);
    const drop = Math.floor(Math.max(0, ((3 * k) >> 1) - (FIR_HALF - 1)) / 3) * 3;
    buf = buf.slice(drop * 2); base += drop; next = k - (drop * 2) / 3;
    return emitted;
  };
}

export function createEngine(kind, env, h = {}) {
  requireSandbox(h);
  const entry = Object.hasOwn(ENGINES, kind) ? ENGINES[kind] : null;
  if (!entry) throw new ProviderError('not_allowed', 'this engine kind is not on the sandbox allowlist');
  const { spec } = entry, gemini = kind === 'gemini-live', live = kind === 'openai-live';
  const model = h.model ?? spec.models[0];
  const custom = h.customModel === true && typeof model === 'string' && CUSTOM_MODEL.test(model);
  if (!spec.models.includes(model) && !custom) throw new ProviderError('not_allowed', 'this model is not on the sandbox allowlist');
  const ownPrefix = gemini ? /^google:/ : /^openai:/; // only this engine's own prefix: openai:Zephyr is not a Gemini voice
  const voice = String(h.voice ?? spec.defaultVoice).replace(ownPrefix, '');
  if (!spec.voices.includes(voice)) throw new ProviderError('not_allowed', 'this voice is not on the sandbox allowlist');
  const backend = live ? h.backend ?? OPENAI_LIVE.defaultBackend : null;
  if (live && !OPENAI_LIVE.backends.includes(backend)) throw new ProviderError('not_allowed', 'this delegation model is not on the sandbox allowlist');
  if (typeof h.instructions !== 'string' || !h.instructions.trim()) throw new ProviderError('bad_request', 'instructions (the talker policy) are required');
  const given = typeof h.key === 'string' ? h.key.trim() : '';
  const key = given || (!live && typeof env?.[spec.secret] === 'string' ? env[spec.secret].trim() : '');
  if (!key) throw new NotConfigured(spec.secret);

  const language = langOf(h.language);
  // The language sentence goes before the SERVER RULES block: the rules stay last on purpose.
  const instructions = withLanguage(h.instructions, language);
  const connect = h.connect || ((u, hd) => connectWebSocket(u, hd, { env })), maxMs = h.maxSessionMs ?? spec.maxSessionMs;
  const onAudio = safe(h.onAudio), onTranscript = safe(h.onTranscript), onInterrupt = safe(h.onInterrupt), onError = safe(h.onError), onClose = safe(h.onClose);

  let sock = null, ready = false, closed = false, startPromise = null, resolveStart = null, limitTimer = null, handshakeTimer = null;
  const timer = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; };
  const fail = code => onError({ code });
  let sendFailed = false; // a dead socket reports network once, not once per audio frame
  const send = obj => { try { sock.send(JSON.stringify(obj)); } catch { if (!sendFailed) { sendFailed = true; fail('network'); } } };
  // A provider error before the session is ready is fatal (a rejected session.update or setup); after that it is reported only.
  const providerError = code => { fail(code); if (!ready) finish('error'); };
  const finish = (reason, closeSocket = true) => {
    if (closed) return;
    const wasReady = ready;
    closed = true; ready = false;
    clearTimeout(limitTimer); clearTimeout(handshakeTimer);
    if (closeSocket && sock) { if (reason === 'client' && wasReady) proto.bye?.(); try { sock.close(1000, reason); } catch { /* already closed */ } }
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
  let itemId = null, dropping = false, truncated = false, sentUpdate = false, speaking = false;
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
          break; // not ready yet: the provider may still reject the update
        case E.updated: if (sentUpdate) markReady(); break;
        case E.responseCreated: dropping = false; itemId = null; truncated = false; speaking = false; break;
        case E.audioDelta: {
          if (!ready || dropping || typeof m.delta !== 'string') break;
          if (m.item_id !== itemId) { itemId = m.item_id ?? null; truncated = false; }
          let bytes; try { bytes = b64decode(m.delta); } catch { fail('bad_response'); break; }
          if (bytes.length >= 2) { speaking = true; onAudio(bytes.length % 2 ? bytes.subarray(0, bytes.length - 1) : bytes); }
          break;
        }
        case E.speechStarted: dropping = true; if (speaking) { speaking = false; onInterrupt(); } break; // only while assistant audio is playing or pending
        case E.userDone: onTranscript({ role: 'user', text: String(m.transcript ?? ''), final: true }); break;
        case E.userDelta: onTranscript({ role: 'user', text: String(m.delta ?? ''), final: false }); break;
        case E.textDelta: onTranscript({ role: 'assistant', text: String(m.delta ?? ''), final: false }); break;
        case E.textDone: onTranscript({ role: 'assistant', text: String(m.transcript ?? ''), final: true }); break;
        case E.error: providerError(openaiCode(m.error?.code)); break;
        default: break; // rate_limits.updated and the rest are not needed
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
  const down = makeDownsampler();
  let said = { user: '', assistant: '' };
  const flush = roles => { for (const role of roles) if (said[role]) { onTranscript({ role, text: said[role], final: true }); said[role] = ''; } };
  const gem = {
    // The key travels in the x-goog-api-key upgrade header, never the URL (wrangler observability logs URLs). UNVERIFIED against
    // live: check that the Live endpoint accepts the header before the first live run (decision doc, ATL-74).
    url: GEMINI.url, headers: { 'x-goog-api-key': key },
    onOpen() {
      send({ setup: { model: 'models/' + model, generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } },
        systemInstruction: { parts: [{ text: instructions }] }, inputAudioTranscription: {}, outputAudioTranscription: {} } });
    },
    message(m) {
      if (m.setupComplete !== undefined) { markReady(); return; }
      if (m.error) { providerError(geminiCode(m.error)); return; }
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
      const out = down(pcm);
      if (!out.length) return;
      send({ realtimeInput: { audio: { data: b64encode(out), mimeType: `audio/pcm;rate=${GEMINI.inRate}` } } });
    },
    interrupt() {}, // Gemini has no truncate: the server cuts the turn and the host drops its queue
  };
  // ---- OpenAI GPT-Live --------------------------------------------------------------------------------------------------------
  const L = OPENAI_LIVE.ev;
  const gptLive = {
    url: OPENAI_LIVE.url, headers: { Authorization: 'Bearer ' + key },
    onOpen() {
      send({ type: L.start, session: { model, instructions, audio: { format: { type: 'audio/pcm', rate: 24000 }, output: { voice } },
        delegation: { type: 'responses', responses: { model: backend, tool_choice: 'none' } } } });
    },
    message(m) {
      switch (m.type) {
        case L.started: markReady(); break;
        case L.audioDelta: {
          if (!ready || typeof m.delta !== 'string' || !m.delta) break;
          let bytes; try { bytes = b64decode(m.delta); } catch { fail('bad_response'); break; }
          if (bytes.length >= 2) onAudio(bytes.length % 2 ? bytes.subarray(0, bytes.length - 1) : bytes);
          break;
        }
        case L.userDelta: onTranscript({ role: 'user', text: String(m.delta ?? ''), final: false }); break;
        case L.textDelta: onTranscript({ role: 'assistant', text: String(m.delta ?? ''), final: false }); break;
        case L.error: fail(openaiCode(m.error?.code)); finish('error'); break; // any GPT-Live error ends the session
        case L.closed: finish('server_closed'); break;
        default: break;
      }
    },
    audio(pcm) { send({ type: L.append, audio: b64encode(pcm) }); },
    interrupt() {}, // UNVERIFIED: no client truncate is documented; the provider handles barge-in itself
    bye() { send({ type: L.close }); }, // a client close of a ready session says goodbye first
  };
  const proto = live ? gptLive : gemini ? gem : openai;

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
      // The handshake timer covers the connect itself: a connect that never settles must not hang start().
      handshakeTimer = setTimeout(() => { if (!ready) { fail('timeout'); finish('error'); } }, h.handshakeMs ?? HANDSHAKE_MS); // referenced on purpose: it must fire even when nothing else is pending
      (async () => {
        try { sock = await connect(proto.url, proto.headers); }
        catch (e) { if (!closed) { fail(e instanceof ProviderError && e.code === 'auth' ? 'auth' : 'network'); finish('error', false); } return; }
        if (closed) { try { sock.close(1000, 'client'); } catch { /* ignore */ } return; }
        sock.addEventListener('message', onFrame);
        sock.addEventListener('error', () => { if (!closed) { fail('network'); finish('error'); } });
        sock.addEventListener('close', () => {
          if (closed) return;
          if (!ready) fail('handshake_failed');
          finish('server_closed', false);
        });
        try { sock.accept?.(); } catch { fail('network'); finish('error'); return; } // listeners first, then accept
        proto.onOpen();
      })();
      return startPromise;
    },
    sendAudio(pcm) { if (ready && !closed && pcm?.length) proto.audio(pcm); },
    interrupt(playedMs) { if (ready && !closed) proto.interrupt(playedMs); },
    close() { finish('client'); },
  };
}
