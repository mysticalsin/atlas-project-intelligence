// ATL-74: OpenAI and Google voice (text to speech) and hearing (speech to text) adapters for the existing pipeline.
// ADMIN STUDIO SANDBOX ONLY (Tony, 2026-12-09): OpenAI and Google are not approved processors, so nothing here is wired into a
// consultant session. Contract, as in app.js workersAI: synthesize(text, signal) -> Uint8Array of 24 kHz mono 16-bit PCM;
// transcribe(pcm24k, signal, language?) -> {text}. Keys are Worker secrets by NAME (OPENAI_API_KEY, GEMINI_API_KEY); a missing key
// is a typed not_configured error (BLOCKED_EXTERNAL) raised before anything is sent. Errors carry a code and a fixed message,
// never a response body, a URL or a key. Facts and UNVERIFIED marks: handoff/decisions/ATL-74-openai-google-voices.md.
import { wav, to16k } from './speech.js';
import { PROVIDER_VOICES, PROVIDER_TTS_MODELS, HEARING_ALLOWLIST } from './interaction.js';

export class ProviderError extends Error {
  constructor(code, message) { super(message || 'voice provider error: ' + code); this.name = 'ProviderError'; this.code = code; }
}
export class NotConfigured extends ProviderError {
  constructor(secret) { super('not_configured', `${secret} is not set`); this.name = 'NotConfigured'; this.blocked = 'BLOCKED_EXTERNAL'; this.secret = secret; }
}

const TIMEOUT_MS = 15000, MAX_AUDIO = 20 * 1024 * 1024, RATE = 24000;
const MAX_B64 = Math.ceil(MAX_AUDIO / 3) * 4 + 4;  // the longest base64 text that can hold MAX_AUDIO bytes
const MAX_JSON_AUDIO = MAX_B64 + 4096;               // a JSON reply that carries base64 audio
const MAX_TEXT = 256 * 1024;                          // a transcript reply

// Every entry point needs {sandbox: true}: OpenAI and Google are not approved processors, so a wiring mistake (the consultant
// session path calling these) must fail loudly instead of sending a consultant's voice to them.
export function requireSandbox(opts) {
  if (opts?.sandbox !== true) throw new ProviderError('sandbox_only', 'this provider runs in the admin sandbox only');
}

export function errorCodeFor(status) {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limited';
  if (status === 410) return 'gone';
  if (status >= 500) return 'provider_unavailable';
  if (status >= 400) return 'bad_request';
  return 'provider_error';
}

// ---- helpers (no Buffer: Workers) -----------------------------------------------------------------------------------------
export function b64encode(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
export function b64decode(text) { return Uint8Array.from(atob(text), c => c.charCodeAt(0)); }

// A 16-bit PCM WAV to mono samples. Chunks are walked (a LIST chunk may precede data); a data size past the end of the bytes
// (a streamed WAV) is clamped. Stereo and more are averaged to mono.
export function wavDecode(bytes) {
  const bad = why => new ProviderError('bad_audio', 'unreadable audio: ' + why);
  if (!(bytes instanceof Uint8Array) || bytes.length < 44) throw bad('too short');
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.length), tag = o => String.fromCharCode(...bytes.subarray(o, o + 4));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw bad('not a WAV');
  let fmt = null, off = 12;
  while (off + 8 <= bytes.length) {
    const id = tag(off), size = v.getUint32(off + 4, true), body = off + 8;
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > bytes.length) throw bad('truncated fmt chunk');
      fmt = { format: v.getUint16(body, true), channels: v.getUint16(body + 2, true), rate: v.getUint32(body + 4, true), bits: v.getUint16(body + 14, true) };
    } else if (id === 'data') {
      if (!fmt || fmt.format !== 1 || fmt.bits !== 16 || !fmt.channels || !fmt.rate) throw bad('only 16-bit PCM');
      const end = Math.min(bytes.length, body + size), frame = 2 * fmt.channels, n = Math.floor((end - body) / frame);
      const out = new Uint8Array(n * 2), ov = new DataView(out.buffer);
      for (let i = 0; i < n; i++) {
        let sum = 0; for (let c = 0; c < fmt.channels; c++) sum += v.getInt16(body + i * frame + c * 2, true);
        ov.setInt16(i * 2, Math.round(sum / fmt.channels), true);
      }
      return { pcm: out, rate: fmt.rate, channels: fmt.channels };
    }
    off = body + size + (size & 1);
  }
  throw bad('no data');
}

// Linear resampling of 16-bit mono PCM. 24 kHz to 16 kHz uses the pipeline's own filtered converter (speech.js to16k).
export function resample(pcm, from, to) {
  if (from === to) return pcm;
  if (from === 24000 && to === 16000) return to16k(pcm);
  const n = pcm.length >> 1;
  if (!n) return new Uint8Array(0);
  const src = new DataView(pcm.buffer, pcm.byteOffset, n * 2), m = Math.floor(n * to / from), out = new Uint8Array(m * 2), dst = new DataView(out.buffer);
  for (let i = 0; i < m; i++) {
    const pos = i * from / to, a = Math.floor(pos), b = Math.min(n - 1, a + 1), f = pos - a;
    dst.setInt16(i * 2, Math.round(src.getInt16(Math.min(a, n - 1) * 2, true) * (1 - f) + src.getInt16(b * 2, true) * f), true);
  }
  return out;
}

// Whatever audio a provider returned (WAV or raw 24 kHz PCM) as 24 kHz mono 16-bit PCM with an even length.
function toPcm24k(bytes) {
  if (!bytes || !bytes.length) throw new ProviderError('empty_audio');
  try {
    const isWav = bytes.length >= 12 && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF';
    let pcm = bytes;
    if (isWav) { const d = wavDecode(bytes); pcm = resample(d.pcm, d.rate, RATE); }
    if (pcm.length % 2) pcm = pcm.subarray(0, pcm.length - 1);
    if (!pcm.length) throw new ProviderError('empty_audio');
    return pcm;
  } catch (e) { throw e instanceof ProviderError ? e : new ProviderError('bad_audio'); } // never a RangeError from a malformed file
}

// ATL-130: `given` is a key the caller already resolved (ai-keys.js providerKey: the admin vault key, else this same env secret).
// A non-empty string is used as is; otherwise the Worker secret by name. Every entry point runs requireSandbox before this.
export function keyOf(env, name, given) {
  if (typeof given === 'string' && given.trim()) return given.trim();
  const k = env?.[name];
  if (typeof k !== 'string' || !k.trim()) throw new NotConfigured(name);
  return k.trim();
}
const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
function anySignal(signals) {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(signals);
  const ctl = new AbortController();
  for (const s of signals) { if (s.aborted) { ctl.abort(); break; } s.addEventListener('abort', () => ctl.abort(), { once: true }); }
  return ctl.signal;
}
// Settle at once when the caller's signal aborts, even if the provider call never settles.
function raceAbort(work, signal) {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const stop = () => { work.catch(() => {}); reject(abortError()); };
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(v => { signal.removeEventListener('abort', stop); resolve(v); }, e => { signal.removeEventListener('abort', stop); reject(e); });
  });
}
// One provider request. Redirects are not followed. Failures become a coded ProviderError with a fixed message.
async function send(fetcher, url, init, signal) {
  if (signal?.aborted) throw abortError();
  const timeout = AbortSignal.timeout(TIMEOUT_MS), sig = anySignal(signal ? [signal, timeout] : [timeout]);
  let r;
  try { r = await raceAbort(fetcher(url, { ...init, redirect: 'manual', signal: sig }), signal); }
  catch (e) {
    if (signal?.aborted || e?.name === 'AbortError' && !timeout.aborted) throw abortError();
    throw new ProviderError(timeout.aborted ? 'timeout' : 'network');
  }
  if (!r.ok) { try { r.body?.cancel().catch(() => {}); } catch { /* the body is never read */ } throw new ProviderError(errorCodeFor(r.status)); }
  return r;
}
const dropBody = r => { try { r.body?.cancel().catch(() => {}); } catch { /* nothing to cancel */ } };
// Read a body without trusting it: refuse on a declared length over the cap before reading, then count bytes as they arrive and
// cancel the stream at the cap, so an oversized body is never held whole.
async function bytesOf(r, cap = MAX_AUDIO) {
  const declared = Number(r.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > cap) { dropBody(r); throw new ProviderError('too_large'); }
  if (!r.body || typeof r.body.getReader !== 'function') {
    const buf = new Uint8Array(await r.arrayBuffer());
    if (buf.length > cap) throw new ProviderError('too_large');
    return buf;
  }
  const reader = r.body.getReader(), chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > cap) { try { await reader.cancel(); } catch { /* already closed */ } throw new ProviderError('too_large'); }
    chunks.push(value);
  }
  const out = new Uint8Array(total); let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}
const textOf = async (r, cap = MAX_TEXT) => new TextDecoder().decode(await bytesOf(r, cap));
const checkB64 = a => { if (a.length > MAX_B64) throw new ProviderError('too_large'); };
const langOf = l => (typeof l === 'string' && /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(l) ? l : undefined);

// ---- text to speech ---------------------------------------------------------------------------------------------------------
async function openaiSpeech(fetcher, key, { model, voice, instructions }, text, signal) {
  const body = { model, input: text, voice, ...(instructions ? { instructions } : {}), response_format: 'pcm' };
  const r = await send(fetcher, 'https://api.openai.com/v1/audio/speech', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, signal);
  return toPcm24k(await bytesOf(r)); // pcm is 24 kHz s16le with no header
}

// UNVERIFIED request shape (only the endpoint, header, model and stream:true are from the docs). One function so a fix is one edit.
async function googleSpeech(fetcher, key, { model, voice }, text, signal) {
  const body = { model, input: text, stream: true, response_modalities: ['audio'], generation_config: { speech_config: { voice_config: { prebuilt_voice_config: { voice_name: voice } } } } };
  const r = await send(fetcher, 'https://generativelanguage.googleapis.com/v1beta/interactions', { method: 'POST', headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, signal);
  const type = r.headers.get('content-type') || '';
  if (/json/i.test(type)) {
    let j; try { j = JSON.parse(await textOf(r, MAX_JSON_AUDIO)); } catch (e) { if (e instanceof ProviderError) throw e; throw new ProviderError('bad_response'); }
    const a = j?.audio ?? j?.data;
    if (typeof a !== 'string') throw new ProviderError('bad_response');
    checkB64(a);
    try { return toPcm24k(b64decode(a)); } catch (e) { throw e instanceof ProviderError ? e : new ProviderError('bad_audio'); }
  }
  if (!/^audio\//i.test(type)) { dropBody(r); throw new ProviderError('bad_response'); } // an event stream or text is not PCM
  return toPcm24k(await bytesOf(r)); // audio/l16 at 24 kHz, taken as little-endian samples (UNVERIFIED)
}

// env.AI.run('google/gemini-3.8-flash-tts', {text, voice}) returns {audio}: docs say base64 WAV in one place and a URL in another.
// Only the base64 or bytes form is accepted; the URL form is refused (bad_response) until the real host is known.
async function workersAiSpeech(env, { model, voice }, text, signal) {
  let out;
  try { out = await raceAbort(Promise.resolve(env.AI.run(model, { text, voice })), signal); }
  catch (e) { if (signal?.aborted || e?.name === 'AbortError') throw abortError(); throw new ProviderError('provider_error'); }
  let a = out?.audio ?? out;
  if (a instanceof ArrayBuffer) a = new Uint8Array(a);
  let bytes;
  if (typeof a === 'string') {
    // A URL result is refused (B4): fetching whatever host the binding names is an SSRF surface until the real host is known.
    if (/^[a-z][a-z0-9+.-]*:/i.test(a)) throw new ProviderError('bad_response');
    checkB64(a);
    try { bytes = b64decode(a); } catch { throw new ProviderError('bad_audio'); }
  } else if (a instanceof Uint8Array) { if (a.length > MAX_AUDIO) throw new ProviderError('too_large'); bytes = a; }
  else throw new ProviderError('empty_audio');
  return toPcm24k(bytes);
}

function notAllowed(what) { return new ProviderError('not_allowed', `${what} is not on the sandbox allowlist`); }

// providerTTS(env, {provider, model, voice, instructions?, fetch?}) -> async (text, signal) => Uint8Array PCM16 24 kHz mono.
// `instructions` is used by OpenAI only (the Google adapters ignore it: a style prompt there would be read aloud).
export function providerTTS(env, opts = {}) {
  requireSandbox(opts);
  const { provider, model, voice, instructions, key: given, fetch: fetcher = globalThis.fetch } = opts;
  if (!PROVIDER_VOICES.some(v => v.provider === provider && v.voice === voice)) throw notAllowed('this provider voice');
  if (!PROVIDER_TTS_MODELS[provider]?.includes(model)) throw notAllowed('this model');
  const o = { model, voice, instructions };
  if (provider === 'openai') { const key = keyOf(env, 'OPENAI_API_KEY', given); return (text, signal) => openaiSpeech(fetcher, key, o, text, signal); }
  if (provider === 'google') { const key = keyOf(env, 'GEMINI_API_KEY', given); return (text, signal) => googleSpeech(fetcher, key, o, text, signal); }
  if (!env?.AI || typeof env.AI.run !== 'function') throw new NotConfigured('AI'); // workers-ai-google: Cloudflare billing, no key
  return (text, signal) => workersAiSpeech(env, o, text, signal);
}

// ---- speech to text ---------------------------------------------------------------------------------------------------------
async function openaiTranscribe(fetcher, key, { model }, pcm, signal, language) {
  const fd = new FormData();
  fd.append('model', model);
  fd.append('file', new Blob([wav(pcm, RATE)], { type: 'audio/wav' }), 'audio.wav');
  if (language) fd.append('languages', language);
  const r = await send(fetcher, 'https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: fd }, signal);
  let j; try { j = JSON.parse(await textOf(r)); } catch (e) { if (e instanceof ProviderError) throw e; throw new ProviderError('bad_response'); }
  if (typeof j?.text !== 'string') throw new ProviderError('bad_response');
  return { text: j.text.trim() };
}

// UNVERIFIED shape: generateContent with an inline 16 kHz WAV and a transcription instruction. One function so a fix is one edit.
async function googleTranscribe(fetcher, key, { model }, pcm, signal, language) {
  const prompt = 'Transcribe this audio verbatim. Reply with the transcript only, no commentary.' + (language ? ` The language code is ${language}.` : '');
  const body = { contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: 'audio/wav', data: b64encode(wav(resample(pcm, RATE, 16000), 16000)) } }] }] };
  const r = await send(fetcher, `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, { method: 'POST', headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, signal);
  let j; try { j = JSON.parse(await textOf(r)); } catch (e) { if (e instanceof ProviderError) throw e; throw new ProviderError('bad_response'); }
  const parts = j?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) throw new ProviderError('bad_response');
  return { text: parts.map(p => (typeof p?.text === 'string' ? p.text : '')).join('').trim() };
}

// providerSTT(env, {provider, model, fetch?}) -> async (pcm24k, signal, language?) => {text}. Neither provider reports a language here.
export function providerSTT(env, opts = {}) {
  requireSandbox(opts);
  const { provider, model, key: given, fetch: fetcher = globalThis.fetch } = opts;
  if (!HEARING_ALLOWLIST.some(h => h.provider === provider && h.model === model)) throw notAllowed('this hearing model');
  const o = { model };
  if (provider === 'openai') { const key = keyOf(env, 'OPENAI_API_KEY', given); return (pcm, signal, language) => openaiTranscribe(fetcher, key, o, pcm, signal, langOf(language)); }
  const key = keyOf(env, 'GEMINI_API_KEY', given);
  return (pcm, signal, language) => googleTranscribe(fetcher, key, o, pcm, signal, langOf(language));
}
