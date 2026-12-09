// ATL-74: OpenAI and Google voice and hearing adapters for the existing pipeline (admin sandbox only). No network and no key:
// every test uses a fake fetch or a fake env.AI. The adapters match the app.js contract: synthesize (text, signal) -> 24 kHz
// 16-bit mono PCM bytes; transcribe (pcm 24 kHz, signal, language?) -> {text, language?}.
import test from 'node:test';
import assert from 'node:assert/strict';
import { wav } from '../src/speech.js';
import {
  NotConfigured, ProviderError, b64encode, b64decode, wavDecode, resample, errorCodeFor, providerTTS, providerSTT,
} from '../src/voice-providers.js';

const KEY = 'sk-test-SECRET-1234567890';
const pcmOf = (n, f = i => Math.round(8000 * Math.sin(i / 7))) => { const b = new Uint8Array(n * 2), v = new DataView(b.buffer); for (let i = 0; i < n; i++) v.setInt16(i * 2, f(i), true); return b; };
const samples = b => { const v = new DataView(b.buffer, b.byteOffset, b.length); return Array.from({ length: b.length >> 1 }, (_, i) => v.getInt16(i * 2, true)); };
const reply = (body, { status = 200, type = 'application/octet-stream' } = {}) => new Response(body, { status, headers: { 'content-type': type } });
const fakeFetch = (...answers) => { const calls = []; const f = async (url, init = {}) => { calls.push({ url: String(url), init }); const a = answers.length > 1 ? answers.shift() : answers[0]; if (a instanceof Error) throw a; return typeof a === 'function' ? a(url, init) : a.clone?.() ?? a; }; f.calls = calls; return f; };
const rejects = (p, code, cls) => assert.rejects(p, e => { assert.equal(e.code, code); if (cls) assert.ok(e instanceof cls); return true; });

test('base64 round trip without Buffer, including large input', () => {
  const bytes = pcmOf(100000);
  assert.deepEqual(b64decode(b64encode(bytes)), bytes);
  assert.equal(b64encode(new Uint8Array([1, 2, 3, 4])), 'AQIDBA==');
  assert.deepEqual(b64decode('AQIDBA=='), new Uint8Array([1, 2, 3, 4]));
  assert.equal(b64encode(new Uint8Array(0)), '');
});

test('wav decode: header, odd chunks before data, stereo downmix, streaming size, refuses non-16-bit', () => {
  const pcm = pcmOf(480);
  const d = wavDecode(wav(pcm, 24000));
  assert.deepEqual([d.rate, d.channels], [24000, 1]);
  assert.deepEqual(d.pcm, pcm);
  // A LIST chunk (odd length, padded) between fmt and data.
  const base = wav(pcm, 16000), list = new Uint8Array([...new TextEncoder().encode('LIST'), 3, 0, 0, 0, 65, 66, 67, 0]);
  const withList = new Uint8Array([...base.subarray(0, 36), ...list, ...base.subarray(36)]);
  assert.deepEqual(wavDecode(withList).pcm, pcm);
  assert.equal(wavDecode(withList).rate, 16000);
  // Data size field larger than the bytes present (a streamed WAV): take what is there.
  const open = base.slice(); new DataView(open.buffer).setUint32(40, 0xFFFFFFFF, true);
  assert.deepEqual(wavDecode(open).pcm, pcm);
  // Stereo: average of channels.
  const st = new Uint8Array(8), sv = new DataView(st.buffer); [100, 300, -50, 50].forEach((x, i) => sv.setInt16(i * 2, x, true));
  const sw = wav(st, 24000); new DataView(sw.buffer).setUint16(22, 2, true);
  assert.deepEqual(samples(wavDecode(sw).pcm), [200, 0]);
  const eight = wav(pcm, 24000); new DataView(eight.buffer).setUint16(34, 8, true);
  assert.throws(() => wavDecode(eight), e => e.code === 'bad_audio');
  assert.throws(() => wavDecode(new Uint8Array(10)), e => e.code === 'bad_audio');
});

test('resample: identity, 24k to 16k and 16k to 24k keep length ratio and a low tone', () => {
  const x = pcmOf(2400);
  assert.equal(resample(x, 24000, 24000), x);
  const down = resample(x, 24000, 16000), up = resample(down, 16000, 24000);
  assert.equal(down.length, 3200);
  assert.ok(Math.abs(up.length - x.length) <= 4);
  const a = samples(x), b = samples(up);
  const err = Math.max(...b.slice(10, 2300).map((v, i) => Math.abs(v - a[i + 10])));
  assert.ok(err < 600, 'round trip error ' + err);
  assert.equal(resample(new Uint8Array(0), 24000, 16000).length, 0);
});

test('error codes come from the status and never from the body', () => {
  assert.equal(errorCodeFor(401), 'auth'); assert.equal(errorCodeFor(403), 'auth');
  assert.equal(errorCodeFor(429), 'rate_limited'); assert.equal(errorCodeFor(400), 'bad_request');
  assert.equal(errorCodeFor(410), 'gone'); assert.equal(errorCodeFor(503), 'provider_unavailable'); assert.equal(errorCodeFor(302), 'provider_error');
});

test('a missing key is a not_configured error at construction, before any call', async () => {
  const f = fakeFetch(reply(pcmOf(10)));
  for (const make of [
    () => providerTTS({}, { sandbox: true, provider: 'openai', model: 'gpt-4o-mini-tts', voice: 'marin', fetch: f }),
    () => providerTTS({}, { sandbox: true, provider: 'google', model: 'gemini-3.8-flash-tts', voice: 'Puck', fetch: f }),
    () => providerTTS({}, { sandbox: true, provider: 'workers-ai-google', model: 'google/gemini-3.8-flash-tts', voice: 'Puck', fetch: f }),
    () => providerSTT({ OPENAI_API_KEY: '  ' }, { sandbox: true, provider: 'openai', model: 'gpt-transcribe', fetch: f }),
    () => providerSTT({}, { sandbox: true, provider: 'google', model: 'gemini-3.5-transcribe', fetch: f }),
  ]) assert.throws(make, e => e instanceof NotConfigured && e.code === 'not_configured' && e.blocked === 'BLOCKED_EXTERNAL' && !/sk-|key=/.test(e.message));
  assert.equal(f.calls.length, 0);
});

test('only allowlisted provider, model and voice are accepted', () => {
  const env = { OPENAI_API_KEY: KEY, GEMINI_API_KEY: KEY, AI: {} };
  for (const bad of [
    { sandbox: true, provider: 'openai', model: 'gpt-4o-mini-tts', voice: 'zeus' }, { sandbox: true, provider: 'openai', model: 'tts-1', voice: 'marin' },
    { sandbox: true, provider: 'elevenlabs', model: 'x', voice: 'y' }, { sandbox: true, provider: 'google', model: 'gemini-3.8-flash-tts', voice: 'marin' },
    { sandbox: true, provider: 'workers-ai-google', model: '@cf/deepgram/aura-2-en', voice: 'Puck' },
  ]) assert.throws(() => providerTTS(env, bad), e => e.code === 'not_allowed', JSON.stringify(bad));
  assert.throws(() => providerSTT(env, { sandbox: true, provider: 'openai', model: 'whisper-1' }), e => e.code === 'not_allowed');
});

test('OpenAI TTS: request shape, PCM out, odd byte trimmed, key only in the header', async () => {
  const out = pcmOf(1000), f = fakeFetch(reply(new Uint8Array([...out, 9])));
  const synth = providerTTS({ OPENAI_API_KEY: KEY }, { sandbox: true, provider: 'openai', model: 'gpt-4o-mini-tts', voice: 'marin', instructions: 'Calm and warm.', fetch: f });
  const pcm = await synth('Hello there', new AbortController().signal);
  assert.deepEqual(pcm, out);
  const c = f.calls[0];
  assert.equal(c.url, 'https://api.openai.com/v1/audio/speech');
  assert.equal(c.init.method, 'POST'); assert.equal(c.init.redirect, 'manual');
  assert.equal(c.init.headers.Authorization, 'Bearer ' + KEY);
  assert.deepEqual(JSON.parse(c.init.body), { model: 'gpt-4o-mini-tts', input: 'Hello there', voice: 'marin', instructions: 'Calm and warm.', response_format: 'pcm' });
  assert.ok(!c.url.includes(KEY));
});

test('OpenAI TTS: omits instructions when none, empty body and HTTP errors map to codes with no leak', async () => {
  const f = fakeFetch(reply(pcmOf(10)));
  await providerTTS({ OPENAI_API_KEY: KEY }, { sandbox: true, provider: 'openai', model: 'gpt-4o-mini-tts', voice: 'cedar', fetch: f })('x');
  assert.ok(!('instructions' in JSON.parse(f.calls[0].init.body)));
  const mk = fetch => providerTTS({ OPENAI_API_KEY: KEY }, { sandbox: true, provider: 'openai', model: 'gpt-4o-mini-tts', voice: 'cedar', fetch });
  await rejects(mk(fakeFetch(reply(new Uint8Array(0))))('x'), 'empty_audio', ProviderError);
  for (const [status, code] of [[401, 'auth'], [429, 'rate_limited'], [500, 'provider_unavailable'], [410, 'gone']]) {
    await assert.rejects(mk(fakeFetch(reply(`{"error":"bad key ${KEY} for secret"}`, { status })))('x'), e => {
      assert.equal(e.code, code); assert.ok(e instanceof ProviderError);
      assert.ok(!(e.message + JSON.stringify(e) + String(e.cause ?? '')).includes(KEY) && !/secret|bad key/.test(e.message + JSON.stringify(e)));
      return true;
    });
  }
  // A network error whose message carries the URL and key is replaced by a fixed one.
  await assert.rejects(mk(fakeFetch(new TypeError(`fetch failed https://api.openai.com/?k=${KEY}`)))('x'), e => e.code === 'network' && !e.message.includes(KEY) && !e.message.includes('openai.com'));
});

test('OpenAI TTS: an aborted signal rejects with AbortError and a hung provider is released', async () => {
  const ctl = new AbortController();
  const hung = fakeFetch((url, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('x'), { name: 'AbortError' })))));
  const synth = providerTTS({ OPENAI_API_KEY: KEY }, { sandbox: true, provider: 'openai', model: 'gpt-4o-mini-tts', voice: 'marin', fetch: hung });
  const p = synth('x', ctl.signal); ctl.abort();
  await assert.rejects(p, e => e.name === 'AbortError');
  await assert.rejects(synth('x', AbortSignal.abort()), e => e.name === 'AbortError');
});

test('Workers AI Google TTS: base64 WAV at another rate is decoded and resampled to 24 kHz mono', async () => {
  const src = pcmOf(1600), calls = [];
  const env = { AI: { run: async (model, input) => { calls.push([model, input]); return { audio: b64encode(wav(src, 16000)) }; } } };
  const pcm = await providerTTS(env, { sandbox: true, provider: 'workers-ai-google', model: 'google/gemini-3.8-flash-tts', voice: 'Puck' })('Bonjour');
  assert.deepEqual(calls, [['google/gemini-3.8-flash-tts', { text: 'Bonjour', voice: 'Puck' }]]);
  assert.ok(Math.abs(pcm.length - 4800) <= 4 && pcm.length % 2 === 0);
});

test('Workers AI Google TTS: a 24 kHz WAV passes through, a URL result is refused (SSRF), raw bytes and missing audio are handled', async () => {
  const src = pcmOf(500);
  const run = r => ({ AI: { run: async () => r } });
  const mk = (env, f) => providerTTS(env, { sandbox: true, provider: 'workers-ai-google', model: 'google/gemini-3.8-flash-lite-tts', voice: 'Kore', fetch: f });
  assert.deepEqual(await mk(run({ audio: b64encode(wav(src, 24000)) }))('x'), src);
  // B4: whatever host env.AI.run names is never fetched until the real host is known.
  for (const url of ['https://example.com/a.wav', 'http://example.com/a.wav', 'HTTPS://169.254.169.254/latest', 'https://localhost/x']) {
    const f = fakeFetch(reply(wav(src, 24000)));
    await rejects(mk(run({ audio: url }), f)('x'), 'bad_response');
    assert.equal(f.calls.length, 0, 'no fetch for ' + url);
  }
  assert.deepEqual(await mk(run(wav(src, 24000)))('x'), src); // a WAV Uint8Array
  await rejects(mk(run({}))('x'), 'empty_audio');
  await rejects(mk(run(null))('x'), 'empty_audio');
  await assert.rejects(mk({ AI: { run: async () => { throw new Error('internal detail xyz'); } } })('x'), e => e.code === 'provider_error' && !/xyz/.test(e.message));
});

test('Google direct TTS: header key (not URL), UNVERIFIED request shape isolated, PCM out', async () => {
  const out = pcmOf(800), f = fakeFetch(reply(out, { type: 'audio/l16;rate=24000' }));
  const pcm = await providerTTS({ GEMINI_API_KEY: KEY }, { sandbox: true, provider: 'google', model: 'gemini-3.8-flash-tts', voice: 'Zephyr', fetch: f })('Hi');
  assert.deepEqual(pcm, out);
  const c = f.calls[0];
  assert.equal(c.url, 'https://generativelanguage.googleapis.com/v1beta/interactions');
  assert.equal(c.init.headers['x-goog-api-key'], KEY); assert.ok(!c.url.includes(KEY));
  const body = JSON.parse(c.init.body);
  assert.equal(body.model, 'gemini-3.8-flash-tts'); assert.equal(body.stream, true);
  assert.ok(JSON.stringify(body).includes('Zephyr') && JSON.stringify(body).includes('Hi'));
  // A JSON body with base64 audio is also accepted.
  const j = fakeFetch(reply(JSON.stringify({ audio: b64encode(out) }), { type: 'application/json' }));
  assert.deepEqual(await providerTTS({ GEMINI_API_KEY: KEY }, { sandbox: true, provider: 'google', model: 'gemini-3.8-flash-tts', voice: 'Zephyr', fetch: j })('Hi'), out);
  await rejects(providerTTS({ GEMINI_API_KEY: KEY }, { sandbox: true, provider: 'google', model: 'gemini-3.8-flash-tts', voice: 'Puck', fetch: fakeFetch(reply('x', { status: 403 })) })('Hi'), 'auth');
});

test('OpenAI STT: multipart WAV at 24 kHz, key in header, {text} out, language passed when given', async () => {
  const pcm = pcmOf(2400), f = fakeFetch(reply(JSON.stringify({ text: ' hello world ' }), { type: 'application/json' }));
  const stt = providerSTT({ OPENAI_API_KEY: KEY }, { sandbox: true, provider: 'openai', model: 'gpt-transcribe', fetch: f });
  assert.deepEqual(await stt(pcm, undefined, 'en'), { text: 'hello world' });
  const c = f.calls[0];
  assert.equal(c.url, 'https://api.openai.com/v1/audio/transcriptions');
  assert.equal(c.init.headers.Authorization, 'Bearer ' + KEY);
  assert.ok(!('Content-Type' in c.init.headers), 'fetch sets the multipart boundary itself');
  const fd = c.init.body;
  assert.ok(fd instanceof FormData);
  assert.equal(fd.get('model'), 'gpt-transcribe'); assert.equal(fd.get('languages'), 'en');
  const file = fd.get('file');
  assert.deepEqual(wavDecode(new Uint8Array(await file.arrayBuffer())).pcm, pcm);
  assert.equal(wavDecode(new Uint8Array(await file.arrayBuffer())).rate, 24000);
  await stt(pcm);
  assert.equal(f.calls[1].init.body.get('languages'), null);
});

test('OpenAI STT: bad reply or HTTP error is a typed error without the body', async () => {
  const mk = f => providerSTT({ OPENAI_API_KEY: KEY }, { sandbox: true, provider: 'openai', model: 'gpt-transcribe', fetch: f });
  await rejects(mk(fakeFetch(reply('not json')))(pcmOf(100)), 'bad_response');
  await rejects(mk(fakeFetch(reply('{"nope":1}', { type: 'application/json' })))(pcmOf(100)), 'bad_response');
  await assert.rejects(mk(fakeFetch(reply(`your transcript ${KEY}`, { status: 500 })))(pcmOf(100)), e => e.code === 'provider_unavailable' && !e.message.includes(KEY));
  assert.deepEqual(await mk(fakeFetch(reply('{"text":""}', { type: 'application/json' })))(pcmOf(100)), { text: '' });
});

test('Google STT: 16 kHz WAV inline, header key, text from the first candidate (UNVERIFIED shape)', async () => {
  const pcm = pcmOf(2400);
  const f = fakeFetch(reply(JSON.stringify({ candidates: [{ content: { parts: [{ text: ' good morning ' }] } }] }), { type: 'application/json' }));
  const stt = providerSTT({ GEMINI_API_KEY: KEY }, { sandbox: true, provider: 'google', model: 'gemini-3.5-transcribe', fetch: f });
  assert.deepEqual(await stt(pcm, undefined, 'fr'), { text: 'good morning' });
  const c = f.calls[0];
  assert.equal(c.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-transcribe:generateContent');
  assert.equal(c.init.headers['x-goog-api-key'], KEY); assert.ok(!c.url.includes(KEY));
  const body = JSON.parse(c.init.body), parts = body.contents[0].parts;
  const inline = parts.find(p => p.inline_data).inline_data;
  assert.equal(inline.mime_type, 'audio/wav');
  const d = wavDecode(b64decode(inline.data));
  assert.equal(d.rate, 16000); assert.ok(Math.abs(d.pcm.length - 3200) <= 8);
  assert.ok(parts.some(p => /fr/.test(p.text || '')));
  await rejects(providerSTT({ GEMINI_API_KEY: KEY }, { sandbox: true, provider: 'google', model: 'gemini-3.5-transcribe', fetch: fakeFetch(reply('{}', { type: 'application/json' })) })(pcm), 'bad_response');
  await rejects(providerSTT({ GEMINI_API_KEY: KEY }, { sandbox: true, provider: 'google', model: 'gemini-3.5-transcribe', fetch: fakeFetch(reply('x', { status: 429 })) })(pcm), 'rate_limited');
});

// ---- independent review fixes ---------------------------------------------------------------------------------------------------
const MB = 1024 * 1024;
// A streaming body that yields `chunks` chunks of 1 MiB and records how many were pulled and whether it was cancelled.
const bigBody = (chunks, { contentLength, type = 'application/octet-stream', status = 200 } = {}) => {
  const st = { pulled: 0, cancelled: false };
  const stream = new ReadableStream({ pull(c) { if (st.pulled >= chunks) return c.close(); st.pulled++; c.enqueue(new Uint8Array(MB)); }, cancel() { st.cancelled = true; } }, { highWaterMark: 0 });
  const headers = { 'content-type': type, ...(contentLength ? { 'content-length': String(contentLength) } : {}) };
  return { res: new Response(stream, { status, headers }), st };
};
const oaiTTS = f => providerTTS({ OPENAI_API_KEY: KEY }, { sandbox: true, provider: 'openai', model: 'gpt-4o-mini-tts', voice: 'marin', fetch: f });

test('B5: an oversized body is refused by content-length before any read, and cancelled at the cap when there is no content-length', async () => {
  const a = bigBody(40, { contentLength: 40 * MB });
  await rejects(oaiTTS(fakeFetch(() => a.res))('x'), 'too_large');
  assert.ok(a.st.pulled <= 1 && a.st.cancelled, `content-length path read ${a.st.pulled} chunks, cancelled ${a.st.cancelled}`);
  const b = bigBody(60);
  await rejects(oaiTTS(fakeFetch(() => b.res))('x'), 'too_large');
  assert.ok(b.st.pulled <= 22 && b.st.cancelled, `no content-length: pulled ${b.st.pulled} (cap 20), cancelled ${b.st.cancelled}`);
  const ok = bigBody(2); // under the cap still works
  assert.equal((await oaiTTS(fakeFetch(() => ok.res))('x')).length, 2 * MB);
});

test('B5: the same cap on the Google body, and a small cap on every transcript reply', async () => {
  const g = bigBody(60, { type: 'audio/l16;rate=24000' });
  await rejects(providerTTS({ GEMINI_API_KEY: KEY }, { sandbox: true, provider: 'google', model: 'gemini-3.8-flash-tts', voice: 'Puck', fetch: fakeFetch(() => g.res) })('x'), 'too_large');
  assert.ok(g.st.pulled <= 22 && g.st.cancelled);
  const gj = bigBody(60, { type: 'application/json' });
  await rejects(providerTTS({ GEMINI_API_KEY: KEY }, { sandbox: true, provider: 'google', model: 'gemini-3.8-flash-tts', voice: 'Puck', fetch: fakeFetch(() => gj.res) })('x'), 'too_large');
  assert.ok(gj.st.pulled <= 32 && gj.st.cancelled, 'JSON audio is capped at base64 size, not read whole: pulled ' + gj.st.pulled);
  const o = bigBody(3, { type: 'application/json' });
  await rejects(providerSTT({ OPENAI_API_KEY: KEY }, { sandbox: true, provider: 'openai', model: 'gpt-transcribe', fetch: fakeFetch(() => o.res) })(pcmOf(100)), 'too_large');
  assert.ok(o.st.pulled <= 2 && o.st.cancelled, 'transcript reply capped: pulled ' + o.st.pulled);
  const t = bigBody(3, { contentLength: 3 * MB, type: 'application/json' });
  await rejects(providerSTT({ GEMINI_API_KEY: KEY }, { sandbox: true, provider: 'google', model: 'gemini-3.5-transcribe', fetch: fakeFetch(() => t.res) })(pcmOf(100)), 'too_large');
  assert.ok(t.st.pulled <= 1);
});

test('B5: a base64 string from env.AI.run over the cap is refused before it is decoded', async () => {
  const mk = audio => providerTTS({ AI: { run: async () => ({ audio }) } }, { sandbox: true, provider: 'workers-ai-google', model: 'google/gemini-3.8-flash-tts', voice: 'Puck' })('x');
  await rejects(mk('A'.repeat(28 * MB + 16)), 'too_large');
  await rejects(mk(new Uint8Array(21 * MB)), 'too_large');
  assert.equal((await mk(b64encode(pcmOf(100)))).length, 200);
});

test('B6: Google direct TTS accepts audio/* or JSON only; an event stream or text is bad_response', async () => {
  const mk = f => providerTTS({ GEMINI_API_KEY: KEY }, { sandbox: true, provider: 'google', model: 'gemini-3.8-flash-tts', voice: 'Puck', fetch: f });
  for (const type of ['text/event-stream', 'text/plain', 'text/html', 'application/octet-stream', '']) {
    const r = new Response(pcmOf(100), type ? { headers: { 'content-type': type } } : {});
    r.headers.delete('content-type');
    if (type) r.headers.set('content-type', type);
    await rejects(mk(fakeFetch(() => r))('x'), 'bad_response');
  }
  const wavRes = new Response(wav(pcmOf(100), 24000), { headers: { 'content-type': 'audio/wav' } });
  assert.deepEqual(await mk(fakeFetch(() => wavRes))('x'), pcmOf(100));
});

test('wav and audio decoding: a truncated chunk is a typed bad_audio, never a RangeError', async () => {
  const hdr = new TextEncoder().encode('RIFF\0\0\0\0WAVELIST');
  const trunc = new Uint8Array(44); trunc.set(hdr); new DataView(trunc.buffer).setUint32(16, 16, true);
  trunc.set(new TextEncoder().encode('fmt '), 36); new DataView(trunc.buffer).setUint32(40, 16, true); // fmt body would start at 44 = the end
  assert.throws(() => wavDecode(trunc), e => e instanceof ProviderError && e.code === 'bad_audio');
  const run = a => ({ AI: { run: async () => ({ audio: a }) } });
  await rejects(providerTTS(run(trunc), { sandbox: true, provider: 'workers-ai-google', model: 'google/gemini-3.8-flash-tts', voice: 'Puck' })('x'), 'bad_audio');
  const shortFmt = wav(pcmOf(50), 24000); shortFmt.set(new TextEncoder().encode('data'), 12); // first chunk renamed: no fmt before data
  await rejects(providerTTS(run(b64encode(shortFmt)), { sandbox: true, provider: 'workers-ai-google', model: 'google/gemini-3.8-flash-tts', voice: 'Puck' })('x'), 'bad_audio');
});

test('B7: providerTTS and providerSTT need {sandbox: true}: a typed sandbox_only error, before any key or allowlist check', () => {
  const env = { OPENAI_API_KEY: KEY, GEMINI_API_KEY: KEY, AI: { run() {} } };
  for (const bad of [{}, { sandbox: false }, { sandbox: 'true' }, { sandbox: 1 }]) {
    assert.throws(() => providerTTS(env, { provider: 'openai', model: 'gpt-4o-mini-tts', voice: 'marin', ...bad }), e => e instanceof ProviderError && e.code === 'sandbox_only' && !e.message.includes(KEY));
    assert.throws(() => providerSTT(env, { provider: 'openai', model: 'gpt-transcribe', ...bad }), e => e.code === 'sandbox_only');
  }
  assert.throws(() => providerTTS({}, { provider: 'openai', model: 'gpt-4o-mini-tts', voice: 'marin' }), e => e.code === 'sandbox_only');
  assert.throws(() => providerTTS(env), e => e.code === 'sandbox_only');
  assert.throws(() => providerSTT(env), e => e.code === 'sandbox_only');
});
