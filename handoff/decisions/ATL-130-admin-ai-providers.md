# ATL-130: admin-managed AI provider keys, model choice and live voice showcase

Status: decided by Tony on 2026-12-10 ("add the latest OpenAI voice model ... in the admin portal ... add API keys so I can showcase and test different models ... or change the models that's running"). This note supersedes, for the admin sandbox only, the ATL-60 rule that a model ID is added only by a code change. It does not change the processor rule: OpenAI and Google stay "sandbox test only, not approved for consultant data" (docs/privacy/PROCESSORS.md) until a signed processor decision.

## Verified facts (OpenAI pages read 2026-12-10)

- Newest OpenAI voice model: GPT-Live-1.1, model ID `gpt-live-1.1` (developers.openai.com/api/docs/models/gpt-live-1.1). Separate protocol from Realtime: server WebSocket `wss://api.openai.com/v1/live/sessions`, no query string, header `Authorization: Bearer <key>`; first client event `session.start` with `session.model`, `session.instructions`, `session.audio.format {type:"audio/pcm", rate:24000}` (16000 allowed; fixed at start), `session.audio.output.voice`, `session.delegation` (`{type:"responses", responses:{model, tools, tool_choice}}` or `{type:"client"}`). Server events: `session.started`, `session.output_audio.delta` (base64 PCM), `session.input_transcript.delta`, `session.output_transcript.delta`, `session.closed`, `error`. Client events: `session.input_audio.append`, `session.close`, `session.instructions.append`. Price $0.05/min active; backend model billed separately; `store` defaults to false.
- Realtime models: `gpt-realtime-2.1`, `gpt-realtime-2.1-mini` at `wss://api.openai.com/v1/realtime?model=...` (already in s2s-engines.js).
- UNVERIFIED: the backend model names for delegation (guides mention `gpt-6-luna`, `gpt-6-sol`, `gpt-5.6-luna`; they disagree); the full voice ID list (live-conversations lists pearl, quartz, ripple, halo, vesper, willow, stone, gleam, meridian, bossa, tempo, beacon, delta, cinder, ...; default said to be `marin`); turn detection settings; a documented key-check endpoint for Live (`GET /v1/models` is the standard OpenAI models list, used as the key test, marked UNVERIFIED for Live entitlement).

## Scope of this round

1. Key vault (server): admin enters a provider API key; stored encrypted; never returned.
2. Admin UI: an "AI providers" admin tab (keys, status, test, models) and a Studio "Try live" panel that talks to a chosen engine/model/voice.
3. Live showcase (server): GPT-Live-1.1 engine implemented; admin-only sandbox WebSocket route that bridges the browser to `openai-live`, `openai` (Realtime 2.1/mini) or `gemini` engines.
4. Not in this round, designed below: publishing an external engine to consultant interviews.

## 1. Key vault contract

- Providers: `openai`, `google`. (ElevenLabs stays an env secret: it is the production route already.)
- Secret: `AI_KEYS_SECRET` (Worker secret, at least 32 characters). Missing: vault status `BLOCKED_EXTERNAL`, needs `['AI_KEYS_SECRET']`; env keys (`OPENAI_API_KEY`, `GEMINI_API_KEY`) still work.
- Crypto: AES-GCM 256 via WebCrypto. Key = HKDF-SHA256(ikm = AI_KEYS_SECRET, salt = "atlas-ai-keys-v1", info = "provider:" + id). 12-byte random IV per write. AAD = `${tenant}|${provider}`. Stored: base64url ciphertext and IV, `last4` (last 4 chars of the key), `set_by` (pseudonymous subject key, same HMAC as audit), `set_at`, `tested_at`, `test_ok`, `test_code`.
- Where: the operator tenant's library store (the same operator-only rule as restore/migration, ATL-112). Table `ai_keys (tenant TEXT, provider TEXT, ct TEXT, iv TEXT, last4 TEXT, set_by TEXT, set_at INTEGER, tested_at INTEGER, test_ok INTEGER, test_code TEXT, PRIMARY KEY (tenant, provider))`, registered in KNOWN_TABLES and the migration lists like other tables. Reached only through a system-role library word (`ai-keys`), never from a browser.
- Key validation on PUT: printable ASCII, 20 to 512 characters, no whitespace; `openai` must start with `sk-`. Otherwise 400 `bad_key` (the message never echoes the value).
- Resolution: `providerKey(env, provider, ctx)` (async) returns the admin vault key when set and decryptable, else the env secret, else null. It also returns which source it used. Decryption failure (secret rotated): treat as absent, log `AI_KEYS:DECRYPT_FAILED` (no value), status shows `source:'admin', usable:false`.
- Routes (Worker; admin role AND operator tenant; Origin + CSRF on writes; rate limit `ai-keys` 20 per hour per admin, `RL_AI_KEYS_HOUR`):
  - `GET /api/admin/ai/providers` returns `{ vault: { status, needs }, processorsApproved: [..], providers: [ { id, label, keySource: 'admin'|'env'|'none', last4, setAt, testedAt, testOk, testCode, engines: [ { id, label, models: [..], voices: [..], status: 'sandbox'|'approved' } ] } ] }`. Never any key material.
  - `PUT /api/admin/ai/providers/:id/key` body `{ key }` returns `{ ok: true, last4 }`.
  - `DELETE /api/admin/ai/providers/:id/key` returns `{ ok: true }` (env key, if any, becomes active again).
  - `POST /api/admin/ai/providers/:id/test` makes one cheap authenticated read (OpenAI `GET https://api.openai.com/v1/models`; Google `GET https://generativelanguage.googleapis.com/v1beta/models` with `x-goog-api-key`), 5 s timeout, no redirects, returns `{ ok, ms }` or `{ ok: false, code: 'auth'|'rate_limited'|'upstream'|'not_configured' }`, and records tested_at/test_ok.
  - Each set/delete/test writes a hash-chained library audit row (provider, action, last4 for set; never the key) and a security-log line without the key.
- `processorsApproved`: from `AI_PROCESSORS_APPROVED` (comma list, e.g. `openai`), set by the operator only after a signed processor decision. Shown in the UI; used only by the future publish gate (section 4).

## 2. Admin UI contract

- New admin tab `#admin/ai` labelled "AI providers", next to Integrations. Per provider card: key source and last4 ("Key set by an admin, ends ...7Q2f, 10 Dec"), Replace / Remove, Test connection with result, and a line "Sandbox only: not approved for consultant interviews" unless the provider is in `processorsApproved`. Key input is `type=password`, `autocomplete=off`, cleared after save, never stored in local storage, never put in the URL.
- Studio "Try live" panel (the existing disabled button in studio-ui.js becomes live when `/api/admin/ai/providers` shows at least one usable provider): choose engine (GPT-Live 1.1, Realtime 2.1, Realtime 2.1 mini, Gemini Live), voice, optional custom model ID (sandbox only, `^[a-z0-9][a-z0-9._:-]{1,80}$`), then Start / Stop. Shows live transcripts both sides and a timer (5 minute cap). The orb in the panel moves only from PCM actually played (project rule), silent otherwise. Banner: "Sandbox: audio goes to <provider>. Do not use real customer content."
- Plain JavaScript, existing admin styles, no framework; deep link `#admin/ai`; keyboard and reduced-motion behaviour like the other admin tabs.

## 3. Live showcase contract

- `POST /api/admin/ai/live/ticket` (admin + operator, Origin + CSRF, rate limit `ai-live` 10 per hour per admin, `RL_AI_LIVE_HOUR`) body `{ engine, model, voice }` validated against the engine allowlist, or a custom model ID matching the pattern. Returns `{ ticket, expiresIn: 60 }` (HMAC-signed, single use, bound to the admin subject, engine, model, voice; 60 s).
- `GET /api/admin/ai/live` WebSocket upgrade (integration round, 2026-12-10: the ticket moved out of the URL). The browser opens `new WebSocket(origin + '/api/admin/ai/live', ['atlas-live', 'ticket.' + ticket])`; the ticket is read from `Sec-WebSocket-Protocol`, a `ticket` query parameter is 400 `ticket_in_url`, and the 101 answers `Sec-WebSocket-Protocol: atlas-live`. Origin checked, ticket verified, then consumed fleet wide in the operator store (`ai-keys` word, `ticket-use`, table `ai_live_tickets`; store unreachable: 503 `unavailable`, fail closed). The Worker resolves the key with `providerKey`, opens the engine with `sandbox: true`, instructions = a sandbox notice followed by the published interview instructions (Studio config). Never records audio; transcripts are not stored; one `ai_live_session` security-log event records engine, model (allowlisted id or `custom`), duration, end reason (no content). The AI kill switch refuses both routes.
- Browser protocol: client sends binary PCM16 mono 24 kHz frames; text frames `{type:"stop"}`. Server sends binary PCM16 mono 24 kHz, and text frames `{type:"ready"}`, `{type:"transcript", who:"you"|"atlas", text, final}`, `{type:"interrupt"}` (the person started speaking: drop queued playback; Realtime and Gemini only, GPT-Live documents no such event), `{type:"end", reason}`, `{type:"error", code}`. Hard cap 5 minutes, idle cap 60 s. Full contract: `docs/INTEGRATIONS.md`.
- Engines: `openai-live` (GPT-Live-1.1; new, replaces the stub), `openai` (Realtime 2.1 and mini, existing), `gemini` (existing). For `openai-live` this round uses `delegation: { type: "responses", responses: { model: <allowlisted backend>, tool_choice: "none" } }` with no tools; backend default and allowlist in code, marked UNVERIFIED. Client delegation (ATLAS's own interviewer brain behind GPT-Live's voice) is the production design in section 4.

## 4. Not in this round: external engine in consultant interviews

Requires all of: provider listed in `AI_PROCESSORS_APPROVED` (signed processor decision, EU residency and retention reviewed); the Studio publish gate (evaluation, 3 clean sandbox runs, note); Session wiring so the engine replaces STT+talker+TTS while ATLAS keeps the interview contract (preferably GPT-Live client delegation so ATLAS's talker and analyst still decide every question); per-language routing with no automatic fallback; cost and latency measured (ATL-50).
