# Configuration and commands
This is the map to **existing code**, not a claim that services are available. All commands run from the extracted `ATLAS_Project_Intelligence/` root. The intended application server is an approved Linux/Unix environment with Python 3.11+; the Mac can remain only a browser client. Local development can use macOS. Windows users need an appropriate shell for the included `.sh` scripts; native Windows server operation is not verified.

## Dependencies by task
| Task | Required |
|---|---|
| Compile HTML | Python standard library; no npm build |
| Standalone UI | Modern browser with Canvas; no provider key |
| Local gateway | `requirements.txt` (`aiohttp`) |
| Local tests | Node with `node --test`, Python test requirements, FFmpeg/libopus for codec tests, Playwright Chromium for UI tests |
| Hosted voice | Approved OpenAI key and accessible configured voice/transcription model |
| Entra | `msal`, actual app registration/role assignments and secrets |
| Hindsight | Compatible `hindsight-client`/generated Documents API and a private authorized fork service |
| PersonaPlex | Dedicated NVIDIA GPU worker, model prerequisites/terms and FFmpeg/libopus gateway codec |
| Riva notes | Separate Riva endpoint and `nvidia-riva-client` |
| JEV / editor | Server-side key and accessible selected model; aiohttp is already used |

`requirements-integrations.txt` installs **all** optional SDKs. To keep a hosted pilot small, use the new per-integration requirements files only when needed. Resolve and lock actual versions on the target host; `constraints-tested.txt` is an inherited snapshot, not a universal lock or compatibility guarantee.

## Local setup and complete checks
```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements-test.txt
python -m playwright install chromium
python scripts/doctor.py --profile preview
python build.py
node --test tests/*.test.js
python -m pytest tests/test_*.py -q
python tests/studio_browser.py
python tests/sculpture_browser.py
python tests/intelligence_browser.py
python tests/depth_browser.py
```
Install FFmpeg with libopus using the approved OS package manager before Python codec tests. `CHROMIUM_PATH` may point to a known installed Chromium executable. Browser installation can require OS libraries; use the approved host procedure, not blind privileged commands. No tests above need a real provider key.

## One real hosted conversation
```sh
python -m pip install -r requirements.txt
cp .env.example .env   # only when .env does not already exist; never overwrite a working configuration
# Edit the operator-owned .env securely. Set OPENAI_API_KEY; keep the exact origin.
python scripts/doctor.py --profile hosted --env-file .env
bash scripts/start_gateway.sh
```
Open `http://localhost:8080` for the defaults. The safe preview is port 8000 and deliberately cannot activate voice. The launcher reads `.env`; running `python -m atlas_voice.server` directly does **not** load that file. The launcher sources it as shell code—inspect it and restrict its ownership/permissions. The offline doctor reads simple assignments without executing shell expressions.

### Core / selected voice
| Variable | Existing default / example | Meaning |
|---|---|---|
| `ATLAS_VOICE_PROVIDER` | `.env.example`: `openai`; bare Config: `personaplex` | Choose explicitly; restart to change. |
| `OPENAI_API_KEY` | empty | Hosted speech and optional editor key; server-only. |
| `OPENAI_REALTIME_MODEL` | `gpt-realtime-2.1` | Documented model ID checked for this handoff; account access still untested. |
| `OPENAI_REALTIME_VOICE` | `cedar` | Client/server supported list: cedar, marin, ash, sage, verse. Verify target availability. |
| `OPENAI_TRANSCRIBE_MODEL` | `gpt-transcribe` | Consultant input transcription; capture requires consent. |
| `ATLAS_ORIGIN` | `http://localhost:8080` | Exact scheme/host/port, no path. Must match browser, proxy and callbacks. |
| `ATLAS_BIND` / `ATLAS_PORT` | `127.0.0.1` / `8080` | Loopback in local mode. `8080` is the VibeApps manifest port when `ATLAS_PORT` is unset. `localhost` versus `127.0.0.1` in the browser is not interchangeable under exact Host/Origin checks. |
| `ATLAS_AUTH` | `local` | `local` for one trusted developer; `entra` for shared use; `vibeapps` for the three platform headers in `docs/VIBEAPPS_PACKAGING.md`. |
| `APP_BASE_PATH` | empty | Empty serves at `/`. `/run/atlas/` or `/run/atlas-dev/` is the VibeApps prefix. `vibeapps` requires one of those two. |
| `ATLAS_MAX_SECONDS` | `900` | Whole-interview cap; code accepts 30–900 seconds (the interview is at most 15 minutes). |
| `ATLAS_MAX_INTERVIEWS` | `1` | Concurrent interviews per gateway process, 1–100; one per signed-in user. Must be 1 for the stock PersonaPlex worker. With `ATLAS_MAX_SECONDS` this bounds worst-case hosted spend. |
| `ATLAS_MAX_SESSIONS` | `500` | Signed-in sessions (1 hour each) held by one process, 10–20000. Size from peak sign-ins per hour during a campaign; beyond it new sign-ins get HTTP 503. |
| `ATLAS_HANDSHAKE_TIMEOUT` | `90` | Ready timeout; code accepts 5–180 seconds. |
| `ATLAS_WIKI_ROOT` | `.env.example`: `./data/wiki`; bare Config: empty | Private durable vault; back up Markdown and SQLite together. |

VibeApps (`docs/VIBEAPPS_PACKAGING.md`) serves this same process under `APP_BASE_PATH` on `ATLAS_PORT`. Identity in that mode is only `X-Forwarded-User-Email`, `X-Forwarded-User-Name`, and `X-Forwarded-User-Id`. Sessions, locks, and throttles stay in memory. The wiki registry stays SQLite and the revisions stay local files. `atlas_voice/multiinstance.py` names the Postgres and Blob adapters and refuses to connect. Key Vault secret names are in that note. No values are stored here.

The OpenAI IDs are recorded from official model pages on 2026-09-26: https://developers.openai.com/api/docs/models/gpt-realtime-2.1 and https://developers.openai.com/api/docs/models/gpt-transcribe . This confirms documented identifiers, **not** a real request or access in your account. No provider model silently substitutes for a rejected configuration.

### Shared Entra + private Hindsight
Install `requirements-entra.txt` and `requirements-hindsight.txt` as needed.

| Variable | Required value / contract |
|---|---|
| `ENTRA_TENANT_ID` | Actual tenant UUID; do not invent one. |
| `ENTRA_CLIENT_ID` | Actual confidential web-app client UUID. |
| `ENTRA_CLIENT_SECRET` | Server-held secret from the authorized secret store. |
| `ENTRA_REQUIRED_ROLE` | Defaults to `ATLAS.Interview`. Assign it to allowed users. |
| `HINDSIGHT_URL` | Actual approved private service base URL; verified TLS outside loopback. |
| `HINDSIGHT_API_KEY` | Service key when required by the deployment. Blank is accepted by existing code, not approval for public anonymous service. |
| `HINDSIGHT_BANK_SECRET` | Stable random secret, at least 32 characters; never rotate blindly or banks become differently addressed. |

Register exactly `<ATLAS_ORIGIN>/auth/callback`. Configure independent `ATLAS.Review` and `ATLAS.Publish` assignments according to real authority. All app users also need the base interview role. Same-origin CSRF and secure session cookies are application requirements, not optional demo obstacles.

Run `python scripts/doctor.py --profile shared --env-file .env` after configuration. It checks local prerequisites only. Test at least two distinct Entra identities and a non-author reviewer. Local workspace switching is **not** that test. `scripts/wiki_access.py --help` explains operator story grants; stop the pilot gateway before operator maintenance that requires a consistent single-process vault.

Requested Hindsight source: https://github.com/mysticalsin/hindsight at `a921929a0e0ea82fb49da1daa0ca3e152e41fcc1`. Use `docs/SOURCE_LOCK.json` and the pinned repository's own deployment instructions. The server source/weights are not vendored in this small application ZIP.

### Kyutai voice route (selected for scale)
`ATLAS_VOICE_PROVIDER=kyutai`. Variables, voice licensing, GPU setup and acceptance are in `docs/KYUTAI_SETUP.md`. Doctor: `--profile kyutai`. `KYUTAI_STT_URL`/`KYUTAI_TTS_URL` are ws(s) base URLs (paths `/api/asr-streaming`, `/api/tts_streaming` are added). The API key is sent as the `kyutai-api-key` header.

### Analyst brain (live evidence for any voice layer)
`atlas_voice/analyst.py`. Consultant transcript segments go to a text LLM tool call (`record_details` only), are validated by `InterviewLedger`, and produce a deterministic next-probe guidance. Wired into the Kyutai route (`cascade.py`); PersonaPlex wiring pending (see `SCALE_PLAN.md` §3b).

| Variable | Contract |
|---|---|
| `ANALYST_CHAT_URL` | Full OpenAI-compatible chat-completions URL with tool calling, e.g. Workers AI `https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/ai/v1/chat/completions`, self-hosted vLLM, or OpenAI. HTTPS except loopback. |
| `ANALYST_MODEL` | Required with the URL, e.g. `@cf/openai/gpt-oss-120b` (candidate; confirm tool-calling behaviour in the bake-off). |
| `ANALYST_API_KEY` | Server-side key; never sent to the browser. |

### Hosting on Cloudflare (Tunnel + Access)
Selected hosting shape (2026-09-26): the unchanged gateway on one always-on host, published through a Cloudflare named tunnel with Cloudflare Access as an outer gate. Runbook and templates: `deploy/cloudflare/README.md`, `config.yml.example`, `atlas.env.example`, `atlas-gateway.service.example`. Requires `ATLAS_AUTH=entra`, loopback bind and `ATLAS_ORIGIN` equal to the public `https://` hostname pinned by `httpHostHeader`. Local mode is rejected off loopback by design. Check with `python scripts/doctor.py --profile cloudflare --env-file .env` (offline only).

### Cloudflare edge Worker (the live test deployment): zero-setup start and profile
The live site (`deploy/cloudflare-edge/`, docs/WOW_ZERO_CONFIG.md) needs nothing per person: sign in, press Start, tick one box, talk. Its variables are named (without values) as comments in `deploy/cloudflare-edge/wrangler.jsonc`; secrets are set with `npx wrangler secret put <NAME>` by Tony only. Everything below is unset by default, and a missing item never blocks the interview: the feature is absent, or `BLOCKED_EXTERNAL` in the admin view.

| Variable / decision | Contract |
|---|---|
| `DATA_MODE` | Unset = test mode: the "TEST DEPLOYMENT · SYNTHETIC DATA ONLY" banner, readiness `edge-deployment-test-data-only`, DNA push and pull `BLOCKED_EXTERNAL`, the DNA-export CSV accepts reserved test addresses only (`example.com`, `.test`, …). `production` only on a Mantu-owned Cloudflare account after Mantu IT approval and DPO sign-off on the six columns (email, name, first name, job title, N+1 name, N+1 email) and on the memory consent sentence. |
| `DIRECTORY_PUSH_SECRET` (secret) | DNA push, the recommended option: a DNA/HR job posts rows to `POST /api/directory/push` with this bearer secret; add a Cloudflare Access bypass for `/api/directory/push` only. Production mode only. |
| `SCIM_ENABLED` (ATL-125b) | `1` turns on the SCIM 2.0 endpoint `/scim/v2/` and the leaver lockout, only while `IDENTITY_SOURCE` is `entra` or `entra-direct`; unset or anything else means the endpoint is a 404 and no lockout check runs. Turning it off un-blocks people SCIM had deprovisioned (the check stops), so leave it on while the lockout is wanted. Add a Cloudflare Access bypass for `/scim/v2/*` only. See `handoff/decisions/ATL-125b-scim.md`. |
| `SCIM_TOKEN` (secret, ATL-125b) | The bearer secret Microsoft Entra provisioning sends (its "secret token"), at least 32 characters, one per deployment. Shorter or missing: the endpoint answers 503 naming `SCIM_TOKEN` (never the value). Rotate by changing it here and in the Entra provisioning blade. |
| `SCIM_TENANT` (ATL-125b) | The one tenant GUID SCIM provisions, which must also be in `ENTRA_TENANTS`. Anything else: 503 naming `SCIM_TENANT`. SCIM writes only this tenant; people of other allowed tenants are never blocked by it. |
| `RL_SCIM_BEARER_FAIL_HOUR` (ATL-125b follow-up) | Optional, default 20: failed SCIM bearers per client address per clock hour. Counted in the INTERVIEW object named `scim:<salted hash of CF-Connecting-IP>`; once reached, a failed bearer from that address gets 429 (with `Retry-After`) instead of 401 until the hour ends. The token is compared first: the right token is never throttled and never reaches the limiter, so failures by others on Entra's shared source addresses cannot hold up provisioning. If the limiter cannot answer, a failed bearer gets 401 and the log gets `SCIM:LIMIT_UNAVAILABLE`. |
| `RL_ADMIN_DSAR_HOUR` (ATL-125b follow-up 5) | Optional, default 10: calls per admin per clock hour to `POST /api/admin/subject-rights/export` and `/erase` (the export or erasure of a deprovisioned person). Every first call counts, including refusals for an active or unknown objectId, so the route cannot be used to probe who is a leaver; the later pages of one export (a `cursor` in the body) have their own allowance of 200 per hour, as on `/api/me/export`. Over the limit: 429 with `Retry-After` and a `RATE:ADMIN_DSAR` line. |
| `ADMIN_ERASE_GRACE_DAYS` (ATL-125b follow-up 5 review) | Optional, default 30, a whole number from 0 to 3650 (anything else is the default): days after a SCIM deactivation (`active` set to false) before `POST /api/admin/subject-rights/erase` may erase that person, so a mistaken removal in Entra can still be undone. Inside the wait the erasure is 409 `grace_period` (with `graceDays`); export is never held back, and a record Entra deleted never waits. The time is the `scim_users.deactivated_at` column, set when `active` flips to false and cleared when it flips back; a record deactivated before that column existed has no time and waits until it is deactivated again or deleted. |
| `DNA_PROFILE_URL`, `DNA_AUTH_HEADER`, `DNA_FIELD_MAP`, `DNA_API_KEY` (secret) | DNA pull, shape **ASSUMED** (not confirmed by Mantu IT): https template with one `{email}` or `{oid}`, header name (default `Authorization`), JSON field map, and the full header value. Never called when push is set. Production mode only. |
| DNA export CSV | An admin uploads it in Insights → People directory; only the six approved columns leave the browser. Real exports only in production mode. |
| Microsoft Graph directory (ATL-125b) | `DIRECTORY_SOURCE=graph` selects it (unset = DNA, unchanged). Variables `GRAPH_TENANT` (a GUID also listed in `ENTRA_TENANTS`), `GRAPH_CLIENT_ID`, optional `GRAPH_REFRESH_HOURS` (1 to 720, default 24); secret `GRAPH_CLIENT_SECRET` (`wrangler secret put`). IT creates an Entra app registration with the application permission `User.Read.All` and admin consent (UNVERIFIED whether `User.ReadBasic.All` is enough for the manager). Production data mode only. Status `{status, needs}` (names only) under `graph` in `GET /api/admin/integrations`; test with `POST /api/admin/integrations/graph/test` (10 per hour, `RL_GRAPH_TEST_HOUR`). See `handoff/decisions/ATL-125b-graph.md`. |
| `ATLAS_HOME_URL` (build time) | Overrides the live address baked into saved HTML copies (their one "Open ATLAS" link). Default: `vars.ORIGIN` in `wrangler.jsonc`. Must match `^https://[a-z0-9.-]+$`, else empty. |
| Teams | Connected once `TEAMS_APP_ID`, `TEAMS_TENANT_ID` and the secret `TEAMS_BOT_SECRET` are set; `TEAMS_ENABLED` is gone and `TEAMS_BOT_APP_ID` defaults to `TEAMS_APP_ID`. With `LIBRARY_ROUTING=tenant`, `TEAMS_TENANT_ID` must equal `ATLAS_SYSTEM_TENANT` (case ignored): otherwise both Teams paths answer 503 `TEAMS_TENANT_MISMATCH`, and while it is set and different the tenant migration refuses start and restart with 409 `TEAMS_TENANT_MISMATCH` (decided 2026-12-10). |
| CRM (ATL-120/121) | One CRM per deployment, chosen by `CRM_PROVIDER` = `dynamics`, `salesforce`, `hubspot`, `odoo` or `rest`; unset means off. A selected provider with a missing or unaccepted setting is `BLOCKED_EXTERNAL` and names the settings (never a value). No fallback to another provider. `CRM_WRITE_ENABLED=1` (exactly) reports the `notes.write` capability; no route writes yet. Every base URL must be https with no credentials or port; a host outside the provider's pattern is refused (`host_refused`). Read routes: `GET /api/crm/accounts`, `GET /api/crm/opportunities` (pre-sales, reviewer, admin; 60 per person per hour, `RL_CRM_HOUR`); admin status `GET /api/admin/integrations`; admin connection test `POST /api/admin/integrations/crm/test` (10 per admin per hour, `RL_CRM_TEST_HOUR`). Nothing has been called against a live vendor. |
| CRM: Dynamics 365 Sales | Settings `DYNAMICS_URL` (`https://<org>.crm*.dynamics.com`), `DYNAMICS_TENANT_ID`, `DYNAMICS_CLIENT_ID`; secret `DYNAMICS_CLIENT_SECRET`. IT creates: an Entra app registration with a client secret, and a Dataverse application user for it (no paid licence) with a custom security role that can read Account and Opportunity (and create Note, only if write is ever enabled). Token from `login.microsoftonline.com/<tenant>/oauth2/v2.0/token`, scope `<DYNAMICS_URL>/.default`. UNVERIFIED: the `opportunities` entity set name; confirm on `<DYNAMICS_URL>/api/data/v9.2/`. |
| CRM: Salesforce | Settings `SALESFORCE_DOMAIN` (My Domain host, `*.my.salesforce.com`, no scheme), `SALESFORCE_CLIENT_ID`; secret `SALESFORCE_CLIENT_SECRET`. IT creates: an External Client App with the OAuth client credentials flow enabled and a dedicated API-only integration user as its run-as user (read on Account and Opportunity; create ContentNote and ContentDocumentLink only if write is ever enabled). API version `v68.0` is a code constant. UNVERIFIED: the REST paths (`/query`, `/sobjects/...`) and the token lifetime. |
| CRM: HubSpot | Secret `HUBSPOT_SERVICE_KEY` only. IT creates: a service key in HubSpot with the object scopes read on companies and deals (plus notes write only if write is ever enabled). Host is fixed `api.hubapi.com`; API date version `2026-09` is a code constant. UNVERIFIED: wildcard `CONTAINS_TOKEN` name search, the `associations.company` deal filter, note-to-deal association type 214. |
| CRM: Odoo | Settings `ODOO_URL` (https, any public host), optional `ODOO_DATABASE`; secret `ODOO_API_KEY`. IT creates: an Odoo 19+ API key for a user with read on Contacts and CRM (post on leads only if write is ever enabled). Needs the Custom plan; keys expire within 3 months, so rotate the secret. JSON-2 only (no XML-RPC or JSON-RPC). UNVERIFIED: `message_post` internal notes, won read from probability 100, lost read from an archived lead. |
| CRM: Generic REST (read only) | Settings `CRM_REST_BASE` (https, public host), `CRM_REST_ACCOUNTS_PATH`, optional `CRM_REST_OPPORTUNITIES_PATH`, optional `CRM_REST_AUTH_HEADER` (default `Authorization`, sent as `Bearer <token>`; another name carries the raw token), `CRM_REST_FIELD_MAP` (JSON of dotted paths, validated); secret `CRM_REST_TOKEN`. IT supplies an API that answers `GET <path>?q=&limit=` (opportunities also `&accountId=`) and `GET <path>/<id>`, or a thin shim. Never writes. |
| `AI_KEYS_SECRET` (secret, ATL-130) | Encrypts the AI provider keys an admin of the operator tenant enters in `/api/admin/ai/providers` (AES-GCM, HKDF-derived per provider). At least 32 characters, `wrangler secret put`, by Tony. Missing or shorter: the vault is `BLOCKED_EXTERNAL` naming `AI_KEYS_SECRET`, no key can be saved, and `OPENAI_API_KEY` / `GEMINI_API_KEY` still work. Rotating it makes stored admin keys unusable (`usable: false`, `AI_KEYS:DECRYPT_FAILED`); the env key is used until an admin enters the key again. Sandbox only: see `docs/INTEGRATIONS.md` and `handoff/decisions/ATL-130-admin-ai-providers.md`. |
| `AI_PROCESSORS_APPROVED` (ATL-130) | Comma list of AI providers (`openai`, `google`) with a signed processor decision. Unset by default. The admin view shows those engines as `approved`, the rest as `sandbox`; it opens no consultant-interview path by itself. |
| `RL_AI_KEYS_HOUR` (ATL-130) | Per-admin hourly budget of AI key set, removal and connection test (default 20). Reading the status costs nothing. |
| `RL_AI_LIVE_HOUR` (ATL-130) | Per-admin hourly budget of live voice showcase tickets (`POST /api/admin/ai/live/ticket`, default 10). Each ticket opens at most one sandbox session of at most 5 minutes. |
| Entra name claims | `entra/enable_entra.sh` appends `name`, `given_name`, `family_name` after the identity claims (Access trims from the end). Mantu IT adds the `given_name`/`family_name` optional claims. |
| Removed | `SPOKEN_ASK` and `PDF_BRIEFS` (replaced by D1 and D2), `TEAMS_ENABLED`. |
| **D1** spoken Ask (Tony confirms) | A code constant, `SPOKEN_ASK_APPROVED` in `deploy/cloudflare-edge/src/features.js`, `true` in this tree (D1 recorded as approved on 2026-09-29; set it back to `false` and spoken Ask is simply absent). A voice question in Ask asks for consent at the moment of use ("Allow this time" / "Always allow for me", stored in the profile, revocable), shows "Don't say client names" and a recording indicator on every recording, and the Worker checks the consent before transcribing. |
| **D2** PDF briefs (recorded) | PDF briefs follow bids. Workers AI `toMarkdown` on a PDF is text extraction (re-verified 2026-09-29), run with PDF metadata off; images stay refused; a scanned PDF with no text gets an explicit message. Re-check at each dependency review. |

Private memory stays in the one consent sentence whenever `HINDSIGHT_API_KEY` is set and the person's memory switch is on; without the key the sentence and the switch are absent.

### Optional NVIDIA / Riva route
Use `ATLAS_VOICE_PROVIDER=personaplex`; follow `docs/NVIDIA_SETUP.md`. Run `doctor.py --profile nvidia` for local prerequisite checks. Hosted credentials do not create a NVIDIA service.

| Variable | Contract |
|---|---|
| `PERSONAPLEX_WS_URL` | Defaults to dedicated `ws://127.0.0.1:8998/api/chat`; no public raw worker. |
| `PERSONAPLEX_VOICE` | Default `NATM1.pt`; allowed natural preset list in `config.py`. |
| `FFMPEG` | Executable name/path, default `ffmpeg`; libopus required for NVIDIA codec. |
| `RIVA_URI` / `RIVA_SSL` | Actual `host:port`, default SSL true; remote Riva needs TLS. |
| `RIVA_API_KEY`, `RIVA_FUNCTION_ID`, `RIVA_MODEL` | Actual deployment-specific metadata/model; do not guess values. |
| `NOTES_CHAT_URL` | Full approved chat-completions URL for optional exact-excerpt assignment. |
| `NOTES_MODEL` / `NOTES_API_KEY` | Required actual model with that URL; key when required. |

Riva capture is separately consented; without it PersonaPlex can converse but does not supply a consultant transcript. These optional integrations are not equivalent to the hosted live tool ledger.

### Optional narrative and matching
| Variable | Contract |
|---|---|
| `STORY_EDITOR_MODEL` | Empty disables external rewriting. Operator selects an approved structured-output model. Uses `OPENAI_API_KEY`. |
| `TYPESAFE_API_KEY` | Server-only TypeSafe authorization. Missing key must never produce a fabricated score. It enables five paths (story rating, private-memory relevance, the next-question ranker, project classification, bid ranking) plus the admin connection test; **only story rating asks per-owner consent** (`jevRating`). See `docs/INTEGRATIONS.md` "TypeSafe (JEV)". |
| `JEV_MODEL` | Example candidate `jev-1.13.0`; confirm API/account availability. Not claimed as latest. Story rating does **not** read it: it pins `jev-1.13.0` in `rating.js`, so setting `JEV_MODEL` for another path never re-pins story rating or invalidates its calibration. |
| `SCORING_BACKEND` | ATL-83. `typesafe` (default, unchanged behaviour) or `kev`. Anything else is refused and every scoring path falls back as it does with no key. One helper (`src/scoring-backend.js`) resolves URL, key, model and headers for all six call sites. See `handoff/decisions/ATL-83-scoring-backend.md`. |
| `LIBRARY_ROUTING` | ATL-107. `global` (default; unset or blank is the same): every LibraryStore call goes to the object named `global`, exactly as before. `tenant`: the object is `tenant:<verified tenant id>`; a request with no verified tenant is refused 403, except in the no-Entra sandbox (`ATLAS_TENANT_ISOLATION=local-synthetic`) where it goes to `global`. Anything else is refused: 503 `LIBRARY_ROUTING`, a config log line, and the cron runs nothing. **Do not set `tenant` on a deployment whose data is still in `global` until the ATL-108 migration has copied it (or Tony chose a fresh start):** the tenant objects start empty. See `handoff/decisions/ATL-107-108-tenant-stores.md`. |
| `ATLAS_MAINT_ROWS` (migration use) | ATL-108. The migration copy reads at most this many rows per slice from the source (the maintenance job budget); a slice also stops after 8 s and stores its cursor. No new variable was added: the migration is driven by the admin routes `POST /api/library/admin/migration/start`, `restart`, `unfreeze` and `GET .../migration[/<tenant>]` and runs only while `LIBRARY_ROUTING` is `global`. The source object is read-only (503 `LIBRARY_READ_ONLY`) from start until an admin lifts it. |
| `ATLAS_MIGRATION_ENABLED` | ATL-108. Default off (unset). Exactly `1` allows the migration write routes (`POST /api/library/admin/migration/start`, `restart`, `unfreeze`); `true`, `yes`, ` 1 ` and anything else keep them refused (409 `MIGRATION_DISABLED`). They also need an admin of the `ATLAS_SYSTEM_TENANT` tenant (403 `MIGRATION_SCOPE` otherwise; nobody when that is unset; the no-Entra local sandbox is allowed), because a run freezes the one shared object for every tenant. Other tenants' admins can read only their own run, as a summary. Turn it on for staging runs only, and off again afterwards; production needs Tony's decision. See `handoff/decisions/ATL-107-108-tenant-stores.md`. |
| `ATLAS_RESTORE_ENABLED` | ATL-112. Default off (unset). Exactly `1` allows the real point-in-time restore of one LibraryStore object (`POST /api/library/admin/restore`); `true`, `yes`, ` 1 ` and anything else keep it refused (409 `RESTORE_DISABLED`). The dry run, status, reconcile and witness routes work with it off. Leave it off except during a drill or an approved recovery, then turn it off again. A restore deletes everything written to that object after the recovery point, including erasures; read `docs/RESTORE_RUNBOOK.md` first. With one shared library object (`LIBRARY_ROUTING` global), only an admin of the `ATLAS_SYSTEM_TENANT` tenant may restore it (403 `RESTORE_SCOPE` otherwise; nobody when that is unset). |
| `RL_RESTORE_HOUR` | ATL-112. Optional, default 6: restore routes (dry runs and restores) per admin per hour. |
| `ATLAS_REGISTRY_SLICE` | ATL-107. Optional, 1 to 50, default 10: how many tenant objects one registry alarm ensures. |
| `JEV_BASE_URL` | Optional, typesafe only. Default `https://api.typesafe.ai/v1/systemone`. Must be https with no credentials, query or fragment. |
| `KEV_BASE_URL` | Required when `SCORING_BACKEND=kev`. A full `/v1/systemone` URL, https, no credentials, query or fragment (the check refuses anything else). |
| `KEV_API_KEY` | Server-only Bearer key for the Kev server (name only here; value from the secret store). Not the same as `TYPESAFE_API_KEY`: a TypeSafe key never configures Kev. |
| `KEV_MODEL` | Model id sent to Kev on every route. Default `kev-4b`. Story rating's `jev-1.13.0` pin applies to typesafe only. |
| `KEV_ALLOW_NO_KEY` | `1` lets Kev run without a key (no Authorization header). **Dev only**, for a local Kev on loopback; never set it where `DATA_MODE=production`. |
| `KEV_PROCESSOR_APPROVED` | `1` only after Kev is an approved processor (`docs/privacy/PROCESSORS.md`, currently pending). With `SCORING_BACKEND=kev` and `DATA_MODE=production` and this unset, scoring is refused (not configured), not silently routed. |

JEV's four required brief fields are `problem`, `buyer`, `constraints`, `desired_outcome`. Only current eligible `customer-anonymized` stories enter this route after explicit consent. The Graphify consumer has no runtime environment variable because native Graphify execution is not part of this application.

## Common mistakes
| Symptom | Check |
|---|---|
| Orb works, no voice | A static file/preview has no voice backend. Open the configured gateway; verify credentials and model readiness. |
| HTTP 403 | Exact Host/Origin, CSRF and correct session; do not disable protections. |
| Voice key appears ignored | Launcher sources `.env`; a direct module launch only sees exported environment. Check explicit provider selection. |
| Busy interview | One active session per gateway; end it or wait. Do not add replicas as a workaround. |
| Cannot approve a story | Author is not allowed to self-approve; reviewer needs Entra role **and** story access; missing source/unknowns also block. |
| Hindsight changes not visible | Distinct authenticated subject, stable bank secret, actual SDK/fork compatibility and explicit save/recall consent. |
| JEV returns no match | May be correct: no eligible record, no shortlist overlap, poor fit or unresolved evidence/date/confidence. |
| Vault lost after redeploy | Configure a private persistent path and joint backup/restore; ephemeral container storage is not durability. |

## Talker model, capacity and rollback (ATL-72, reversed by ATL-110)
**Decision (Tony, 2026-12-09, later the same day):** the production talker is `@cf/meta/llama-3.3-70b-instruct-fp8-fast` (Llama 3.3 70B, a non-paid model: 300 requests a minute per account). It reverses the ATL-72 default. The reason is the rate limit: `@cf/deepseek-ai/deepseek-v4.1-flash-1017` is a paid model capped at 20 requests a minute per account (50 with prepaid AI Gateway credits), which carries about 7 interviews at once (limit x 0.8 / 2.2 talker calls per session a minute) against a peak of 63 to 125 (`handoff/SCALE_PLAN_100K.md` section 6).

- Live talker: `TALKER_MODEL` in `deploy/cloudflare-edge/wrangler.jsonc` (Llama). The Studio's `DEFAULT_V0.talker.model` is Llama too.
- DeepSeek is **sandbox only**: it stays in the Studio talker list so an admin can compare it in simulate and eval, and `validate({ forPublish: true })` rejects it. The adapter keeps `reasoning_effort: "none"`, drops reasoning deltas and `<think>` spans, so a sandbox or live DeepSeek call speaks answer text only.
- To try DeepSeek on the live path anyway (a comparison, not a default): set `TALKER_MODEL=@cf/deepseek-ai/deepseek-v4.1-flash-1017`, `PREPAID_AI_GATEWAY=1` only if prepaid credits are loaded, and a `VOICE_GATE_CAP` the model can carry (7, or 18 prepaid). The guard below refuses the combination otherwise. Rollback is the same variable back to Llama.
- **Capacity guard** (`src/talker-capacity.js`, pure): `talkerCapacity(model, env)` knows Llama 300 rpm and DeepSeek 20 rpm (50 with `PREPAID_AI_GATEWAY=1`); any other model has no documented limit and is refused as a default. Talker calls per session per minute are 2.2 (assumed, `TALKER_CALLS_PER_SESSION` overrides until the `voice_runs` counters measure it). A default talker is refused when `limit x 0.8 / calls per session` is below the gate cap.
- **Gate cap:** `VOICE_GATE_CAP` (a positive integer) when set; otherwise the minimum over the text-generation pool and nova-3 speech to text (720 rpm, 2.5 calls: 230). Workers AI default limits apply per task type, so the Llama talker (2.2 calls per session a minute) and the gpt-oss-120b analyst (2 calls) share one 300 rpm pool: floor(300 x 0.8 / 4.2) = 57 today. A paid talker such as DeepSeek has its own per-model limit (20 rpm: 7 sessions). Raise `VOICE_GATE_CAP` only after Cloudflare grants a higher limit.
- **Where the guard runs:** `/api/voice` returns a typed 503 `TALKER_CAPACITY` before any object is touched when the voice gate is bound and the talker cannot carry the cap; Studio publish returns 409 `talker_capacity`. `test/talker-capacity.test.js` also runs the guard on the shipped wrangler values, and `deploy.sh` runs the tests first.
- The Studio's config `talker.model` (DEFAULT_V0 and drafts) is separate from the env var and drives Studio simulate and eval and the next published version.
- A 429 surfaces as `reply_error` with `code 429, name rate_limited` and no provider text; the single retry waits out `TALKER_RATE_BACKOFF_MS` (default 1500).
- Tony: Cloudflare's Custom Requirements Form (Workers AI limits page) raises the account limits; the plan sizes it for about 250 concurrent sessions (text generation about 1,050 rpm).

## Voice admission gate (ATL-109)
`VoiceGate` (`src/voice-gate.js`, logic in `src/voice-gate-core.js`) is one global Durable Object (`idFromName('gate')`, binding `VOICE_GATE`, migration tag `v3` with `new_sqlite_classes`). Workers AI limits are per account, so one gate serves every tenant. The Worker asks it before the voice WebSocket is upgraded (`/api/voice`).

- **Cap:** `VOICE_GATE_CAP` when set, else the derived minimum over talker, analyst and speech to text (`src/talker-capacity.js`, 57 with the Llama default). Lowering it never cuts a live interview; new starts wait.
- **Leases:** id (a hash of the person's object name, never an email), tenant, issuedAt, heartbeat, token. TTL 20 minutes; the Interview object heartbeats every 60 seconds while the session is alive and releases when the session ends or the socket closes. An expired lease is reclaimed. A person who starts again in a new window gets a new token; the replaced window's release changes nothing.
- **Queue and fairness:** FIFO with position. While another tenant waits, no tenant holds more than 60% of the cap. A waiting client that stops asking for 2 minutes leaves the line. Sandbox sessions count against the cap (same account limits) and admins see the same wait message.
- **What the client gets above the cap:** over the WebSocket one frame `{"type":"queued","position":N,"etaMinutes":M}` then close 1013 reason `queued`; as plain HTTP, a 429 JSON with `code: "queued"`. The estimate is position x 15 minutes / cap, rounded up. The browser shows "All interview lines are busy. You are number N, expected wait about M minutes. Nothing is lost." with Retry. If the gate itself is down: 503 `GATE_UNAVAILABLE`, no interview started.
- **Workers AI 429 mid-session:** one backoff retry (the talker cooldown and the session's single retry), then the existing honest voice-failed path; counted as `rate_limited` in the `voice_runs` counters.
- State lives in the object's storage and survives an eviction. No gate binding (local dev, tests) means no gate.

## Story vectors in Cloudflare Vectorize (ATL-104)
Full design, limits and deploy steps: `handoff/decisions/ATL-104-vectorize.md`. Tony approved Vectorize on 2026-12-09.

| Name | Where | Contract |
|---|---|---|
| `VECTORS` | `wrangler.jsonc` `vectorize: [{ binding: "VECTORS", index_name: "atlas-stories" }]` (shipped **commented out**: a deploy fails if the index does not exist) | The Vectorize index binding, inside the LibraryStore Durable Object. Absent = every read uses the SQLite scan, as before ATL-104. |
| Index `atlas-stories` | created by Tony: `npx wrangler vectorize create atlas-stories --dimensions=1024 --metric=cosine` | 1024 dimensions = `@cf/baai/bge-m3` (`EMBED_MODEL`). Cosine. Two metadata indexes, created before any vector is written: `published` (boolean), `status` (string). |
| `EMBED_DIMENSIONS` (optional var) | `wrangler.jsonc` vars | Only if `EMBED_MODEL` changes to a model with other dimensions; default 1024. A vector of another length is dead-lettered, never sent. |
| Namespace | code | One per tenant: `t` + 40 hex of a SHA-256 of the tenant id. The raw tenant id never reaches Vectorize. |
| Per-vector metadata | code | `{ status, published }` only. No title, client name, text or email. |
| Read switch | per tenant, automatic | A tenant reads through Vectorize only after its backfill is queued **and** pushed (`GET /api/library/admin/vectors`, admin: `ready: true`, `pending: 0`, `dead: 0`). Until then, or if Vectorize fails, the SQLite scan answers. |
| Backfill and drain | cron (daily) and after each committed write | Bounded: 500 stories per slice, 10 slices per run, backoff 30 s doubling to 1 h, dead-letter after 8 failures. Also the `vector-sync` job on the ATL-105 alarm: one slice (at most `ATLAS_MAINT_ROWS`, capped at 500) per alarm while work is pending, then every 15 minutes. |
| Rollback | comment the `vectorize` line out and deploy | Reads return to the scan; `vector_*` tables stay inert. |

## Maintenance jobs on the LibraryStore alarm (ATL-105)
Optional Worker vars (all numbers, read by `LibraryStore` as `this.env`; out of range falls back to the default):
- `ATLAS_MAINT_ROWS` (default 2000, 50 to 20000): rows read or written per job per alarm. An audited write counts as 10.
- `ATLAS_MAINT_MS` (default 200, 20 to 5000): the alarm stops starting new jobs once it has run twice this long.
- `ATLAS_MAINT_GAP_MS` (default 1000, 100 to 600000): wait before the next slice of an unfinished job.
The daily cron only makes sure the job rows and the alarm exist. `GET /api/library/admin/chain` shows the chain state; after damage an admin clears it with `POST /api/library/admin/chain/acknowledge` `{reason}` once a clean full pass has run (see `handoff/decisions/ATL-105-106-maintenance.md`).

### Erasure, retention and export budgets (ATL-106)

No new environment variables. The retention job and the `erase-audit:<token>` job use the maintenance budget above (`ATLAS_MAINT_ROWS`, `ATLAS_MAINT_MS`, `ATLAS_MAINT_GAP_MS`). Constants: `AUDIT_INLINE_ROWS` 2,000 (rows of the audit trail an erase call reads before the rest continues as a job), export page size 2,000, export audit scan 20,000 rows a page. Continuation pages of `GET /api/privacy/export?cursor=` use the limiter bucket `me-export-page` (200 an hour per person); the first page keeps `me-export` (5 an hour).

### Cloudflare edge: direct Entra sign-in and the read API (ATL-124, ATL-125; wired, not enabled, nothing run against a live tenant)
Worker settings (`deploy/cloudflare-edge`). Values live in the Cloudflare dashboard or `wrangler secret`, never in the repository.

| Name | Kind | Contract |
|---|---|---|
| `IDENTITY_SOURCE` | var | unset = Cloudflare Access (default, unchanged). `entra` = Entra claims carried by Access. `entra-direct` = the Worker signs people in with Entra itself (code + PKCE) and identity comes only from its signed session cookie; the Access header is ignored. Both Entra values mean `tid:oid` identity and the same tenant and role rules. |
| `ENTRA_CLIENT_ID` | var | App registration client id (also the `aud` of id tokens). Needed by `entra-direct`, and as the API audience unless `ATLAS_API_AUDIENCE` is set. |
| `ENTRA_CLIENT_SECRET` | secret | Confidential-client secret, used only for the code exchange. `entra-direct` only. |
| `SESSION_SECRET` | secret | 32 or more characters; HMAC key of the session and sign-in cookies. `entra-direct` only. |
| `ENTRA_TENANTS` | var | Comma list of allowed tenant GUIDs. Needed by `entra-direct` and by the API/MCP routes. |
| `ENTRA_REQUIRED_ROLE` | var, optional | App role a person must hold to sign in (same rule as `entra`). |
| `ENTRA_SESSION_TTL_SECONDS` | var, optional | Session lifetime, default 28800 (8 h), 60 to 604800. No refresh token is requested or stored; a person signs in again after it. |
| `ENTRA_ELEVATED_MAX_SECONDS` | var, optional | entra-direct: a session that grants admin, reviewer or presales must sign in again after this many seconds (default 3600, at least 300, at most the session TTL), so a role removed in Entra stops working within that time. |
| `ENTRA_SIGNOUT` | var, optional | `entra`: logout also ends the Microsoft session (and the person's other Microsoft web sign-ins in that browser); `post_logout_redirect_uri` `https://<atlas-host>/` must be registered. Default: ATLAS only. |
| `ATLAS_API_AUDIENCE` | var, optional | `aud` accepted for API and MCP access tokens, comma list; defaults to `ENTRA_CLIENT_ID`. |
| `ATLAS_API_SCOPE`, `ATLAS_API_APP_ROLE` | var, optional | Delegated scope (default `Atlas.Read`) and app role for app-only callers (default `ATLAS.Api.Read`). |
| `ENTRA_MCP_AUTHORITY`, `MCP_ALLOWED_ORIGINS` | var, optional | Override of the authorization server URLs in the OAuth metadata; extra browser origins allowed on `/mcp`. |

- `entra-direct` with any of `ENTRA_CLIENT_ID`, `ENTRA_CLIENT_SECRET`, `SESSION_SECRET` (32+ characters) or `ENTRA_TENANTS` missing answers 503 `ENTRA_CONFIG` listing the missing setting names and signs nobody in.
- `/api/v1/*`, `/mcp` and `/.well-known/oauth-protected-resource` authenticate with an Entra bearer token only, never read a cookie, send no CORS header, and answer 503 `{ "error": "not_configured", "needs": [names] }` until `IDENTITY_SOURCE` is `entra` or `entra-direct` and `ENTRA_TENANTS` and `ATLAS_API_AUDIENCE` (or `ENTRA_CLIENT_ID`) are set. `ENTRA_REQUIRED_ROLE` applies to people calling through a client exactly as on the page. Set `ATLAS_API_AUDIENCE` to a different app id from the sign-in app; tokens that carry a sign-in `nonce` are refused as API tokens either way.
- `CRM_TENANT` (var): the Entra tenant GUID the single CRM belongs to. Required when `ENTRA_TENANTS` lists more than one tenant (the CRM shows Needs IT until it is set); when set, people in any other tenant get 403 `crm_tenant` on the CRM routes.
- In `entra` and `entra-direct` only, an unset `ATLAS_ADMIN_ROLES`, `ATLAS_REVIEWER_ROLES` or `ATLAS_PRESALES_ROLES` defaults to `ATLAS.Admin`, `ATLAS.Reviewer`, `ATLAS.Presales`. A value you set (even an empty or different one) wins. Access mode has no default.
- Entra app registration: redirect URI `https://<atlas-host>/auth/callback` (exact), web platform, no implicit grant; see `handoff/decisions/ATL-125-entra-direct.md`.
