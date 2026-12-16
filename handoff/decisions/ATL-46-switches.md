# ATL-46: kill switches read from storage

Status: built and locally verified on `atl-46/switches` (from `45a3e21c`). Not deployed. No provider, Cloudflare resource or network call was made. The Python gateway (`atlas_voice/`) is untouched: it has its own switches and none of this applies to it.

Done when: an admin flips a kill switch and it takes effect everywhere in under a minute, with no deploy.

## What it is
The six switches (`ATLAS_READ_ONLY`, `ATLAS_AI_OFF`, `ATLAS_EXTERNAL_OFF`, `ATLAS_INBOUND_OFF`, `ATLAS_EGRESS_OFF`, `ATLAS_BLOCKED_SUBS`) can now also be set from storage, in the admin view (tab "Kill switches", `#admin/switches`) or with `GET` and `PUT /api/admin/switches`. The effective value is **environment OR stored**.

- Storage can only add containment. A switch that is on in the environment stays on whatever storage says, so the environment remains the break-glass that survives a broken store. Lists (`ATLAS_EGRESS_OFF`, `ATLAS_BLOCKED_SUBS`) are unions.
- A store that fails never removes a switch that was on (fail-static: the last known value is kept) and never fails a request.
- The environment variables work exactly as before. No synchronous helper in `src/kill-switches.js` changed for its callers: `effectiveEnv(env, stored)` returns a frozen copy of the environment with the six variables merged, and every existing helper reads that.

## Design
- **Where it is kept.** One row in table `kill_switches` (`tenant`, `value` JSON, `updated_at`) in the operator tenant's LibraryStore (the same store and access rule as the AI key vault, `vaultOperator`). Reached only through the system word `kill-switches` (`src/features.js` `SYSTEM_WORDS`, never a person's word). `src/switches.js` holds the loader, the admin routes and the store side.
- **Loading.** `loadSwitches(env)` keeps one cache per isolate (keyed by the `LIBRARY` binding object), TTL 15 s, one shared in-flight read, 1 s timeout on the read. On failure it keeps the last good value (or env only when there is none), waits 5 s before the next try, and writes one `SWITCH_STORE_UNAVAILABLE` line per isolate. `rememberSwitches` lets the isolate that handled an admin write see the new value at once. Worst lag on another isolate is the TTL (15 s); a running live session adds the 5 s poll: under a minute either way.
- **Live env.** `liveEnv(env)` is a copy of the environment whose six variables are getters over the isolate cache. Anything that keeps `env` for a long time (a Durable Object's `this.env`, the model adapter, the Hindsight and rating clients built from it, a live voice session) therefore follows a stored change as soon as any request on the isolate has refreshed the cache. A spread copy (`{ ...env }`) is a snapshot of the effective values; two call sites do this on purpose (`app.js` ElevenLabs Spanish voice, `graph.js`).
- **Who may write.** `GET /api/admin/switches` and `PUT /api/admin/switches`: verified admin of the operator tenant (403 `SWITCHES_SCOPE` otherwise), Origin and CSRF on the PUT. GET reads the store itself, not the cache.
- **Validation.** Flags are booleans. `egress_off` names must be a known outbound target or family (`knownEgress()` from the egress registry, sign-in targets excluded); an unknown name is 400 `bad_egress` with the known list. `blocked_subs` entries are 12 to 64 hex characters (400 `bad_blocked`). An admin cannot block their own pseudonym (400 `SELF_BLOCK`, same prefix rule as `blockedSubject`). Bodies over 4 KiB are 413.
- **Audit and logs.** The store writes the change inside `lib.recorded` with one hash-chained audit row per change that names each switch with old and new value (counts for the lists); the actor is the admin's pseudonymous subject key, never an email. A repeat of the current value writes nothing. The Worker writes one `kill_switch` security-log line per changed switch (`STORED_<NAME>_ON` or `_OFF`), names and on or off only.
- **Exemption.** `PUT /api/admin/switches` is the only write `ATLAS_READ_ONLY` does not refuse (`app.js`, so an operator can turn read-only off again). It still needs the admin check and CSRF. Nothing else is exempt: every other admin write, including the AI key routes, still answers 503 `READ_ONLY` (tested). The route is not an AI route, so `ATLAS_AI_OFF` never refused it.
- **Panel.** `src/switches-ui.js` (tab "Kill switches" in `journey-ui.js`): each switch with state, source (deployment, here, both), what it stops, and a confirm step that says what stops before anything is sent. A switch the deployment forces on is locked ("Set by deployment"). Lists: outbound targets as checkboxes (a deployment-set target is shown locked), blocked accounts as an editor with in-page hex validation. Every string is set with `textContent`.
- **Bootstrap.** `securityFlags` (effective, by name) is now in an admin's `/api/bootstrap`, as `kill-switches.js` and the runbook always said. It was missing: only `readOnly` and `aiOff` booleans were sent. The fix is in the code, not the doc.

## Every reader, and which entry point supplies the effective env
Every `ATLAS_READ_ONLY | AI_OFF | EXTERNAL_OFF | INBOUND_OFF | BLOCKED_SUBS | EGRESS_OFF` reader and every `kill-switches.js` helper call in `deploy/cloudflare-edge/src` (grep at `45a3e21c`), with the entry point that hands it its env. All of them read `env` through the helpers; none reads the variable directly except `kill-switches.js` itself.

| Reader (file, helper) | Entry point that supplies the env | Covered by |
|---|---|---|
| `app.js` `handle`: `announceFlags(securityFlags(env))`; `route`: `readOnly`, `inboundOff`, `blockedSubject`, `externalOff`, bootstrap `readOnly`/`aiOff`/`securityFlags` | Worker `fetch` -> `handle` -> `switchedEnv(env)` | `switch-worker.test.js` (each switch, env and stored), `switch-admin.test.js` (bootstrap) |
| `app.js` `/api/voice` start, sheet, classify, transcribe and the other model routes: `aiOff`, `assertAiOn` (inside `workersAI(env)`) | Worker `fetch` | `switch-worker.test.js` ai-off |
| `app.js` `scheduled`: `readOnly` (three places) | Worker `scheduled` -> `switchedEnv(env)` | `switch-worker.test.js` cron |
| `scim.js` `inboundOff` | Worker `fetch` (`scimRoutes` gets the effective env) | `switch-worker.test.js` inbound-off covers the shared door; SCIM reads the same env object |
| `api-wiring.js` `blockedSubject` (bearer routes, read API, MCP) | Worker `fetch` | `switch-worker.test.js` blocked subjects (same env object) |
| `ai-keys.js` `aiOff` (test route), egress `ai-keys` probe | Worker `fetch` | `switch-worker.test.js` egress-off, `switch-admin.test.js` |
| `ai-live.js` `aiOff` (start and the 5 s poll) | Worker `fetch`; the poll calls `deps.refresh` = `loadSwitches(env)` then reads the live env | `ai-live.test.js` ("a STORED ai-off set during a session ends it") |
| `egress.js` `egressRefusal`, `aiOff`, `egressOffNames` (every outbound client: TypeSafe, Hindsight, ElevenLabs, voice providers, s2s, ai-keys, Teams, CRM connectors, Graph, DNA) | whoever calls `egress(..., { env })`: Worker `handle` (effective env) or a Durable Object (`this.env`, the live env) | `switch-worker.test.js` egress-off through the Worker; `switch-do.test.js` for the Durable Object holders |
| `rating.js` `egressRefusal('typesafe', env)`, `studio.js` `aiOff(ctx.env)`, `connectors/index.js`, `connectors/http.js`, `graph.js` | LibraryStore constructor (`liveEnv(env)` captured by `storyRater`, `teamsClient`, `workersAI`) or request `env` | `switch-do.test.js` (LibraryStore `this.env` is live) |
| `maintenance.js` `readOnly` (`jobAllowed`), `tenant-registry.js` `walkStep` `readOnly` | LibraryStore `alarm` and `fetch` -> `loadSwitches(this.env, { local })` | `switch-do.test.js` alarm |
| Interview object: `workersAI(this.env)`, `jevRanker`, `hindsight`, `resolveInteraction`, the Session's model adapter | Interview constructor `this.env = liveEnv(env)`; `fetch` calls `loadSwitches(this.env)` first; a running session has no request of its own, so each browser frame checks `switchesStale` and starts a background refresh | `switch-do.test.js` (a running session's adapter refuses after a stored AI_OFF, on the next frame) |
| VOICE_GATE (`voice-gate.js`, `voice-gate-core.js`) | none | reads no switch; nothing to wire (checked by grep) |
| `security-log.js`, `api-wiring.js` (comment only) | n/a | n/a |

The operator store reads its own `kill_switches` table (`operatorLocal`) instead of calling its own stub; every other store object calls the operator store through the stub.

## Deviations from the plan, and why
- **No `updated_by_pseudonym` column.** The plan listed it in the row. The pseudonym is the actor of the hash-chained audit row instead, so the table holds no person-linked value and the subject-rights export and erasure code needed no new case. The panel therefore shows no "last changed by"; the audit log has it.
- **The ai-live poll is in the Worker, not the Interview object.** The plan said "Interview DO incl. ai-live poll"; the live showcase runs in the Worker request that opened the socket (`liveRoutes`), so the refresh is `deps.refresh` there. The Interview object is covered on its own (live env, refresh on every fetch).
- **`switch-skip.js` and a handful of existing tests changed.** Every request now makes one system GET to the operator store, so tests that capture or count what reaches the library (`app.test.js`, `library-stub.test.js`, `scale-telemetry.test.js`) leave that read out. No assertion about real library traffic was loosened.
- **A deployment that refuses everything anyway opens no store for this.** Production without `LOG_SALT`, or production with a demo identity switch, reads nothing (existing tests pin "no library opened" for those). An enforced deployment with no valid `ATLAS_SYSTEM_TENANT` also reads nothing and logs nothing: it is env only. Note `wrangler.jsonc` leaves `ATLAS_SYSTEM_TENANT` unset on purpose; stored switches need it set on the deployment, the same prerequisite as the AI key vault.
- **Rate limit.** The PUT has no per-admin hourly budget (the plan named none). It is admin-only, CSRF-checked and audited.

## Not verified
- No workerd or real Durable Object here. The cache is keyed by the `LIBRARY` binding object and assumes the same object for the life of an isolate; if the runtime hands a new object per request the cache stops helping (every request would read, bounded to 1 s) but nothing becomes wrong. Measure after deploy (`SWITCH_STORE_UNAVAILABLE` lines, `LIBRARY` GET rate on `/api/library/kill-switches`).
- `DurableObjectId` comparison by string form (`operatorLocal`) is checked against fakes only.
- The browser test `tests/switches_browser.py` is written but was not run: the Python `playwright` package is not installed in this build environment and `pip` has no network. The panel flow is covered by `tests/switches-ui.test.js` against a fake DOM.

## Out of scope (recorded)
- A few AI_OFF route refusals write no security-log line (`app.js` voice start, sheet, classify, and the AI key test route return 503 without `slog.log`). Unchanged; follow-up if the SIEM needs them.
- A KV binding, a new Durable Object class, per-tenant switches.
- Making the Python gateway read stored switches.
