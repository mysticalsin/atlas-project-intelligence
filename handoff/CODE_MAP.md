# Source and API map

**Application baseline v12; line references are for this packaged source and may move after edits.**

## Follow one user journey

`src/voice-client.js` obtains `/api/bootstrap`, then opens `/api/voice` after project selection and consent. `server.py` dispatches to the configured provider. Hosted `realtime.py` calls `quality.py` tools over consultant ASR text. Playback PCM goes to `voice-worklet.js`; its output-meter events drive `orb-ui.js` and `orb-renderer.js`. Notes are explicitly reviewed/applied to local project answers through the existing bridge, not automatically published.

`intelligence-ui.js` prepares a candidate and calls `knowledge_routes.py`; `WikiVault` stores Markdown plus registry state. Authorized non-author review and the correct audience make a specific revision eligible. Graph/export and JEV use the current authorized view. Hindsight is a separate explicitly consented per-subject continuity path.

## Backend entry points

| File | Symbols and baseline lines | Responsibility |
|---|---|---|
| `atlas_voice/config.py` | `Config` L24; `endpoint` L11 | Operator config and input validation |
| `atlas_voice/server.py` | `create_app` L40; `main` L385 | HTTP middleware, bootstrap, selected voice route and lifecycle |
| `atlas_voice/identity.py` | `Session` L24; `Identity` L37 | Local, Entra auth-code, or VibeApps forwarded headers; session claims, roles, cookies |
| `atlas_voice/multiinstance.py` | `PostgresAdapter`; `BlobAdapter` | Stubs for shared sessions, locks, throttles, the registry, and revision files. They refuse to connect. |
| `atlas_voice/realtime.py` | `run` L23 | Hosted realtime transport, readiness, audio cancellation and tools |
| `atlas_voice/quality.py` | `InterviewLedger` L52; `session_config` L205 | 12-field candidate ledger, quote validation and next-question plan |
| `atlas_voice/interview.py` | `project_context` L23; `make_prompt` L41 | Bounded authorized/user-supplied project context and NVIDIA role prompt |
| `atlas_voice/memory.py` | `PrivateMemory` L9 | HMAC per-subject bank, bounded recall and explicit continuity CRUD |
| `atlas_voice/knowledge_routes.py` | `install` L17 | Authenticated wiki, memory, rewrite, export and JEV routes |
| `atlas_voice/wiki.py` | `clean_story` L27; `quality_gaps` L50; `markdown` L62; `WikiVault` L77 | Eight-section validation, immutable files and SQLite authority |
| `atlas_voice/wiki_export.py` | `export_view` L8 | Authorized current eligible Markdown snapshot |
| `atlas_voice/editor.py` | `parse_edit` L38; `StoryEditor` L76 | Referenced narrative suggestion; cannot save or approve |
| `atlas_voice/jev.py` | `parse_result` L28; `shortlist` L66; `JevRanker` L89 | Typed scores, customer shortlist and no-strong-match |
| `atlas_voice/notes.py` | `make_notes` L27 | Optional NVIDIA transcription and post-session assignment |

## Frontend editing map

| Source | Responsibility |
|---|---|
| `src/shell.html`, `voice-panel.html`, `intelligence-panel.html` | Actual interface/templates. Preserve IDs used by JS and tests. |
| `src/styles.css`, `voice.css`, `orb.css`, `sculpture.css`, `intelligence.css` | Existing cascade and responsive Mantu UI. Avoid adding conflicting duplicate state styling. |
| `src/voice-client.js`, `voice-worklet.js` | Browser consent, mic/stream, PCM, playback acknowledgement and output energy. |
| `src/orb-renderer.js`, `orb-ui.js`, `studio-panels.js` | Particle sculpture, phrase articulation, real audio signals, silent preview and visible project context. |
| `src/engine.js`, `app.js` | Local profiles/projects, source excerpts, measurements, story versions, review UI, storage, backup. |
| `src/intelligence-core.js`, `intelligence-ui.js` | Quality lab, private resume, server wiki editor, narrative suggestion and matching workflow. |
| `src/studio-core.js`, `studio-connection.js` | Preview state and configured gateway address controls. |
| `build.py` | Standard-library template/asset inliner. Writes one page, `ATLAS_Voice.html` (ATL-44). `docs/BUILD_NOTES.md` and `docs/architecture.svg` are embedded build inputs. |

## Server API — same-origin authenticated application, not a public arbitrary proxy

Every non-GET/HEAD action uses the current session, exact Origin and `X-Atlas-CSRF`; websocket start separately requires its CSRF token and consent. All stored input is untrusted data. The runtime code is the executable schema; this table is its navigation aid.

| Method / path | Payload / scope | Handler |
|---|---|---|
| `GET /`, `/ATLAS_Voice.html` | Sign-in page or compiled app with authenticated runtime marker | `server.index` |
| `GET /auth/login`, `/auth/callback` | Confidential Entra flow and issued server session | `identity.py` |
| `POST /api/logout` | Clears ATLAS session; not a claimed global IdP logout | `server.logout` |
| `GET /api/bootstrap` | Selected provider/model, voices, CSRF, capability flags and identity | `server.bootstrap` |
| `GET /api/voice` (WS upgrade) | `start` with `csrf`, `consent`, `project`, `voice`, `capture`, `memory`; then audio/control frames | `server.voice` / `realtime.run` |
| `POST /api/preference` | `preference` (bounded text); server chooses private bank | `server.preference` |
| `GET /api/intelligence` | Wiki/memory/editor/JEV configuration and current roles; configuration is not connectivity | `knowledge_routes.status` |
| `GET /api/wiki?audience=internal` | Current accessible non-withdrawn records for exact audience | `knowledge_routes.stories` |
| `POST /api/wiki` | `story`, optional `id` and `expected_hash` for update | `knowledge_routes.save` |
| `GET /api/wiki/{id}` | Authorized current record, Markdown, hash, quality gaps and review state | `knowledge_routes.get` |
| `POST /api/wiki/{id}/refine` | `expected_hash`, `objective`, `consent` | `knowledge_routes.refine` |
| `POST /api/wiki/{id}/review` | `kind` (facts/permission), `expected_hash`, `reference`, `expires_at` (epoch seconds) | `knowledge_routes.review` |
| `POST /api/wiki/{id}/withdraw` | `expected_hash`; author or publication authority | `knowledge_routes.withdraw` |
| `GET /api/wiki/graph?audience=internal` | Current accessible eligible graph only | `knowledge_routes.graph` |
| `POST /api/wiki/export` | `audience`, `consent`; binary ZIP snapshot | `knowledge_routes.export` |
| `POST /api/wiki/rank` | `customer_brief`, `audience=customer-anonymized`, optional `story_ids`, `consent` | `knowledge_routes.rank` |
| `GET /api/memory/context` | Read own fixed continuity document | `knowledge_routes.memory_read` |
| `POST /api/memory/context` | `content`, `consent`; replace own continuity | `knowledge_routes.memory_write` |
| `DELETE /api/memory/context` | Delete fixed continuity document only | `knowledge_routes.memory_delete` |

Valid server story audiences are `internal` and `customer-anonymized`. Local authoring labels map to those server values; do not send UI labels as new API enums.

## Data shape / fixtures

`WikiVault.clean_story` accepts title, sections, tags, sources, kind, stage, audience, customer_brief. All eight section keys are required: `challenge`, `contribution`, `approach`, `outcome`, `evidence`, `limitations`, `customer_fit`, `poor_fit`. Each source has exactly `id`, `version`, `excerpt`, `supports`. Unknowns are legitimate drafts but may block approval. Saving does not verify a claim.

`examples/claude_synthetic_story.json` is an explicitly fictional valid candidate, not an approved reference. `examples/claude_customer_brief.json` is a fictional four-field matching brief. `examples/story-template.md` remains the human-readable drafting scaffold.

## Test map

| Area | Tests |
|---|---|
| Local authoring/geometry/audio | `tests/*.test.js` including phrase gesture/worklet/engine suites |
| Gateway/identity/protocol | `test_voice.py`, `test_realtime.py`, `test_preview.py` |
| Evidence/quality/wiki/JEV | `test_quality.py`, `test_depth.py` |
| Editor consent/stale versions | `test_editor_routes.py` |
| Runtime UI / orb / quality / editorial | `studio_browser.py`, `sculpture_browser.py`, `intelligence_browser.py`, `depth_browser.py` |
| New offline handoff tools | `test_handoff.py` |

## Interpretation notes

- The protocol name `atlas-personaplex-pcm-v1` is retained for compatibility even with the hosted provider. Do not infer the selected model from that string.
- Progress is captured information, not inferred user emotion or proven story quality. Private user and project contexts are not automatically cross-shared.
- Runtime defaults and exact source behavior can differ from examples; use CONFIGURATION.md and the doctor before launching.
- Host/Origin middleware, server role checks, external-call consent, review invalidation and Hindsight routing are deliberate boundaries; do not bypass them to unblock a screenshot.

## Added 2026-09-26
- `atlas_voice/capacity.py` — `VoiceCapacity`: bounded concurrent interviews, one per signed-in subject (`ATLAS_MAX_INTERVIEWS`). Used by `server.py` and `realtime.py`.
- `atlas_voice/analyst.py` — analyst brain: `Analyst.hear(item_id, text)` feeds a transcript to the LLM `record_details` proposals, validated by `InterviewLedger`, and returns `plan_probe` guidance. `chat_completer()` for OpenAI-compatible endpoints. Not yet wired to a route.
- `deploy/cloudflare/` — Tunnel + Access runbook and templates. `scripts/doctor.py --profile cloudflare`.
- `atlas_voice/kyutai.py` — Kyutai STT/TTS msgpack protocol, `TurnDetector` (pause prediction), PCM conversion, `stream_chat` (SSE).
- `atlas_voice/cascade.py` — `ATLAS_VOICE_PROVIDER=kyutai` route: same browser protocol as `realtime.py`; talker without tools, analyst guidance, barge-in, notes. Dispatched from `server.py` `voice()`.
- `docs/KYUTAI_SETUP.md` — GPU services, voice licensing, env vars, acceptance.
- Tests: `tests/test_cloudflare.py`, `tests/test_capacity.py`, `tests/test_analyst.py`, `tests/test_cascade.py`.

## Added 2026-09-29
- `deploy/cloudflare-edge/src/rating.js` — JEV story rating (docs/JEV_RATING.md): the rubric (`DIMENSIONS`, `CHECKS`, `LANGUAGE`), masking and the containment guard (`sensitiveTerms`, `ownMask`, `guard`, `ratingInput`), `requestBody`, `parseAnswers` (all or nothing), `compose` (weights, blockers, holds, robustness check, status), and `storyRater` (budgets, hedge, retries, circuit breaker). Called from `library.js` `review()`; wired in `worker.js`. Tests: `deploy/cloudflare-edge/test/rating.test.js`; local fake `dev/fake-typesafe.mjs`.

## Added 2026-12-13 (ATL-68 Studio sandbox)
- `deploy/cloudflare-edge/src/interaction-runtime.js` `resolveSandbox` loads one draft as the verified admin for a sandbox interview; `app.js` `/api/voice?studio=&as=` sets `x-atlas-studio-draft` and `x-atlas-studio-consultant`; `worker.js` Interview object refuses or pins it; `session.js` runs it (`sandbox`, `sandboxDraft`, `SANDBOX_REFUSED_START`); `interaction.js` `sandboxTalker`.
- `src/voice-client.js` `sandboxTest()` opens the sandbox URL and skips every save path; `src/studio-ui.js` sets the keys. Tests: `deploy/cloudflare-edge/test/studio-sandbox-*.test.js`, `sandbox-do-harness.js`, `tests/studio_sandbox_browser.py`.

## Added 2026-12-15 (ATL-71 streaming speech)
- `deploy/cloudflare-edge/src/app.js` `workersAI(env).synthesizeStream` yields the speech as it arrives; `session.js` `streamSynth` and the streaming branch of `deliver`/`say` use it only when `voice.streaming` is on (`interaction.js`, `studio.js` `audioPathChanged`); `voice-runs.js` stores `counters.streamed`. Tests: `deploy/cloudflare-edge/test/tts-stream.test.js`, `session-streaming.test.js`.


## Added 2026-12-15 (ATL-23 idempotent inbound docks)
- `deploy/cloudflare-edge/src/inbound-keys.js`: key format, `identify` (hashes), `atomic` (trigger) and `staged` (directory push) claim/settle/release, `prune`; its `STATEMENTS` are the `inbound-keys` housekeeping door in `library.js`. Table `inbound_keys` is in the `SCHEMA` and `KNOWN_TABLES` of `library.js` and in `migration-plan.js` `PLAN`.
- `app.js` `idempotencyRefusal` and `systemForwardHeaders` (the Worker checks the header and forwards the key and a body hash); `library-routes.js` `inboundIdentity` wraps `trigger` and `directory/import`; `maintenance.js` job `inbound-keys-prune` prunes. Security log event `inbound_reject`. Tests: `deploy/cloudflare-edge/test/inbound-replay.test.js`, `inbound-keys.test.js`, `inbound-keys-semantics.test.js`. Contract: `docs/INTEGRATIONS.md`; decision: `handoff/decisions/ATL-23-idempotent-docks.md`.

## Added 2026-12-15 (ATL-20 approval outbox)
- `deploy/cloudflare-edge/src/outbox.js`: table DDL, `queue` (called from `Library.setState` inside its transaction), `drain`, `status`, `replay`. `src/outbox-targets.js`: the target registry (only `spotlight`, blocked until ATL-21). `src/maintenance.js` job `outbox-drain` is the alarm side; `src/library-routes.js` `wakeOutbox`, `GET admin/outbox`, `POST outbox/:id/replay`; `src/app.js` spends `OUTBOX_REPLAY_HOUR` before the forward. Decision note: `handoff/decisions/ATL-20-outbox.md`. Tests: `test/outbox.test.js`, `test/outbox-worker.test.js`.

## Added 2026-12-15 (ATL-73 flux-en turn engine, sandbox only)
- `deploy/cloudflare-edge/src/app.js` `workersAI(env).openFlux` opens the Flux socket; `session.js` `chooseEngine`, `onFlux`, `fluxWatch`, `switchEngine`, `fluxLost` run it only for a sandbox draft with `turnEngine: 'flux-en'` (English, adapter present); `interaction.js` `validate` refuses it for publish; `voice-runs.js` stores `turn_engine` and `counters.flux_turns`. Tests: `deploy/cloudflare-edge/test/flux-adapter.test.js`, `flux-config.test.js`, `session-flux.test.js`.

## Added 2026-12-16 (ATL-15 one outbound door)
- `deploy/cloudflare-edge/src/egress.js`: `egress(target, op, url, init, ctx)`, the `TARGETS` registry (group, family, breaker, per-op timeout, retries, retry statuses), `egressRefusal`, `EgressError`, the breaker stores (`breakerStore(storage)` over a Durable Object's sync KV, `memoryBreakerStore`). `kill-switches.js` `egressOffNames` reads `ATLAS_EGRESS_OFF`. `connectors/http.js` `connectorFetch` is now a wrapper over it. `rating.js` keeps its own hedge, retries and breaker rules but stores the breaker state in the store `worker.js` gives LibraryStore.
- Tests: `test/egress.test.js` (the helper), `egress-ai-sites.test.js`, `egress-external-sites.test.js`, `rating-breaker-persist.test.js`, `egress-switch-visibility.test.js`, `egress-door.test.js` with `egress-lint.js` (no global `fetch` in `src/` outside `egress.js` and the Access certs read). Decision note: `handoff/decisions/ATL-15-egress.md`.

## Added 2026-12-16 (ATL-46 kill switches from storage)
- `deploy/cloudflare-edge/src/switches.js`: the loader (`loadSwitches`, per-isolate cache keyed by the `LIBRARY` binding, TTL 15 s, 1 s timeout, fail-static, `rememberSwitches`, `switchesStale`, the `tuning` object tests inject a clock into), `liveEnv(env)` (the six switch variables as getters over the cache; `this.env` of the Interview and LibraryStore objects) and `switchedEnv(env)` (Worker `fetch` and `scheduled`), the admin routes `switchRoutes` (`GET` and `PUT /api/admin/switches`, `SWITCHES_PATH`, `knownEgress`), and the LibraryStore side (`store`, `ensure`, `operatorLocal`; system word `kill-switches`, table `kill_switches`, audited through `lib.recorded`). `src/kill-switches.js` gained `SWITCHES`, `effectiveValue`, `effectiveEnv`, `isOn`; its sync helpers are unchanged.
- Wiring: `src/app.js` `handle` and `scheduled` call `switchedEnv` first; the read-only gate exempts only `PUT /api/admin/switches`; admins get `securityFlags` in `/api/bootstrap`. `src/worker.js` Interview and LibraryStore hold `liveEnv`, call `loadSwitches` on every fetch and alarm, and the Interview refreshes a stale cache on a browser frame. `src/ai-live.js` poll calls `deps.refresh`. `src/library-stub.js` `libraryObjectId`. `src/features.js` registers the word; `src/library.js` and `src/migration-plan.js` list the table.
- Page: `src/switches-ui.js` (`window.AtlasSwitchesUI`, the tab "Kill switches" built by `src/journey-ui.js`), `src/journey.css` (`.switch-*`), `build.py` includes the file. Tests: `test/switch-store.test.js` (effectiveEnv, loader), `switch-store-lib.test.js` (store word), `switch-worker.test.js` (every switch, env and stored, plus cron, SCIM, bearer door, TTL across isolates, fail-static), `switch-do.test.js` (Durable Objects), `switch-admin.test.js` (routes, exemptions, validation, bootstrap), `ai-live.test.js` (stored AI_OFF ends a session), helpers `switch-world.js` and `switch-skip.js`; root `tests/switches-ui.test.js` (fake DOM) and `tests/switches_browser.py` (Chromium). Decision note: `handoff/decisions/ATL-46-switches.md` (lists every switch reader and its entry point).

