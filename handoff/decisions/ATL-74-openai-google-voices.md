# ATL-74 and ATL-75: OpenAI and Google voices, hearing and speech-to-speech engines (admin sandbox only)

Decided by Tony on 2026-12-09. Status: adapters and engine modules built and tested with fake fetch and fake sockets. **No real provider was called; no key exists in this build.** Every live capability below is `BLOCKED_EXTERNAL` until a Worker secret is set and a person runs it.

## Decision

1. Test OpenAI's latest and Google's voice models in two steps. Step 1 (ATL-74): swap the voice and the hearing inside Atlas's own pipeline (Atlas keeps the talker, the ledger and the evidence analyst). Step 2 (ATL-75): whole speech-to-speech engines.
2. **Admin studio sandbox only.** A provider voice, hearing model or engine can never be published to consultants. OpenAI and Google are new data processors without sign-off. The code enforces it: `interaction.js` marks every entry `sandbox_only: true` and `validate(config, {forPublish: true})` rejects a provider voice. `docs/privacy/PROCESSORS.md` lists both as "sandbox test only, not approved for consultant data".
3. Keys are Worker secrets by name: `OPENAI_API_KEY`, `GEMINI_API_KEY`. A missing key is a typed `not_configured` error (`blocked: 'BLOCKED_EXTERNAL'`) raised before anything is sent. It is never a fake success. Workers AI Google voices need no key (Cloudflare billing, binding `env.AI`).
4. Wiring into `Session` and the sandbox run path is a follow-up after ATL-68. Nothing here is imported by `app.js`, `session.js` or `worker.js`.

## Files

- `deploy/cloudflare-edge/src/voice-providers.js`: `providerTTS`, `providerSTT`, `wavDecode`, `resample`, `b64encode`/`b64decode` (no Buffer), `NotConfigured`, `ProviderError`, `errorCodeFor`.
- `deploy/cloudflare-edge/src/s2s-engines.js`: `createEngine(kind, env, handlers)` for `openai-realtime` and `gemini-live`.
- `deploy/cloudflare-edge/src/interaction.js`: `PROVIDER_VOICES`, `PROVIDER_TTS_MODELS`, `HEARING_ALLOWLIST`; provider voice ids are `<provider>:<voice>` (for example `openai:marin`, `workers-ai-google:Puck`, `google:Zephyr`).

## Error contract

Codes: `not_configured`, `not_allowed`, `auth` (401, 403), `rate_limited` (429), `gone` (410), `bad_request` (other 4xx), `provider_unavailable` (5xx), `provider_error`, `network`, `timeout`, `bad_audio`, `bad_response`, `empty_audio`, `too_large`. The code comes from the HTTP status, never from the response body. Messages are fixed text: no body, no URL and no key. Redirects are not followed. Audio replies are capped at 20 MiB. A provider voice, model or hearing model that is not on the allowlist is `not_allowed`.

## Provider facts (research 2026-12-09, from the official docs)

Marked **UNVERIFIED** where the request or event shape could not be read offline in this build. Every UNVERIFIED shape is isolated in one function or one constant table.

### OpenAI

- TTS: `POST https://api.openai.com/v1/audio/speech` with `{model: 'gpt-4o-mini-tts', input, voice, instructions, response_format: 'pcm'}` returns streamed 24 kHz signed 16-bit little-endian PCM with no header. Voices: marin, cedar, alloy, ash, ballad, coral, echo, fable, nova, onyx, sage, shimmer, verse. **`gpt-4o-mini-tts` is deprecated and shuts down on 2027-01-06**; the replacement is `gpt-realtime-2.1-mini` through Realtime. Source: https://developers.openai.com/api/docs/guides/text-to-speech
- STT: `POST https://api.openai.com/v1/audio/transcriptions`, multipart `{model: 'gpt-transcribe', file (wav), languages?}` returns `{text}`. Realtime transcription model: `gpt-live-transcribe`. Source: https://developers.openai.com/api/docs/guides/speech-to-text. UNVERIFIED: the exact name of the language field (`languages` as briefed; the classic field is `language`).
- Realtime: `wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1` (or `gpt-realtime-2.1-mini`), header `Authorization: Bearer`. First event `session.created`. The session is ready only on `session.updated` after the client's `session.update` (an `error` before that is fatal). Client sends `session.update` `{type: 'realtime', instructions, output_modalities: ['audio'], audio: {input: {format: {type: 'audio/pcm', rate: 24000}, turn_detection: {type: 'semantic_vad'}, transcription: {model: 'gpt-live-transcribe'}}, output: {format: {type: 'audio/pcm', rate: 24000}, voice}}}`. Audio in: `input_audio_buffer.append {audio: base64}`. Audio out: `response.output_audio.delta {delta: base64}`. On `input_audio_buffer.speech_started` the client stops playback and sends `conversation.item.truncate {item_id, content_index: 0, audio_end_ms}`. Transcripts: `conversation.item.input_audio_transcription.completed`, `response.output_audio_transcript.delta`. Sessions last at most 60 minutes. The voice cannot change after the first audio. EU endpoint `wss://eu.api.openai.com` needs an EU project, which we do not have. **UNVERIFIED:** all event names and the `session.update` shape (isolated in the `OPENAI` table in `s2s-engines.js`).
- GPT-Live `gpt-live-1.1` (built in ATL-130, pages read 2026-12-10): `wss://api.openai.com/v1/live/sessions`, no query string, header `Authorization: Bearer`. First client event `session.start` with `session.model`, `instructions`, `audio.format {type: 'audio/pcm', rate: 24000}`, `audio.output.voice` and `delegation {type: 'responses', responses: {model, tool_choice: 'none'}}`. Ready on `session.started`. In: `session.input_audio.append {audio: base64}`. Out: `session.output_audio.delta {delta}`, `session.input_transcript.delta`, `session.output_transcript.delta`. `error` and `session.closed` end the session; a client close sends `session.close`. UNVERIFIED: the voice list (default `marin`), the delegation backend names (`gpt-6-luna` default, `gpt-6-sol`, `gpt-5.6-luna`), the `delta` field names and barge-in handling. All live in the `OPENAI_LIVE` table.

### Google

- Gemini TTS through the Workers AI binding: `env.AI.run('google/gemini-3.8-flash-tts', {text, voice})` (also `google/gemini-3.8-flash-lite-tts`). Voices: Puck, Kore, Zephyr, Charon, Aoede, Fenrir, Leda, Orus. The result is `{audio}`, which the docs describe inconsistently as a base64 WAV or a URL; the adapter handles base64 and a raw byte array, decodes the WAV header and resamples to 24 kHz mono. **A URL result is refused (`bad_response`), not fetched:** fetching whatever host the binding names is an SSRF surface until the real host is known. When it is, add that host to a fixed allowlist and re-enable the fetch. **UNVERIFIED:** which form production returns.
- Gemini TTS direct: `POST https://generativelanguage.googleapis.com/v1beta/interactions`, header `x-goog-api-key`, model `gemini-3.8-flash-tts`, `stream: true`, audio/l16 at 24 kHz mono. **UNVERIFIED:** the body field names beyond model, input and stream, whether the stream is raw bytes or JSON events, and the byte order of audio/l16 (taken as little-endian, as Gemini returns it elsewhere). Isolated in `googleSpeech`.
- Google STT: Live API model `models/gemini-3.5-transcribe-live` over the BidiGenerateContent WebSocket (16 kHz PCM). For Atlas's per-utterance pipeline the adapter uses `gemini-3.5-transcribe` through `generateContent` with an inline 16 kHz WAV. **UNVERIFIED:** the REST request and response shape. Isolated in `googleTranscribe`.
- Gemini Live: `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=<key>`. First message `{setup: {model: 'models/gemini-4-live', generationConfig: {responseModalities: ['AUDIO'], speechConfig: {voiceConfig: {prebuiltVoiceConfig: {voiceName}}}}, systemInstruction: {parts: [{text}]}, inputAudioTranscription: {}, outputAudioTranscription: {}}}`, then wait for `setupComplete`. Audio in `{realtimeInput: {audio: {data: base64, mimeType: 'audio/pcm;rate=16000'}}}` (24 kHz resampled to 16 kHz). Audio out `serverContent.modelTurn.parts[].inlineData` (24 kHz PCM base64). `serverContent.interrupted` means drop queued audio; `turnComplete`; transcripts in `serverContent.inputTranscription` and `outputTranscription`. Also `gemini-3.8-live`. **UNVERIFIED:** field names, from the brief. Isolated in the `GEMINI` table. The key is sent as the `x-goog-api-key` header on the WebSocket upgrade and is NOT in the URL (wrangler observability logs URLs). **UNVERIFIED against live: check that the Live endpoint accepts the header before the first live run;** if it does not, the fallback is the `?key=` query, which then needs observability off for that Worker. The engine never logs the key and puts no URL in any error.
- **Data handling:** AI Studio has no EU residency. Only the paid tier does not train on inputs. Free-tier keys must never be used here.

## Costs (from the brief)

| Item | Price |
|---|---|
| `gpt-realtime-2.1` audio | 32 USD in, 64 USD out per 1M tokens |
| `gpt-realtime-2.1-mini` audio | 10 USD in, 20 USD out per 1M tokens |
| Gemini Live audio | 3 USD in, 12 USD out per 1M tokens |
| `gemini-3.8-flash-tts` | 9 USD per 1M audio output tokens, doubling from 2027-01-01 |
| `gpt-4o-mini-tts` | shuts down 2027-01-06 |

## Known limitations

- **Speech-to-speech mode takes the per-turn ledger and evidence tools out of the loop.** The provider's model talks directly, so Atlas cannot inject an analyst hint, the pace note or a ledger-driven next question between turns. The engine gets Atlas's assembled talker policy as its system prompt, and both engines expose input and output transcripts, so the ledger and the evidence analyst can run after the fact on the transcript. Treat any S2S comparison as a comparison of voice and feel, not of interview quality. The interview contract (one question, evidence first) rests on the prompt alone in this mode.
- Provider voices cannot speak every language Atlas supports; there is no automatic fallback (project rule).
- A voice cannot change after the first audio in OpenAI Realtime, so a language switch mid-session needs a new session.
- Sessions are capped at 60 minutes by the provider; the engine closes itself at 60 minutes (`session_limit`).

## Verification

Fake fetch and fake WebSocket only. See `deploy/cloudflare-edge/test/voice-providers.test.js`, `test/s2s-engines.test.js` and `test/interaction.test.js`. Provider verified: nothing. Next, after ATL-68: the sandbox run wiring, then one live smoke per provider with a real key held as a Worker secret, run by a person.

## ATL-75 engine notes

- Interface: `createEngine(kind, env, {instructions, voice, language, model, connect, maxSessionMs, onAudio, onTranscript, onInterrupt, onError, onClose})` returns `{start(), sendAudio(pcm24k), interrupt(playedMs), close()}`. `start()` resolves true when the provider is ready (OpenAI `session.created`, Gemini `setupComplete`) and false on any failure; it never rejects. Audio sent before that is dropped, not queued. Models: `gpt-realtime-2.1`, `gpt-realtime-2.1-mini`, `gemini-4-live`, `gemini-3.8-live`. Kind `openai-live` (GPT-Live, model `gpt-live-1.1`) is built (ATL-130); its key comes only from the caller's `key` option, while the two older kinds still fall back to their env secret. `customModel: true` admits a model id matching `CUSTOM_MODEL` (`^[a-z0-9][a-z0-9._:-]{1,80}$`) for the admin sandbox; voices stay allowlisted.
- `connect(url, headers)` is injected; the default `connectWebSocket` uses a Worker upgrade fetch and `accept()`. It is untested live.
- Interruption. OpenAI: `input_audio_buffer.speech_started` calls `onInterrupt()` and the engine drops further audio of that reply; the host stops playback and calls `interrupt(playedMs)`, which sends one `conversation.item.truncate` with the last reply's item id and the played milliseconds. Gemini: `serverContent.interrupted` calls `onInterrupt()` so the host drops its queue; Gemini has no truncate, so `interrupt()` sends nothing.
- The 24 kHz to 16 kHz conversion for Gemini carries the leftover samples between chunks (3 samples to 2), so none are lost; chunk edges use the clamped filter of `speech.js` `to16k`.
- A session closes itself after 60 minutes with reason `session_limit`. Close reasons: `client`, `session_limit`, `server_closed`, `error`. Error codes to the host: `auth`, `rate_limited`, `bad_request`, `provider_unavailable`, `provider_error`, `network`, `bad_response`, `handshake_failed`, `timeout`; never a provider message.
- `Session` wiring and the transcript hand-off to the ledger are follow-ups after ATL-68.
- ATL-130 admin showcase route: `src/ai-live.js` (`liveRoutes`, `isLiveRoute`). A signed, single-use, 60 s ticket bound to the admin subject, engine, model and voice (key derived from `CSRF_SECRET` with the label `ai-live-ticket-v1:`), then a WebSocket bridge with a 5 minute hard cap and a 60 s idle cap. Nothing is recorded; one metric line per session (engine, model, ms, end reason). Single use is per isolate unless a shared `consume` is passed. Tests: `test/openai-live.test.js`, `test/ai-live.test.js`. Provider verified: nothing.

## Independent review fixes (sandbox hardening)

- **Sandbox gate.** `providerTTS`, `providerSTT` and `createEngine` each require `{sandbox: true}` and throw a typed `sandbox_only` error otherwise (checked before the key and the allowlist), so the ATL-68 wiring cannot reach them from a consultant session by accident. The admin sandbox route must pass it explicitly.
- **Size caps.** Every provider body is refused on a `content-length` over the cap before any read, then read through a counting reader that cancels the stream at the cap (audio 20 MiB, JSON audio at the base64 size, transcript replies 256 KiB). A base64 string from `env.AI.run` is capped before it is decoded. Code `too_large`.
- **Google TTS content type.** Only `audio/*` (taken as PCM) or JSON with inline `audio` or `data` is accepted; an event stream, text or a missing type is `bad_response`. If the documented stream is server-sent events, that form needs its own parser (UNVERIFIED).
- **Truncated WAV.** A cut chunk is a typed `bad_audio`, never a RangeError.
- **Engine handshake.** The timer covers the connect itself, a socket `error` ends the session (`error`, once), a provider error before ready is fatal, a failing send reports `network` once, and a 401 or 403 on the upgrade is `auth`. `connectWebSocket` returns the socket un-accepted; the engine attaches its listeners and then calls `accept()`.
- **Interruption.** OpenAI `speech_started` calls `onInterrupt` only while assistant audio is playing or pending.
- **Prompt order.** The language sentence is placed before the SERVER RULES block; the rules stay last.
- **Gemini 16 kHz input** keeps the filter's history across chunks (output equals the one-shot `to16k`); the last ~1 ms of input waits for the next chunk.
