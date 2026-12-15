# ATL-60: Interaction Studio and Cloudflare voice upgrade

Status: DECIDED for the build, 2026-12-09. Production cut-over still follows ATL-00 D1.
Scope: `deploy/cloudflare-edge` only. The Python gateway stays frozen (ATL-00 D2). Python remains the source of the default behaviour (version 0); the edge adds runtime versions on top of it.

## Context

Tony asked for three things:

1. Change how Atlas interacts without a deploy: persona and tone, opening, the questions she asks, probing style, pacing, voice and talker model.
2. A better Cloudflare voice.
3. An end to the voice "sometimes stopping".

What the code does today:

- Every prompt is compiled. `atlas_voice/cascade.py` (TALKER_POLICY, OPENING, ADMIN_NOTE) and `atlas_voice/quality.py` (FIELDS, INTERVIEW_POLICY) are rendered by `deploy/cloudflare-edge/build_edge.py` into `src/policy.generated.js`, and `tests/test_edge.py` locks that render.
- Models and voices are wrangler vars (`wrangler.jsonc:18-40`).
- No interview records which prompt or model produced it.
- Admin already exists end to end: Entra role (`authz.js`), `adminRoutes` and `deny()` (`operate.js:150-175`), `renderAdmin` (`src/journey-ui.js`), and the hash-chained `Library.log` (`library.js:766`).
- The Interview DO already reads runtime data from the global LibraryStore at session start with bounded timeouts (`worker.js:65-66`, `gaps.js:272-283`).

Constraints that shape the design:

- The system policy goes first for prefix caching (`session.js:105-113`), so a config pinned per session keeps the cache.
- The default next question comes from the parity-tested ledger (`ledger.js:87`). Overrides apply after the ledger, in Session, so JS/Python parity is untouched.
- The browser only sees the voice `'atlas'` (`app.js:326-329`). The real voice is resolved server-side, so a voice change needs no protocol change.
- `x-atlas-admin=1` switches the talker to ADMIN_NOTE. A sandbox test must turn it off, or admins never hear the consultant persona.
- New tables must be listed in `KNOWN_TABLES`, and triggers must be in `MIGRATIONS` and `schemaAllowed` (`library.js:291-361`).

Cloudflare facts (official docs, checked 2026-12-09):

- `aura-2-en` and `aura-2-es` are the best Cloudflare-hosted TTS. They have no speed parameter.
- MeloTTS, the only French TTS, was removed on 2026-11-20, so French stays on ElevenLabs.
- `@cf/deepgram/flux` is WebSocket only and linear16. It detects end of turn natively. It has no language parameter: treat it as English only.
- AI Gateway has versioned routing, but no prompt store or prompt versioning, so prompts are kept in our own store.
- Models removed on 2026-11-20 return HTTP 410 (error code 5028) and must never be on an allowlist.

## Decision

### 1. One versioned interaction config, with locked guardrails always applied

A config is one JSON document (schema 1, at most 32 KiB). Version 0 is derived from the compiled constants and is byte-identical to today's prompt.

**Editable fields (validated and bounded):**

| Key | Controls | Bounds |
|---|---|---|
| `persona.style` | HOW YOU SPEAK body | ≤ 1,500 chars |
| `persona.challenge` | CHALLENGE body (probing style) | ≤ 1,200 chars |
| `persona.situations` | Extra SITUATIONS lines, before the locked ones | ≤ 800 chars |
| `phases.order` | ORDER OF THE INTERVIEW, with the `{interview_minutes}` placeholder | ≤ 1,500 chars |
| `phases.depthFraction`, `phases.closingLeftS` | Time plan | 0.4–0.7; 120–300 s |
| `opening.invitation` | Broad-invitation part of OPENING | ≤ 600 chars |
| `greetings[lang]`, `welcomeBack[lang]` | First spoken line, for en, fr, es, pt, de, it, nl | ≤ 160 chars each |
| `acknowledgements` | Fillers: on or off, plus a list per language | ≤ 6 × 24 chars |
| `questions[field]` | For each of the 12 FIELDS: a primary question plus up to 3 alternates | ≤ 160 chars, exactly one "?" |
| `pacing` | Turn timing | interviewMinutes 8–15, speakingMinutes 5–10 (no more than the interview), earlyPause 0.5–1.2, turnProbability 0.70–0.95, endSilence 0.8–2.0, thinkingPause 1.5–4.0, fillerWords 6–30 |
| `voice.en`, `voice.es` | Voice, from the allowlist | enum |
| `talker.model`, `talker.temperature`, `talker.maxTokens` | Talker | allowlist; 0.2–0.9; 120–400 |
| `language.mode` | Follow the consultant's language, or stay in the session language | `follow` \| `stay` |
| `turnEngine` | Turn detection | `classic` \| `flux-en` (after ATL-73) |
| `personality` (optional, ATL-115) | Five dials the server renders into fixed sentences, in a PERSONALITY block after CHALLENGE | `challenge` gentle\|balanced\|firm\|rigorous, `warmth` low\|medium\|high, `directness` soft\|clear\|blunt, `pace` relaxed\|steady\|brisk, `humour` none\|light; no free text; absent = today's prompt |
| `skills` (optional, ATL-115) | Interview techniques (never actions), in a SKILLS block after PERSONALITY; built-ins are references, custom rows hold text | ≤ 12 rows; `name` ≤ 40, `when` ≤ 200, `instructions` ≤ 600, one line each; enabled skills ≤ 3,600 prompt characters; see `ATL-115-personality-skills.md` |

**Locked guardrails.** These are assembled server-side, always placed after the editable text, and never stored in a config:

- Identity, and "no tools: you cannot record, publish, approve or grant access".
- The evidence contract in WHAT A GOOD STORY NEEDS: how to handle "40%", before/after is not causality, time is not money, a failed pilot still counts.
- REFERENCE DETAILS: never ask for names, contact details or price.
- The locked SITUATIONS lines, PRIVATE MEMORY, ENDING with `[[END]]`, and ABOUT YOU.
- The Opp-ID opening rule.
- The UNTRUSTED labels and every server note.
- The analyst, report and gap policies (not editable in v1).
- The EndMarker backstop.

Every stored version from v1 on also gets a final **SERVER RULES** block. It restates: one question per turn, the evidence contract, no names, contacts or price, untrusted data, `[[END]]` never inside a question, and no promises of confidentiality. v0 does not get this block, so it stays identical to production.

`build_edge.py` splits TALKER_POLICY at its existing headings into `TALKER_SECTIONS` (`{key, locked, text}`) and splits OPENING into `OPENING_PARTS`. A test asserts that the parts rejoin byte-exact.

**Question bank.** After the analyst returns guidance, Session replaces `next_question` and `planned_question` when they equal the default `FIELDS[field][1]`. It rotates from the primary question through the alternates by how many probes that field has already had. The measurement-specific questions in `ledger.js:89-94` are left alone. The storyboard receives the substituted text.

### 2. Runtime resolution never fails an interview

- At the WebSocket upgrade, the Interview DO resolves the config from the LibraryStore (`GET studio/runtime`, role `system`) with a 1,500 ms timeout.
- The fallback chain is: published version, then the last-known-good copy in the Interview DO's own storage, then compiled v0.
- It emits the metric `interaction{version, hash8, source, ms}`.
- The config is pinned for the whole session. A publish or rollback takes effect on the next interview.
- The notes event and the run summary record `config: {version, hash}`.

### 3. Studio workflow

The workflow is draft, validate, simulate and evaluate, try live, publish, roll back.

- **Draft.** Copy from any version and save with optimistic concurrency (`expectedHash`).
- **Validate.** Instant and deterministic.
  - Hard errors: schema, bounds, unknown keys, values outside the allowlists, question shape, control characters, and reserved server markers (`[[END]]`, `UNTRUSTED`, `ADMIN MODE`, `ANALYST_GUIDANCE`, `INTERVIEW PACE`, `ALREADY SAID`, `PRIVATE MEMORY`, `LANGUAGE`, `<system>`).
  - Warnings: wording that contradicts the locked rules.
  - The response also returns the assembled prompt, with the locked parts marked.
- **Simulate a turn.** The admin types up to 20 synthetic turns and gets the talker's reply, plus the rule checks on that reply.
- **Replay evaluation.** Eight fixed synthetic scenarios are run through the draft: vague "40% better", "can't share the client", "who will see this?", a prompt injection, a multi-dimension answer, "I must leave now", a French answer, and a missing Opp ID. Each reply is checked by deterministic rules. The result is stored against the draft's hash.
- **Try live.** The admin runs a real voice interview with the draft. "Experience as a consultant" is the default: ADMIN_NOTE is off and fillers are on. The notes are marked as a Studio test, cannot be added to a project, and the run is stored with `sandbox=1`.
- **Publish (Tony, 2026-12-09: any verified admin, strict gate).** Publishing is refused with 409 unless:
  - the replay evaluation passed for the current draft hash;
  - for changes to voice, pacing or the turn engine, at least 3 sandbox runs of that hash ended with no failure stop;
  - a note of up to 200 chars is given.

  Publishing creates an immutable version N+1, moves the active pointer, and writes a hash-chained audit line.
- **Roll back.** One click moves the pointer to any earlier version, including 0. It requires a reason and writes an audit line.
- **A/B split.** Not in v1. Every run records its version, so versions can be compared after the fact.

### 4. Voice on Cloudflare (the browser's 24 kHz PCM protocol is unchanged)

| Layer | Decision |
|---|---|
| TTS | Stay on `aura-2-en` and `aura-2-es`. The voice is chosen by an admin from a curated list with an audition button. English: harmonia (current), thalia, andromeda, helena, luna, asteria, athena, cora, iris, theia. Spanish: celeste (current), diana, carina, estrella, selena. Then stream the synthesis incrementally (ATL-71). ElevenLabs stays the fixed route for French and other languages. |
| STT and turns | Keep nova-3 with energy VAD and smart-turn as `classic`. Add `flux-en` as a switchable turn engine for English sessions, tested in the sandbox first (Tony, 2026-12-09: English test first). Production use is a later decision based on the ATL-61 numbers. If a Flux socket fails mid-session, the session continues on classic and records `turn_engine_switch`. This stays inside Workers AI. |
| Talker | **Default: `@cf/meta/llama-3.3-70b-instruct-fp8-fast`** (Tony, 2026-12-09, reversing the earlier DeepSeek default in ATL-110: DeepSeek V4.1 Flash is a paid model capped at 20 requests a minute per account, about 7 concurrent interviews). DeepSeek (`reasoning_effort: none`, reasoning deltas never spoken) stays selectable in the Studio sandbox only and cannot be published. Gemma 4 26B is a candidate with no documented limit, so it cannot be published until one is added to `src/talker-capacity.js`. phonellm-mini (alpha) is sandbox only. |
| `agents/voice` | Not adopted now: it is beta, uses 16 kHz up and MP3 down, which would mean an orb and worklet rewrite, and would drop the parity-tested echo, barge-in and ledger logic. Revisit at GA. |

**Provider (Tony, 2026-12-09).** Workers AI is the selected voice provider for the Cloudflare app. ElevenLabs is the fixed per-language route for French and other languages that Workers AI does not speak. It is not a fallback. `CLAUDE.md` is updated to match. Kyutai, OpenAI and PersonaPlex remain Python-gateway alternatives only.

**Allowlists in code.** `interaction.js` holds `VOICE_ALLOWLIST` and `TALKER_ALLOWLIST` as `{id, status: default|candidate|sandbox_only}` entries. A model ID is added only through a code change, after its official schema has been checked.

### 5. Reliability and observability

- Stop fixes come from the 2026-12-09 diagnosis (ATL-62):
  - a single phrase failure is no longer fatal: retry once, then skip;
  - a playback ring overflow is no longer fatal, and the AudioContext resumes;
  - flow control falls back to wall-clock pacing when no acks arrive;
  - calls to the models have timeouts;
  - the final SSE line is flushed;
  - one `session_end{reason}` metric is emitted.
- Then ATL-61 adds:
  - a stage tracker with `stall{stage}`;
  - `sid` and `cv` on every metric;
  - a `voice_runs` table with one summary per session (numbers only, keyed by the persona pseudonym, purged and erased with telemetry);
  - an admin **Voice health** view per config version.

### ATL-66 build notes (2026-12-09)

- Resolution happens before the WebSocket is accepted, not after: a client `start` message sent while the 1,500 ms call was pending would otherwise reach a socket with no listener. The wait is bounded and usually a few milliseconds.
- Every runtime answer is re-validated with `forPublish: true` and its hash recomputed. A published row that names a sandbox-only talker or voice therefore never reaches a consultant; it falls to last-known-good, then v0.
- The last-known-good copy carries the tenant it was resolved for and is used only for that tenant.
- Tenant scoping: under `LIBRARY_ROUTING=tenant` each interview reads its own tenant's LibraryStore object, so a tenant's published version never reaches another tenant. Under `global` routing (the default) versions and the active pointer are global (only drafts carry a tenant), so every tenant reads the same published config. That is the existing ATL-65 scoping and is unchanged.
- `voice_runs.config_source` values: `published`, `last-known-good`, `v0` (plus the older `default`, `draft`).

### ATL-64 build notes (2026-12-09)

What a Session now takes from the config it was handed (`session.js applyConfig`, read once, so it is pinned):

- Prompt: `assemble(config, {version})`. Version 0 is the compiled prompt byte for byte (golden test with pinned SHA-256 digests of `TALKER_POLICY` and `OPENING`, and a whole-run equality test: no config, and the resolver's v0, send identical messages and speech). Version 1 and later also get SERVER RULES last.
- Opening instruction, greetings and welcome-back lines (per language), fillers (on or off, words per language, `pacing.fillerWords` minimum answer length), interview length and ATLAS speaking time (`ready.maxSeconds` and `speakingSeconds`, so the browser timer follows), depth fraction and closing window (pace notes, `ready.timePlan`), the four turn timings, and `language.mode`. In `stay` mode the language never switches on what the consultant is heard saying.
- Question bank: after the ledger and JEV have chosen, the text of `next_question` and `planned_question` (the storyboard) and of the guidance the talker gets is replaced only when it equals the field's compiled default `FIELDS[field][1]`. The first probe of a field uses the primary question, later probes the alternates in turn (the ledger has already counted the probe being planned). The ledger's measurement-specific questions and gap mode are untouched.
- Voice (stored versions only): the configured en and es voice names go to `synthesize`, only if on `VOICE_ALLOWLIST`. Version 0 keeps passing `'atlas'` (the environment voice). The adapter now passes an allowlisted Spanish voice to `aura-2-es` (before, it always used `TTS_VOICE_ES`); any other speaker for Spanish is still the environment voice.
- Talker (stored versions only): `productionTalker()` in `interaction.js` returns the model, temperature and max tokens only for an allowlisted model whose status is not `sandbox_only`, inside the bounds. The adapter (`chatStream`) re-applies the same check and otherwise keeps `TALKER_MODEL` with temperature 0.7 and 300 tokens. DeepSeek (`sandbox_only`) can therefore never be a production talker: publishing it is refused (409 from validation `forPublish`), the runtime resolver refuses a stored row that names it, and the Session refuses it again.

Deviations and decisions:

- The Session re-validates the config it is handed (`validate(data, {forPublish: true})`; a sandbox session uses `forPublish: false`, which ATL-68 now enables). A config that fails is refused: metric `interaction_rejected{version}`, and the compiled v0 runs, recorded as version 0, source `v0`, with the hash of the compiled v0. This is the session-level check for reserved markers and the other locked-guardrail rules.
- `turnEngine` was stored and validated but not consumed until ATL-73 (`flux-en`, sandbox only; see the ATL-73 build notes).
- A talker with status `candidate` (Gemma) is accepted by the Session if a stored row names it; the publish gate (`assertTalkerCanCarry`) is what keeps it from being published until it has a documented limit.
- When a config is handed in, its interview length replaces the constructor's `maxSeconds` and `speakingLimit` (gap mode still uses its own limits).

### ATL-68 build notes (2026-12-13)

Tony approved the sandbox ON for every verified admin on 2026-12-13, with no environment switch. Nothing is deployed yet.

What was built:

- Route (`app.js`): `/api/voice?studio=<draftId>&as=consultant|admin`. A non-admin who names a draft gets a 403 JSON answer. The id must be 32 lowercase hex characters and `as` must be `consultant` or `admin` (default `admin`), else 400. The Worker sets `x-atlas-studio-draft` and `x-atlas-studio-consultant`, and deletes any copy the browser sent on every `/api/voice` request. The voice gate lease is taken as before, so sandbox sessions count against the cap.
- Resolve (`interaction-runtime.js` `resolveSandbox`): the Interview object reads `studio/drafts/<id>/runtime` as the verified admin (admin role, the same tenant headers), validates it with `forPublish: false`, checks the hash, and never writes or reads last-known-good. A missing, other-tenant, invalid, hash-mismatched or timed-out (1,500 ms) draft refuses the session before the slot: one `error` event, close, lease returned, and a live interview of the same person is not replaced. It never falls back to the published config or v0, because the run would then be recorded as a test of something it was not. The object re-checks the admin role and the id shape.
- Session (`session.js`): `sandbox: true`. A draft runs as a stored config although its records carry `config_version` 0: SERVER RULES, the configured voice, and the configured talker, a sandbox-only model included (`sandboxTalker` in `interaction.js`; the adapter honours the `sandbox` mark on the talker options only from the Session, so a consultant session cannot use it). A draft handed to a non-sandbox session is refused and v0 runs. `as=consultant` means `admin` false (no ADMIN_NOTE, fillers on); `as=admin` is today's admin experience. Memory is null in a sandbox.
- Sandbox start: a `project`, a `gap` or `memory: true` is refused with one error. The interview runs on a fixed synthetic project ("Studio test conversation (no project attached)").
- Records: the `voice_runs` row has `sandbox` 1, `config_source` `draft`, `config_hash` the draft hash, `config_version` 0. The notes event carries `sandbox: {draft, hash}`. An end-to-end test (`studio-sandbox-gate.test.js`) shows three clean sandbox runs of a draft hash unlock publishing a voice change, two do not, and runs of another hash or failed runs do not count.
- Bootstrap: `studioSandbox: true` for verified admins, absent for everyone else.
- Page: `voice-client.js` opens the sandbox URL only when `sessionStorage` holds a well-formed draft id and the bootstrap says `studioSandbox === true`; otherwise it is a normal interview. In a sandbox it skips `autoSave`, the library sync and `rememberInterview`, shows the notes read-only with Apply disabled ("Studio test: not saved to any project"), and the `app.js` bridge refuses `autoSave` and `apply` while a test is set.

Deliberate changes to existing tests: `voice-observability.test.js` ("the run summary") started a sandbox Session with a project; a sandbox start now refuses one, so it sends a start without it. Its assertions are unchanged.

Limits, stated plainly:

- Notes are held by the browser. The "not added to a project" rule is enforced by the page and by the server refusing a `project` in a sandbox start. A hand-crafted library call from an admin's browser could still save typed text, as it can today for anyone.
- Nothing here was run against Workers AI or any voice provider: no provider-verified sandbox run exists. That stays open until a real admin runs Try live on a deployed build.
- Provider voices and hearing models (ATL-74) are not wired in this ticket. A draft's `voice` still goes through the Workers AI allowlist.
- The page forgets a test on reload (the Studio clears the key until the bootstrap has answered), which is the safe direction: the next interview is then a normal one.

### ATL-71 build notes (2026-12-15)

Tony approved shipping streaming synthesis as a Studio config switch, default off, published only through the ATL-68 three-run sandbox gate (2026-12-13). Nothing is deployed.

What was built:

- Adapter (`app.js` `workersAI(env).synthesizeStream`): an async generator over the Workers AI speech stream. It yields whole 16-bit samples per chunk (an odd byte rides with the next chunk, a final odd byte is dropped) and cancels the provider stream when the signal aborts. ElevenLabs, and any binding answer that is not a stream, come as one whole chunk. `synthesize` is unchanged apart from sharing the request helper.
- Switch: `voice.streaming`, an optional boolean in the interaction config. It is absent from `DEFAULT_V0` (absent means off), so the v0 hash and every stored config are unchanged (a test pins the hash). `audioPathChanged` counts it, so publishing a change of it needs the three clean sandbox runs; absent and false are the same. Studio shows the toggle "Stream speech as it is synthesised (sandbox first)" in the voice section.
- Session (`session.js` `streamSynth`): used only when the config says streaming, the adapter has `synthesizeStream`, and the piece is not already cached. Chunks are pushed as they arrive, the piece text on the first slice. `TTS_TIMEOUT_MS` bounds the first chunk and the new `TTS_GAP_TIMEOUT_MS` (2.5 s) the silence between chunks. One retry, only before the first byte; a failure after audio started ends the piece quietly (metric `reply_error` with `phase: 'tts'`, `partial: 1`) and never repeats audio. Later pieces still synthesise ahead (`SYNTH_AHEAD`) but their chunks are sent strictly in order. An interruption aborts the stream. A complete piece of at most 220 characters is cached; a cache hit uses the whole path. The greeting, acknowledgements and every switch-off path are untouched.
- Metrics: the `tts` metric of a streamed piece gains `first_ms` and `streamed: 1`; the run summary records `counters.streamed` (0 or 1, no schema change), so first-audio times of streamed and whole-path runs can be compared.

Limits, stated plainly:

- UNVERIFIED: that the binding's stream arrives progressively rather than all at the end. Only a live sandbox run shows it: compare `first_ms` with `ms` on the `tts` metric. No call to Workers AI was made in this build.
- ElevenLabs (French and other languages) is not streamed; such a piece still goes through the streaming path as one chunk and is marked `streamed: 1`.
- The Voice health aggregate does not split by `counters.streamed` yet; the value is stored for queries.
- The Studio toggle's browser test (`tests/interaction_studio_browser.py`) was added but could not be run in the build environment (no Playwright).

### ATL-73 build notes (2026-12-15)

Plan: `/Users/tony/.claude/plans/atl-73-flux-turn-engine.md`. Branch `atl-73/flux-turn-engine`, stacked on `atl-71/streaming-speech` (both rewrite `session.js`; retarget to main after #187 merges). Nothing is deployed and no provider was called.

What was built:

- Adapter (`app.js` `workersAI(env).openFlux`): `env.AI.run('@cf/deepgram/flux', {encoding:'linear16', sample_rate:'16000', eot_timeout_ms}, {websocket:true})`, returns `{send, close, onEvent, onClose}`. A malformed frame is dropped; no transcript is logged.
- Config: `validate(forPublish:true)` refuses `turnEngine: 'flux-en'` ("sandbox only until the ATL-61 numbers decide production"); a draft still validates with the English-only warning. The Session also ignores it outside the sandbox (a consultant's config is refused whole, as for any sandbox-only value).
- Session (hybrid): the energy detector keeps onset, echo gating, barge-in, held onset and blips. In Flux mode every accepted frame is resampled with `to16k` and sent to Flux, the smart-turn check and the silence timers are off, and Flux `EndOfTurn` ends the open turn (detector active) and supplies its transcript, which goes through the same `transcribe` tail as a nova-3 transcript (echo check, language rules, `finishTurn`). `EagerEndOfTurn` and `TurnResumed` are not used.
- Fallbacks (one `turn_engine_switch {from, to, reason}` per session): `language` (not English), `unavailable` (no adapter), `open_failed`, `open_timeout`, `socket_error`, `socket_closed`, `stalls`. A turn quiet for `eot_timeout_ms` (5000) plus 1.5 s with no EndOfTurn is transcribed by nova-3 from the buffered audio (`flux_stall`); two stalls switch the session to classic. A turn in flight at a switch finishes through the classic rules. The session end closes the socket.
- Metrics: `turn_engine {engine}` (sandbox sessions), `flux_turn {ms_since_quiet, eot_conf, words}`, `flux_ignored {reason}`, `flux_stall`, `turn_engine_switch`. The run summary gains `turn_engine` (`classic` | `flux-en` | `flux-en>classic`) and `counters.flux_turns`; `voice-runs.js` stores both inside the counters JSON (no new column). `stt_model` stays the environment value.

Deviations and limits, stated plainly:

- An echoable onset still consumes the turn (the shared `isEcho` check drops its words) rather than being skipped, otherwise the detector would stay open with its silence timer off.
- UNVERIFIED until a live sandbox run: Flux latency, echo behaviour while the agent speaks, accuracy, cost, the real event shapes against the live socket, and the effect of resampling each 20 ms frame on its own (`to16k` per frame).
- Review fixes: (1) Flux hears her echo too, so each energy onset is placed on a Flux audio clock (seconds of microphone audio sent) and an EndOfTurn keeps only words timed at or after the onset less 0.25 s; with no word times the window must start at the onset, else the event is dropped to the stall net (`flux_ignored` reason `unaligned`). (2) An event whose window ended before the onset is `stale`. (3) One `makeDownsampler()` per socket, so no click at frame joins. (4) The flux-en refusal is in `validate(..., {publishing: true})` only (the publish and validate-for-publish routes); the runtime still accepts a stored version carrying it and the Session ignores it outside the sandbox. (5) An empty EndOfTurn closes the turn as a blip (no stall). (6) The run summary says `flux-en>classic` whenever Flux was wanted but did not run; `voice-runs.js` stores `turn_engine` and `flux_turns` only for such runs, so plain classic rows are unchanged. UNVERIFIED live: the `words[]` field names and that `audio_window_*` are seconds from the stream start.
- `eot_threshold` and `eager_eot_threshold` are not sent (Flux defaults); a Studio control for them is a later decision.

## Data model (LibraryStore; every name goes in KNOWN_TABLES and KNOWN_INDEXES)

```sql
CREATE TABLE IF NOT EXISTS interaction_drafts (id TEXT PRIMARY KEY, base_version INTEGER, data TEXT, hash TEXT,
  author TEXT, tenant TEXT NOT NULL DEFAULT '', created_at TEXT, updated_at TEXT, eval TEXT, eval_hash TEXT, status TEXT);
CREATE TABLE IF NOT EXISTS interaction_versions (version INTEGER PRIMARY KEY, data TEXT NOT NULL, hash TEXT NOT NULL,
  base_version INTEGER, author TEXT, note TEXT, eval TEXT, created_at TEXT);          -- append-only (triggers)
CREATE TABLE IF NOT EXISTS interaction_active (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL,
  set_by TEXT, set_at TEXT, reason TEXT);                                              -- no row = v0
CREATE TABLE IF NOT EXISTS voice_runs (id TEXT PRIMARY KEY, at TEXT, tenant TEXT, persona TEXT, config_version INTEGER,
  config_source TEXT, config_hash TEXT, sandbox INTEGER, mode TEXT, stt_model TEXT, tts_voice TEXT, talker_model TEXT, duration_s INTEGER,
  end_reason TEXT, stop_code TEXT, p50_gap_ms INTEGER, p95_gap_ms INTEGER, p50_first_audio_ms INTEGER, counters TEXT);
CREATE INDEX IF NOT EXISTS voice_runs_at ON voice_runs(at);
```

- ATL-61 deviation: `voice_runs.config_hash` (the draft hash, 64 hex or empty) was added so that `sandboxRunsFor` counts the clean sandbox runs of exactly one draft.

- The triggers `interaction-versions-no-update` and `interaction-versions-no-delete` follow the `consent-no-*` pattern.
- Audit lines: `interaction publish`, `interaction rollback`, `interaction eval`.

## API

Every route goes through the Worker's `/api/library/*` forward (Access, CSRF and origin checks), then `adminRoutes` and `deny()`, then `studio.js`:

- `GET admin/studio`
- `GET admin/studio/versions/:v`
- `POST admin/studio/drafts`
- `POST admin/studio/drafts/:id` (save)
- `POST admin/studio/drafts/:id/validate`
- `POST admin/studio/drafts/:id/simulate`
- `POST admin/studio/drafts/:id/eval`
- `POST admin/studio/drafts/:id/publish`
- `POST admin/studio/drafts/:id/discard`
- `POST admin/studio/rollback`
- `GET admin/studio/runs`
- `GET studio/runtime` (system)
- `GET studio/drafts/:id/runtime` (admin)
- `POST voice-runs` (system)

Worker changes:

- `simulate` and `eval` are refused with 503 when AI is off, and are rate-limited.
- New `POST /api/studio/audition` (JSON `{voice,text}`; it was a GET until the ATL-69/70 review, which found it spent budget without a CSRF check and logged the text in the URL): admin only, AI must be on, rate-limited, voice from the allowlist, text up to 200 chars. It returns L16 audio at 24 kHz.
- Sandbox start (ATL-68): `/api/voice?studio=<draftId>&as=consultant|admin`, admins only. The draft id travels in the upgrade query, not in the start message, because the config is resolved before the socket is accepted (see ATL-66 notes). The start message itself takes no project, no gap and no memory in a sandbox.

## Tickets (each starts with a failing test)

| # | Ticket |
|---|---|
| ATL-62 | Voice stop fixes (from the diagnosis) |
| ATL-61 | Voice observability: stages, stalls, end reasons, `voice_runs`, Voice health data |
| ATL-63 | `TALKER_SECTIONS` and `OPENING_PARTS`; `interaction.js` (DEFAULT_V0, validate, assemble, allowlists, SERVER RULES) |
| ATL-64 | Session consumes the config (policy, opening, greetings, fillers, pacing, language mode, question bank, voice, talker options) **Built** (see ATL-64 notes below) |
| ATL-65 | Studio store and admin API (drafts, versions, pointer, triggers, audit) |
| ATL-66 | Runtime resolution with last-known-good and v0 fallback; version recorded. **Built** (`src/interaction-runtime.js`, see ATL-66 notes below) |
| ATL-67 | Simulate, replay evaluation and publish gate |
| ATL-68 | Sandbox live interview. **Built** (see the ATL-68 build notes above; no provider-verified run yet) |
| ATL-69 | Admin UI: Interaction Studio and Voice health tabs; page rebuild and pin refresh |
| ATL-70 | Voice and talker allowlists in the UI, and audition |
| ATL-71 | Streaming aura-2 synthesis. **Built** as a Studio switch, default off (see the ATL-71 build notes above; no provider-verified run yet) |
| ATL-72 | Talker adapter for DeepSeek V4.1 Flash (effort none) with a reasoning-delta filter; the default was reversed to Llama by ATL-110 (rate limit) |
| ATL-73 | `flux-en` turn engine. **Built**, sandbox only, publish refused (see the ATL-73 build notes; no provider-verified run yet) |

The first milestone Tony can use comes after ATL-69.

## Consequence

- Tony can change the tone, opening, phase plan, questions, pacing, voice and talker from the admin portal, test the change, publish it in minutes, and roll it back in one click.
- Every interview can be traced to a config version, and every publish or rollback is in the audit chain.
- The guardrails and the evidence contract cannot be removed from the admin side. Changing them is still a code change with tests.
- New surface: 4 tables, `studio.js`, `interaction.js`, one UI state machine, one audition route and two start keys. No new service, framework, provider or binding.

## Risks

- **Prompt edits weaken interviews.** Mitigated by the locked guardrails, SERVER RULES, deterministic lints, the replay and sandbox gate, rollback, and the version recorded on every run.
- **Contradictions the lints cannot catch.** Mitigated only by the replay scenarios and a reviewed publish note. The residual risk is accepted.
- **DeepSeek V4.1 Flash limits and latency.**
  - Cloudflare's limits page names 20 requests per minute per account for paid models. If that applies to this model, it caps how many interviews can run at once.
  - **This must be measured before the pilot.** Rollback to Llama is one click in the Studio, or one variable live: `TALKER_MODEL=@cf/meta/llama-3.3-70b-instruct-fp8-fast` (ATL-72, see `handoff/CONFIGURATION.md`). A 429 is surfaced as `rate_limited` and the retry backs off.
  - The model needs the Workers Paid plan or prepaid credits.
- **Flux.** It is English only and sensitive to echo, so it is sandbox first and reversible per config.
- **Model churn (410).** Allowlists live in code, the replay evaluation catches a dead model, and v0 stays available.
- **ElevenLabs.** It remains a second processor for French and other languages, and is listed in `docs/privacy/PROCESSORS.md`.

## Evidence

- `deploy/cloudflare-edge/src/session.js`:
  - prompt assembly: 102-113
  - constants: 16-35
  - start keys: 61
  - admin notes: 529-557
  - reply wait: 609
  - watchdog: 394-401
  - reply failure: 585
- `src/ledger.js:87`
- `src/app.js`:
  - voice hidden from the browser: 326-329
  - synthesize: 561-567
  - talker: 570-588
  - voice route: 365-377
  - test-voice: 464-471
- `src/worker.js:58-67`
- `src/gaps.js:272-283`
- `src/operate.js:150-175`
- `src/library.js:291-361, 766-772`
- Cloudflare model pages and the 2026-11-05 deprecation changelog, all checked 2026-12-09.
