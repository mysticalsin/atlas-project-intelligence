# ATLAS integrations

## Roles
- Access mode: `ADMIN_EMAILS`, `REVIEWER_EMAILS` (comma separated, verified sign-in email). Everyone else is a consultant.
- Entra mode (`IDENTITY_SOURCE=entra`, or `entra-direct` where the Worker signs people in itself): app roles `ATLAS.Admin`, `ATLAS.Reviewer`, `ATLAS.Presales` (the defaults when the `ATLAS_*_ROLES` settings are unset; a set value wins); the library identity is `tid:oid`.
  Email lists are ignored in Entra mode.
- The N+1 named on a record can validate that record. Record people (owner, listed consultants, N+1) and reviewers see
  client details; everyone else sees published references with client details removed and scrubbed.
- External confirmer (Access mode only): a verified email listed exactly in `EXTERNAL_EMAILS` (never a domain rule). It
  reaches only `GET /confirm`, a reduced `/api/bootstrap`, `GET /api/library/confirmations/inbox` and
  `POST /api/library/confirmations/:id`; `GET /` answers 303 to `/confirm` and everything else 403. Unset by default.
- Gap requests (F2) and claim confirmations (F3) authorise people by the Access-verified email, so they run in Access
  mode only; with `IDENTITY_SOURCE=entra` their words answer 404 and their `features` flags are false.

## Read API, MCP server and direct Entra sign-in (ATL-124, ATL-125): wired, not enabled
Routes the Worker answers before its Access or session check, each with its own Entra authentication:
- `GET /.well-known/oauth-protected-resource`, `GET /api/v1/openapi.json`, `GET /api/v1/stories`, `GET /api/v1/stories/{id}`, `POST /api/v1/match`, `POST /mcp`: Entra bearer tokens only (no cookie, no CORS), and only when `IDENTITY_SOURCE` is `entra` or `entra-direct` (people are keyed on `tid:oid`, never an email claim). `ENTRA_REQUIRED_ROLE` applies as on the page. Callers see what the page would show that identity (an app-only caller: published, masked stories of its own tenant). 503 `not_configured` with the missing setting names until configured. Limits: 120 calls per hour per caller (API and MCP together), match also 30 per hour.
- Only when `IDENTITY_SOURCE=entra-direct`: `GET /auth/login`, `GET /auth/callback`, `POST /auth/logout`. In any other mode `/auth/*` is not a route.

**When Cloudflare Access protects the host, IT must add an Access bypass (or service-auth) policy for exactly** `/api/v1/*`, `/mcp` and `/.well-known/oauth-protected-resource`, and in `entra-direct` also `/auth/*`. These routes do their own Entra authentication, so Access must not put its own login in front of them. Nothing else gets a bypass. In `entra-direct` the Worker does the sign-in, so the page itself no longer needs Access in front of it (decide with IT whether to keep it as an outer layer; if kept, the page needs its own sign-in exception for `/auth/*`).

The read-only kill switch (`ATLAS_READ_ONLY`) also answers 503 to `POST /mcp` and `POST /api/v1/match`; `ATLAS_BLOCKED_SUBS` blocks a delegated or app caller by the same pseudonym as the page.

## SCIM 2.0 provisioning (ATL-125b): built, not enabled
A leaver removed in Microsoft Entra is locked out of ATLAS the same day and their open invitations are closed. `/scim/v2/` is answered before the Access or session check with its own bearer secret (`SCIM_TOKEN`, at least 32 characters; Entra's "secret token"), only when `SCIM_ENABLED=1` and `IDENTITY_SOURCE` is `entra` or `entra-direct` (otherwise 404), for the one tenant in `SCIM_TENANT`.
- Resources: `GET /ServiceProviderConfig`, `/ResourceTypes`, `/Schemas`; `GET /Users` (filter `userName eq "x"` or `externalId eq "x"` only, anything else 400 `invalidFilter`), `GET|PUT|PATCH|DELETE /Users/{id}`, `POST /Users`; `GET /Groups` is an empty list. Content type `application/scim+json`; bodies at most 64 KB.
- `externalId` must be the Entra `objectId`; it becomes the ATLAS person key `tid:oid` and never changes for a record. ATLAS stores only: its own id, tenant, objectId, userName, displayName, active, deleted, two timestamps.
- `active=false` or `DELETE`: that person is refused on every page, session, API and MCP request with the same `BLOCKED` answer as the kill switch, within 60 seconds on any isolate (at once on the one that took the SCIM call), and their open invitations and pending outreach are closed. `active=true` restores access; invitations stay closed.
- The daily jobs (six-month update scan, staffing due dates), the staffing CSV import and the project-management webhook create no new invitation or outreach for a deprovisioned person of `SCIM_TENANT` (matched by userName and the profile sign-in address, unless an active record holds that address as its userName); the count is `scimSuppressed`.
- An interview already running when the person is deprovisioned is stopped at a client message within about two minutes, with the same `BLOCKED` message.
- The person's SCIM record is in their data export (`scim`); erasure keeps the objectId, flags and times as the lockout tombstone and removes the displayName, and also the userName once the person is deprovisioned (while active, Entra needs the userName to find the record).
- After `RL_SCIM_BEARER_FAIL_HOUR` (default 20) failed bearers in an hour from one address, further failed bearers from it get 429 instead of 401; the right token is never throttled and successes are not counted.
- A deprovisioned person is refused on `/api/me/export` and `/api/me/erase` like everywhere else, so an admin runs their export or erasure: `POST /api/admin/subject-rights/export` with `{ "objectId": "<Entra objectId>" }` (optional `"cursor"` for the next page) and `POST /api/admin/subject-rights/erase` with `{ "objectId": "...", "confirm": true }`. Admin role, same Origin and CSRF header as the page, `RL_ADMIN_DSAR_HOUR` (default 10) per admin. Only for the admin's own verified tenant when it is `SCIM_TENANT`, and only for an objectId whose SCIM record there is deprovisioned or deleted: an active person is 409 `SUBJECT_ACTIVE` (they use self-service), an unknown objectId 404 `SUBJECT_UNKNOWN`, another tenant 403 `SCIM_TENANT`, SCIM off 404 `SCIM_OFF`, a SCIM record that cannot be read 503 `SCIM_UNAVAILABLE` (nothing runs). The answer is exactly the person's own export or erasure answer (same stores, same sections); erasure keeps the SCIM objectId tombstone, so the lockout stays. Each call leaves one hash-chained library audit row (`admin subject export` / `admin subject erasure`, actor `admin:<pseudonym>`, `subj=<pseudonym> n=<count>`, never content) and an `admin_subject_rights` security line; an export whose audit row cannot be written is 503 `AUDIT_UNAVAILABLE` and is not released. The erasure row also records the full outcome as numbers and flags (items held for the DPO, erased, audit pending or refused, rows by address skipped, and the second store's erased flag, rows, holds and audit flags). Erasure of a deprovisioned (not deleted) person waits `ADMIN_ERASE_GRACE_DAYS` (default 30) after the deactivation, else 409 `grace_period`; the SCIM state is read again just before the erasure runs. When another person in the tenant now holds the leaver's address (a profile, an active SCIM userName, or another SCIM record), rows are reached by `tid:oid` only and the answer says `addressRowsSkipped: true`. An empty export cursor (`t:` or `g:`) is 400, here and on `/api/me/export`.
- **When Cloudflare Access protects the host, IT must add an Access bypass policy for exactly `/scim/v2/*`.** Setup steps, mappings and the test checklist: `handoff/decisions/ATL-125b-scim.md`.

## Project-management system → interview invitations
`POST https://<atlas>/api/triggers` with `Authorization: Bearer <TRIGGER_SECRET>`, an `Idempotency-Key` header (see *Idempotency-Key on the inbound docks* below) and JSON:
```json
{ "email": "consultant@mantu.com", "reason": "project_end | milestone | periodic_review",
  "projectId": "PRJ-2291", "title": "Claims triage rollout", "slot": "2026-10-02T10:00" }
```
- Optional fields `managerEmail`, `managerName` and `endDate` (`YYYY-MM-DD`) also store a staffing row (the N+1 of
  record for F3 confirmations) and queue two outreach rows (Teams and email draft) waiting for approval.
- `201` with the invitation. A retry with the same `Idempotency-Key` and body answers `201` with `{"replayed": true}` and creates nothing. A new key for the same person, reason and project still returns the open invitation (the natural key, a second line of defence).
- Set the secret: `npx wrangler secret put TRIGGER_SECRET`. Without it the endpoint answers `401`.
- Cloudflare Access protects the whole app, so add an Access **bypass** policy for the path `/api/triggers` only; the
  bearer secret (compared in constant time) protects it instead.
- A daily cron (`17 6 * * *`) invites the owner of every reference not updated for six months (`six_month_update`).
- The same cron also expires gap and confirmation requests, invites consultants whose staffing end date is due, queues
  their outreach rows and prunes old Teams events. It never sends anything.
- Nothing is emailed. Consultants see invitations under Library → *Your interviews*, with an `.ics` calendar file.
  Teams messages are built but not connected (`BLOCKED_EXTERNAL`, see *Teams* below).

## Idempotency-Key on the inbound docks (ATL-23)
`POST /api/triggers` and `POST /api/directory/push` both require an `Idempotency-Key` header, so that a retry after a timeout never repeats the work.

- **Format:** 1 to 200 printable ASCII characters, no spaces (a UUID is right). Use a random value per request. Do not put a name or an address in it.
- **Missing:** `400` `{ "code": "IDEMPOTENCY_KEY_REQUIRED" }`. **Malformed:** `400` `IDEMPOTENCY_KEY_INVALID`. Nothing is written. ATLAS logs the code and the status only, never the key or the payload. The check runs after the bearer secret, the size limit and the tenant checks, so a wrong secret is still `401`.
- **Same key, same body:** the first status again (`201` for a trigger, `200` for a push part) with the body `{ "replayed": true }`. The work is not run again. The first answer is not stored, so a replay does not repeat the invitation or the counts.
- **Same key, different body:** `409` `IDEMPOTENCY_KEY_REUSED`. Nothing runs and the first request stands. The body is compared by a SHA-256 of the exact bytes sent.
- **Still running:** `409` `IDEMPOTENCY_IN_PROGRESS` (a duplicate arrived while the first was being processed). Retry after a moment. A claim that a crash left behind is taken over after 60 seconds.
- **Only success is remembered.** A call that fails (`400`, `403`, `409` such as `PARTS_MISSING` or the shrink guard, `5xx`) frees its key, so the sender can retry the same key after fixing the cause.
- **Scope:** per tenant and per dock. The same key on the trigger and on the push are two keys.
- **Retention:** 7 days. The daily `inbound-keys-prune` maintenance job deletes older keys in slices of at most 500 and runs again after the short maintenance gap until none are left, so a backlog clears the same day. After that the same key is a new request (the natural keys still apply: an open invitation, a part receipt).
- **What is stored:** a SHA-256 of the key, a SHA-256 of the body, a status and a time. No body, address or name.
- **Atomicity:** for a trigger the key and the invitation are written in one transaction. The push cannot be (its refusals must persist), so its key is claimed first as `processing`; the push is idempotent on its `batch` and `part` as before.
- **No live consumer is documented** (the project-management connection is External and the DNA push is BLOCKED_EXTERNAL), so nothing in production had to change. A sender must add the header before it is connected. Decision note: `handoff/decisions/ATL-23-idempotent-docks.md`.

## Staffing import and the outreach queue (F4; admins and reviewers)
- `POST /api/library/staffing/import {csv}` (≤ 200,000 characters, ≤ 2,000 rows). Header row
  `project_id,consultant_email,manager_email,manager_name,project_title,end_date`. Any other column, and so any client,
  customer or account column, is dropped unread and listed in `ignoredColumns`. Rejected rows come back with line
  numbers. A row whose end date is between 30 days ago and 7 days ahead, with no reference yet, gets a `project_end`
  invitation plus outreach rows. `GET /api/library/staffing?project=<id>` lists stored rows.
- `GET /api/library/outreach` lists rows; `POST /api/library/outreach/:id {action: approve | dismiss}` acts on one row:
  an approved email becomes a draft `{to, subject, body, ics?}` the approver sends from their own mail client; an
  approved Teams row ends `blocked_external` with the reason until Teams is connected; phone is always
  `blocked_external`; a row whose invitation or request is no longer open is dismissed, never sent.

## Outbound calls: one door (ATL-15, `deploy/cloudflare-edge/src/egress.js`)
- Every outbound HTTP call goes through `egress(target, op, url, init, ctx)`. `test/egress-door.test.js` fails if any other file in `src/` names the global
  `fetch`; the one exception is the Cloudflare Access certs read in `app.js` `verifyAccess` (the identity door, which must work when every target is off).
  Durable Object stubs, Workers AI (`env.AI.run`) and Vectorize are bindings, not fetch, and are out of scope.
- Egress does the kill-switch check, the breaker, a per-attempt timeout, bounded retries and one log line (`atlas_metric: egress`, target, op, code, status;
  never a URL, query, header, body or key). It returns the Response untouched: the caller still reads the body and decides what a status means. A refusal
  throws `AI_OFF`, `EGRESS_OFF` or `EGRESS_OPEN` (status 503); a timeout throws `EGRESS_TIMEOUT`; any other fetch failure rethrows the original error.
- Each call site keeps the timeout, retry count and retry statuses it had; the registry (`TARGETS`) centralises them and tunes nothing. A write
  (`idempotent: false`) retries only on 429. The live voice path gains no retry.

| Target | Group | Ops and timeout | Retries | Breaker |
|---|---|---|---|---|
| `typesafe` | ai | `jev-rank` 2.5 s, `jev-memory` 2.5 s, `jev-customer` 18 s, `classify` 20 s, `probe` 8 s, `rate` (rating owns its budget) | `jev-customer` and `classify`: 429 and 529, twice | yes: `typesafe:live` for the two 2.5 s ops, `typesafe` for the rest |
| `hindsight` | ai | `recall` 3 s, `retain` 15 s, the rest 8 s | none | yes: `hindsight:live` for recall, `hindsight` for retain; erase and list (`forget-*`, `documents`) have none and ignore `ATLAS_AI_OFF` |
| `elevenlabs`, `voice-provider`, `ai-keys`, `s2s` | ai | 15 s, 15 s, 5 s, 10 s (s2s is a handshake race only) | none | no |
| `dna` | external | `lookup` 2.5 s (the pull owns its deadline) | none | yes |
| `teams` | external | `token` 10 s, `member` 10 s, `send` 15 s | token and member: 412, 429, 502, 504, twice. Send: 429 only | no |
| `dynamics`, `salesforce`, `hubspot`, `odoo`, `rest`, `graph` (family `crm`) | external | 8 s | 429 and 503, twice, Retry-After honoured; a `.write` op never | no |
| `entra`, `teams-openid` | auth | 10 s | none (a code exchange is never retried) | no |

- **Switches.** `ATLAS_AI_OFF` stops every `ai` target. `ATLAS_EGRESS_OFF=a,b` (read per request) stops the named targets or a family (`crm`). Neither stops an
  `auth` target (Entra, Teams signing keys): that would lock everyone out. `ATLAS_EXTERNAL_OFF` is the external-confirmer inbound door, not an outbound switch, so
  it does not stop Teams, CRM, Graph or DNA. `ATLAS_EGRESS_OFF` shows in the flag_state line and the admin readiness view by name only.
  Since ATL-46 both `ATLAS_AI_OFF` and `ATLAS_EGRESS_OFF` can also be set from the admin panel (tab Kill switches) without a deploy: the effective value is the environment OR the stored value, so an environment setting always wins and the panel shows it locked (`handoff/decisions/ATL-46-switches.md`).
- **Breaker.** `breaker.js` transitions (3 failures, 60 s open, one trial). A 5xx, a timeout or a network failure counts; a 2xx or a 4xx other than 401, 403, 408 and
  429 closes it; the others are ignored. The story-rating breaker lives in the LibraryStore object's sync KV (`ctx.storage.kv`, key `egress:breaker:typesafe`), so it
  survives eviction; a trial that never settled reads back as an elapsed window after 120 s. Every other breaker is per isolate (a Worker or an object without that
  store): it resets when the isolate does. There is no Durable Object hop on a hot path. Not yet proven on a real Durable Object (no workerd in this build).
- A Teams send has no idempotency key (Bot Framework offers none); that is why a 502 or 504 is not retried.

## Teams (F4): built, not connected
- Pre-Access endpoints: `POST /api/teams/messages` (Bot Framework activities, verified signature, issuer, audience,
  tenant, service URL and size) and `GET /teams/tab` (a launcher tab whose "Open ATLAS" opens `<ORIGIN>/go/start` in the
  browser). Both answer 503 `BLOCKED_EXTERNAL` until Teams is connected: `TEAMS_APP_ID`, `TEAMS_TENANT_ID` and the secret
  `TEAMS_BOT_SECRET` all set. There is no on switch (`TEAMS_ENABLED` is no longer read), and `TEAMS_BOT_APP_ID` defaults
  to `TEAMS_APP_ID` (set it only when the bot has its own app registration).
- Secret `TEAMS_BOT_SECRET` (`wrangler secret put`, by Tony). Optional var `TEAMS_SERVICE_HOSTS` (comma-separated host
  names) extends the connector allow-list beyond `smba.trafficmanager.net`.
- Access needs a **bypass** policy for exactly `/api/teams/messages` and `/teams/tab`; every other path stays behind Access.
- Package and IT checklist: `deploy/cloudflare-edge/teams/README.md` (manifest v1.30 template, placeholder icons, builder
  that refuses placeholders). TeamsJS 2.57.0 is vendored in `teams/vendor/` (version and SHA-256 in
  `docs/THIRD_PARTY.md` and `docs/SOURCE_LOCK.json`). No Microsoft endpoint has been called.

## CRM connectors (ATL-120 and ATL-121): built, not connected
- One CRM per deployment: `CRM_PROVIDER` is `dynamics`, `salesforce`, `hubspot`, `odoo` or `rest`. Unset is off. A selected
  provider that is not fully configured is `BLOCKED_EXTERNAL` with the missing setting and secret NAMES. There is no fallback
  to a second provider. Setting and secret names per vendor, and what IT must create: `handoff/CONFIGURATION.md`.
- Code: `deploy/cloudflare-edge/src/connectors/`. `model.js` is the only shape ATLAS sees (`Account`, `Opportunity`, each with
  `ref {provider, id}`; strings bounded, unknown fields dropped). `http.js` is the shared plumbing (a thin wrapper over `egress.js`, ATL-15): an 8 s timeout, at most two
  retries on 429 and 503 (Retry-After honoured, capped at 10 s), redirects never followed, typed errors (`not_configured`,
  `auth`, `forbidden`, `not_found`, `rate_limited`, `timeout`, `upstream`, `bad_response`, `host_refused`) whose message never
  holds a response body, URL, query or token, one `{atlas_metric:'connector', provider, op, status, ms, retries}` line per call,
  and a client-credentials token cache (provider + tenant, refreshed 60 s before expiry, never logged).
- SSRF guard: every address is https with no credentials or port. Dynamics `*.crm*.dynamics.com`, Salesforce
  `*.my.salesforce.com`, HubSpot `api.hubapi.com`. Odoo and Generic REST accept any public https host an admin configured, and
  refuse `localhost`, private, loopback and link-local addresses and every IPv6 literal. A server-supplied URL (a Salesforce
  `instance_url`, a redirect) is never followed.
- Routes (signed in; the verified tenant is required under tenant enforcement):
  - `GET /api/admin/integrations` (admin): `{crm, teams, directory}` statuses, no network call.
  - `POST /api/admin/integrations/crm/test` (admin, Origin and CSRF): one `searchAccounts('', {limit: 1})`; answers
    `{ok: true, ms}` or `{ok: false, code}`, never an error body. 503 `BLOCKED_EXTERNAL` when not configured.
  - `GET /api/crm/accounts?q=` and `GET /api/crm/opportunities?q=&accountId=` (pre-sales, reviewer, admin): `q` at most 100
    characters, optional `limit` (default 10, at most 25), 60 per person per hour, normalised `{items}` only. 503
    `BLOCKED_EXTERNAL` with `needs` when not configured (costs no rate-limit count).
- Writes: each adapter has `addOpportunityNote`, refused (`forbidden`) unless `CRM_WRITE_ENABLED=1`, and no route calls it.
  Generic REST never writes. Nothing from the CRM becomes evidence or a customer claim.
- Status: every adapter is tested against recorded-shape fakes only. No live vendor call has been made; UNVERIFIED vendor
  assumptions are listed in each adapter's header comment and in `handoff/BUILD_STATUS.md`.

## Microsoft Graph as the people directory (ATL-125b): built, not connected
- For estates without the DNA push. `DIRECTORY_SOURCE=graph` makes ATLAS read the signed-in person's name, job title and manager from
  Microsoft Graph and store them as the same people-directory rows DNA fills (`source = 'graph'`). Unset leaves DNA as it was.
- Settings: `GRAPH_TENANT` (a GUID also in `ENTRA_TENANTS`), `GRAPH_CLIENT_ID`, secret `GRAPH_CLIENT_SECRET`, optional
  `GRAPH_REFRESH_HOURS` (default 24). Application permission `User.Read.All` with admin consent (whether `User.ReadBasic.All` is enough
  for the manager is UNVERIFIED). Production data mode only. Details, data minimisation and the consent steps:
  `handoff/decisions/ATL-125b-graph.md`.
- Use: one lookup per person per refresh window, started after the response (`waitUntil`) from the person's own profile read. Two
  Graph reads with a fixed `$select`; no other property is requested or stored. Errors are codes only (`auth`, `not_found`,
  `rate_limited`, `upstream`). Precedence: you, DNA, DNA export, Graph, sign-in, guess.
- Admin: the `graph` row of `GET /api/admin/integrations` (status and setting names). `POST /api/admin/integrations/graph/test`
  (admin, origin + CSRF, 10 per hour) fetches one token and reads the admin's own record: `{ok, ms}` or `{ok: false, code}`.
- Graph data is directory data only: never evidence, never a customer claim. No batch refresh exists (the DNA pull has none either).
- Code: `deploy/cloudflare-edge/src/graph.js` (client, config, test plan) and a delimited block in `src/profile.js`.

## Admin AI provider keys (ATL-130 part 1): built, sandbox only
- An admin of the operator tenant (`ATLAS_SYSTEM_TENANT`; the restore rule: no operator tenant set means nobody, the no-Entra local sandbox is
  allowed) can enter an OpenAI or Google API key so the Studio sandbox can try their models. OpenAI and Google stay sandbox only, not
  approved for consultant data (`docs/privacy/PROCESSORS.md`); nothing here puts them in a consultant interview. ElevenLabs stays an env secret.
- Secret `AI_KEYS_SECRET` (at least 32 characters, `wrangler secret put`, by Tony). Missing or shorter: the vault is `BLOCKED_EXTERNAL` and
  names `AI_KEYS_SECRET`; a key cannot be saved, and the env secrets `OPENAI_API_KEY` and `GEMINI_API_KEY` keep working.
- Storage: the Worker encrypts the key (AES-GCM 256, key from HKDF-SHA256 over `AI_KEYS_SECRET` with salt `atlas-ai-keys-v1` and info
  `provider:<id>`, a fresh 12-byte IV per write, AAD `<tenant>|<provider>`). The operator tenant's LibraryStore keeps the ciphertext in
  `ai_keys` through the system word `ai-keys`, which no browser request reaches. The key is never returned, logged or written to an audit
  row; answers and audit rows carry the last four characters at most. Each set, removal and test writes one hash-chained audit row and one
  `audit_ai_keys` security-log line.
- Resolution (`providerKey` in `src/ai-keys.js`): the admin key when set and decryptable, else the env secret, else none. An admin key that
  no longer decrypts (`AI_KEYS_SECRET` rotated) counts as absent, logs `AI_KEYS:DECRYPT_FAILED` and shows `usable: false`.
- Routes (admin of the operator tenant; Origin and CSRF on writes; PUT, DELETE and the test spend 20 per admin per hour, `RL_AI_KEYS_HOUR`):
  `GET /api/admin/ai/providers` (vault status, `processorsApproved`, per provider the key source, last4, test result and the sandbox
  engines with their models and voices), `PUT /api/admin/ai/providers/:id/key` with `{ key }`, `DELETE /api/admin/ai/providers/:id/key`,
  `POST /api/admin/ai/providers/:id/test` (one `GET` of the provider's model list with the key in a header, 5 s timeout, no redirect
  followed: `{ok, ms}` or `{ok: false, code}` with `auth`, `rate_limited`, `upstream` or `not_configured`). The OpenAI test proves the
  key, not GPT-Live entitlement (UNVERIFIED).
- `AI_PROCESSORS_APPROVED` (comma list, e.g. `openai`): set by the operator only after a signed processor decision. Shown to the admin
  as each engine's status (`approved` or `sandbox`); no route publishes an engine to consultant interviews yet.
- Decision note: `handoff/decisions/ATL-130-admin-ai-providers.md`. Nothing has been called against a live provider.

## Admin live voice showcase (ATL-130 part 3): built, sandbox only
- Same people as the key routes: admin role AND the operator tenant. OpenAI GPT-Live and Realtime, and Google Gemini Live, stay sandbox
  only and are not approved for consultant data (`docs/privacy/PROCESSORS.md`). The AI kill switch (`ATLAS_AI_OFF`) refuses both routes.
- `POST /api/admin/ai/live/ticket` (Origin and CSRF; spends the per-admin `ai-live` budget, 10 per hour, `RL_AI_LIVE_HOUR`) with
  `{ engine, model?, voice? }`: engine `openai-live` (GPT-Live `gpt-live-1.1`), `openai-realtime` (`gpt-realtime-2.1`, `-mini`) or
  `gemini-live`; voice from the engine allowlist; a custom model id only if it matches `^[a-z0-9][a-z0-9._:-]{1,80}$`. Answers
  `{ ticket, expiresIn: 60 }`: HMAC-signed, bound to the admin, engine, model and voice, single use, 60 s. The ticket is base64url halves
  joined by a dot, so it is a valid WebSocket subprotocol token.
- Browser protocol: `new WebSocket(origin + '/api/admin/ai/live', ['atlas-live', 'ticket.' + ticket])`. The ticket travels only in
  `Sec-WebSocket-Protocol`; a `ticket` in the query string is refused (400 `ticket_in_url`) and never consumed. Without `atlas-live` the
  answer is 400 `protocol`. The 101 answers `Sec-WebSocket-Protocol: atlas-live`.
  - Browser to server: binary PCM16 mono 24 kHz frames (at most 2 s each); text `{type:"stop"}`.
  - Server to browser: binary PCM16 mono 24 kHz; text `{type:"ready"}`, `{type:"transcript", who:"you"|"atlas", text, final}`,
    `{type:"interrupt"}` (the person started speaking over ATLAS: drop the queued playback; sent on Realtime `speech_started` while
    ATLAS audio is pending and on Gemini `interrupted`; GPT-Live documents no such event, so none is sent for it), `{type:"end", reason}`
    (`client_stop`, `client_closed`, `provider_closed`, `session_cap`, `idle`, `not_configured`, `error`) and `{type:"error", code}`.
  - Caps: 5 minutes per session, 60 s without browser audio.
- Single use across the fleet: the Worker consumes the ticket nonce in the operator tenant's LibraryStore (system word `ai-keys`,
  `ticket-use`: one row per used nonce with its expiry in `ai_live_tickets`, 409 when present, expired rows purged on the next use). A store
  that cannot answer refuses the upgrade (503 `unavailable`); nothing opens without that check.
- Instructions: the published Studio interview instructions of the operator tenant (the same resolution as an interview: published, else
  version 0), led by a sandbox notice. Nothing is recorded: audio and transcripts pass through. One `ai_live_session` security-log event per
  session: engine, model (an allowlisted id, or `custom`), duration in ms and end reason; never content.
- Data rights: an admin's own `/api/me/export` lists the AI provider keys they set (`aiProviderKeys`: provider and time, never the key or
  last4); their erasure clears their pseudonym from those rows. The key stays, and the hash-chained audit rows are not rewritten.

## Claim confirmation page (F3)
- A confirmation request gives the requester a `mailto:` draft whose body is only `<ORIGIN>/go/confirm/<request id>`
  (it answers 302 to `/confirm#<request id>`, also for an external confirmer): no claim text and no client name. The id
  is not a secret; the confirmer must sign in with the addressed email.
- The N+1 who confirms: the staffing record (F4) first, then the owner's N+1 in the stored DNA directory (a `dna` or
  `dna_export` row, never the owner's own profile edits; badge "N+1 from DNA"), then the N+1 named on the reference.
- `GET /confirm` is a self-contained page (no external script or URL) that lists the signed-in person's open requests
  and posts their decisions (confirm, correct with a note, can't say).
- Client contacts as confirmers stay off until `CLIENT_CONFIRM=1`, their exact emails in `EXTERNAL_EMAILS` and an Access
  One-time PIN policy for them (Tony's Q3).

## Spoken Ask (F6): follows D1
`POST /api/transcribe` (raw `audio/L16;rate=24000`, ≤ 30 s, Origin and CSRF) answers 404 while `SPOKEN_ASK_APPROVED` (a
code constant in `deploy/cloudflare-edge/src/features.js`, not a variable; the old `SPOKEN_ASK` is gone) is false. It is
`true` in this tree: D1 was recorded as approved on 2026-09-29 (docs/WOW_ZERO_CONFIG.md §4). Every request needs the consent prompt's
header `X-Atlas-Consent: spoken-ask-v1; once|always` (403 "Voice questions need your consent first." without it). The
header is a UI gate; for `always` the Worker also reads the person's stored consent (`GET /api/library/profile/consents`,
with the verified identity) and refuses when it is missing or revoked. The reminder "Don't say client names" and a
recording indicator show on every recording.

## Links that survive sign-in (`/go/`)
`GET /go/start` → `/#start` (opens the consent step; the microphone waits for the click), `/go/{gap,invitation,bid,library}/<32 hex>`
→ `/#<kind>/<id>`, `/go/confirm/<32 hex>` → `/confirm#<id>` (also for an external confirmer), anything else under `/go/` → `/`.
`/go/signed-in` is the small re-sign-in window: it posts `'ok'` on `BroadcastChannel('atlas-auth')` and closes, with no
data. Emails, outreach rows and Teams cards use these links. The ids are random and grant nothing without sign-in (a
recorded deviation from WOW rule 7); no token ever goes in a path. A page navigation to an unknown path goes to `/`.

## People directory and the profile (DNA prefill; docs/WOW_ZERO_CONFIG.md §5-§7)
- The profile fills project forms and the consent heading only; it never reaches an AI model. Sources, merged per field:
  the person's own edits, then DNA (push or pull), then the DNA export (CSV), then the sign-in name claims (Entra), then
  a guess from the email (confirmed with one click).
- `DATA_MODE` gates every DNA and HR path. Unset (the test deployment): the push and the pull answer `BLOCKED_EXTERNAL` and
  the CSV import accepts only reserved test addresses (`example.com/.org/.net`, `.test`, `.example`, `.invalid`).
  `DATA_MODE=production` only on an approved Mantu-owned deployment (Mantu IT approval, DPO sign-off on the six columns).
- **Push (recommended):** a DNA or HR job run by Mantu IT posts
  `{batch: <32 hex>, part: 1..40, final: true|false, rows: [{email, name?, givenName?, familyName?, title?, managerName?, managerEmail?}] (≤ 500)}`
  (≤ 262,144 bytes) to `POST https://<atlas>/api/directory/push` with `Authorization: Bearer <DIRECTORY_PUSH_SECRET>`
  (compared in constant time). Add an Access **bypass** for `/api/directory/push` only. The final part replaces the
  earlier DNA rows; a final part that would shrink the directory below 80% is refused (409), and a push cannot confirm it.
  Number the parts 1, 2, 3 and so on: a final part numbered n is refused (409, `code: PARTS_MISSING`, nothing applied, the
  batch stays staged) until parts 1 to n-1 of its batch have arrived; send the parts the answer names, then the final part again.
  A batch whose staging receipts were lost (a tenant move, or staged before this deploy) is staged again and every earlier part is named.
  Unknown keys are rejected per row, by row number only. Without the secret: 401; in test mode: `BLOCKED_EXTERNAL`.
  The push also needs an `Idempotency-Key` header (see the next section). Resend the same key when you retry the same part.
- **Pull (shape ASSUMED, nothing confirmed by Mantu IT):** `DNA_PROFILE_URL` (https template with exactly one `{email}` or
  `{oid}`, no credential in the query), `DNA_AUTH_HEADER` (default `Authorization`), `DNA_FIELD_MAP` (JSON: `root`, `name`,
  `givenName`, `title`, `managerName`, `managerEmail` → dotted paths) and the secret `DNA_API_KEY` (the whole header value).
  It works only if DNA answers HTTPS from the internet (no fixed Worker egress IP), with a static header or bearer key (no
  mTLS), and can look one person up by email or `oid`. Called only for the signed-in person's own profile, 2.5 s cap,
  manual redirects, ≤ 64 KB JSON, mapped fields only, cached 24 h. If push is set, pull is never called.
- **Export CSV:** an admin uploads it in Insights → People directory. The browser reads only the approved columns (email,
  name, first name, job title, N+1 name, N+1 email) and drops every other column before upload; the server rejects
  unknown keys again. Rows go in batches of 500; the screen shows "This replaces N rows with M." first.
- `GET /api/library/people?email=` gives any signed-in user one exact email's `{email, name, title, from}` from the stored
  rows only (never the N+1, never a profile edit, never a DNA call), 30 lookups per hour. It fills the gap assignee name.

## Spotlight Ref exchange (`atlas.reference.v1`)
- **Approval delivery (outbox):** ready, connector not built. Publishing and withdrawing a story queue one `publish` or `withdraw` row per target in the store's `outbox` table (ids, revision and a hash only), drained by the maintenance alarm with backoff, dead letter and an admin replay (`handoff/decisions/ATL-20-outbox.md`). The Spotlight target answers `blocked` until the connector (ATL-21) and its contract exist, so rows wait and nothing is lost. Not verified against a real Spotlight.
- Export (reviewers): `GET /api/library/export` →
  `{ "schema": "atlas.reference.v1", "exportedAt", "references": [{ "id", "owner", "status", "revision", "updatedAt", "quality", "reference": {…} }] }`
  The export includes confidential client details: handle it as internal data.
- Import (reviewers): `POST /api/library/import` with `{ "references": [{ "externalId": "sp-123", "reference": {…} }] }`
  (max 500 per call). Imports are idempotent on `externalId`, bounded by the same server validation as interviews,
  reviewed by the review agent and published only after N+1 validation, like any other record.
- `reference` fields: `title, stage, sector, consultant{name,role}, client{name,location,contact}, details{projectId,
  country, start, end, duration, teamSize, teamRoles[], technologies[], deliverables[], serviceLines[],
  consultants[{name,email,role}], links[{label,url}]}, answers[6] (context, contribution, approach, outcome, evidence,
  customer relevance), report, jev, validation{manager{name,email}, managerStaff}, sources[{name,version,url,excerpt}]`.

## Library API (signed-in users; POST needs `Origin` + `X-Atlas-CSRF` from `/api/bootstrap`)
| Method | Path | Who |
|---|---|---|
| GET | `/api/library?q&status&country&industry&practice&service&tech&mine` | everyone (visibility rules apply) |
| POST | `/api/library` `{localId, id?, reference}` | owner / record people / reviewers |
| GET | `/api/library/:id` (adds `rating.running`; `jevAllowed` at full access), `/api/library/:id/revisions/:n` | record people / reviewers; others: published only |
| POST | `/api/library/:id/review` ("Rate again": JEV when configured and the owner allowed it, else the review agent), `/withdraw` | record people / reviewers |
| POST | `/api/library/:id/validate` `{decision: validate | request_changes, note}` | the record's N+1 / reviewers |
| POST | `/api/library/:id/reinstate`, `/api/library/merge` `{keep, merge}` | reviewers |
| POST | `/api/library/recommend` `{query, limit}` | everyone |
| POST | `/api/library/:id/slides` `{context, includeClient}` | published, or record people |
| GET | `/api/library/analytics` | everyone (client counts: reviewers) |
| POST | `/api/library/insights` | reviewers |
| GET/POST | `/api/library/invitations[/:id]` | own invitations; reviewers create for others |
| POST | `/api/library/bids` `{title, alias, prospectNames?, briefText}`; GET `/api/library/bids[?all=1]`, `/:id` | everyone creates their own; owner, reviewers, admins read |
| POST | `/api/library/bids/:id/requirements`, `/match`, `/onepager`, `/use`, `/outcome`, `/delete` | owner (and admins); match, one-pager, use, outcome also reviewers |
| POST/GET | `/api/library/gaps`, `/gaps/:id`, `/gaps/:id/interview`, `/answer`, `/dismiss` | bid owner creates; assignee answers (Access mode only) |
| GET/POST | `/api/library/claims/:refId`, `/api/library/claims` | full access to the reference / editors (Access mode only) |
| GET/POST | `/api/library/confirmations`, `/confirmations/inbox`, `/confirmations/:id`, `/:id/cancel` | editors create; the addressed email decides (Access mode only) |
| POST | `/api/library/ask` `{question, limit?}` | everyone (not external) |
| GET | `/api/library/wins`, `/api/library/wins/guidance` | everyone (per-story rows: reviewers, admins, the story's own people) |
| GET/POST | `/api/library/outreach[/:id]`, `/api/library/staffing[/import]` | reviewers, admins |
| GET/POST | `/api/library/profile` `{set?, clear?, confirmGuess?}`, `/profile/delete`, `/profile/consent` `{kind: 'spokenAsk' | 'jevRating', version: 1, granted}`, GET `/profile/consents` | the signed-in person, their own profile only (not external) |
| GET | `/api/library/people?email=` | everyone (not external); 30 per hour |
| GET/POST | `/api/library/directory`, `/directory/import`, `/directory/clear` | admins (import also the DNA push, as `system`) |

Every new word answers 404 while its module is not READY (`deploy/cloudflare-edge/src/features.js`). Contracts and
types: `docs/WOW_SPEC.md` §3.

## Private memory (Hindsight, hindsight.vectorize.io)
- One bank per person: `atlas-` + HMAC(`HINDSIGHT_BANK_SECRET`, or a labelled derivation of `CSRF_SECRET`, over the
  verified subject). The Worker sets it in `x-atlas-bank`; the browser never names a bank.
- After each interview the browser asks the server to remember it: one `project-<id>` document (upserted with
  `update_mode: replace`, so it never duplicates) and one dated `conversation-<id>-<time>` document, tagged
  `project:<id>`. Client name, location and contact are replaced by "the client" before anything leaves ATLAS.
- Before each interview the person's Durable Object recalls (`budget: low`, tag-scoped to the project, 3.5 s cap)
  and gives the talker a PRIVATE MEMORY note. With `TYPESAFE_API_KEY`, JEV (Noul) drops recalled memories from other
  projects that would not help this interview. This JEV check asks no consent of its own (only the interview consent);
  whether to gate it behind the `jevRating` consent is Tony's decision (docs/JEV_RATING.md §12.2; see "TypeSafe (JEV)").
- API contract checked against `@vectorize-io/hindsight-client` 0.10.1: `PUT /v1/default/banks/{bank}` (missions),
  `POST .../memories` `{items, async}`, `POST .../memories/recall`, `GET .../documents`, `DELETE .../documents/{id}`,
  `DELETE .../banks/{bank}`, `Authorization: Bearer <key>`.
- People control it in their profile: list, forget one, forget everything, switch off (`memoryOff` in their own
  Durable Object). Admins can test the Hindsight and JEV connections there.
- Secrets: `bash deploy/cloudflare-edge/set-keys.sh` (hidden dialogs → `HINDSIGHT_API_KEY` (Hindsight Cloud `https://api.hindsight.vectorize.io` is the default; `HINDSIGHT_URL` only for self-hosting),
  `TYPESAFE_API_KEY`). Memory is private continuity, never evidence, and never feeds the library or a report as fact.

## TypeSafe (JEV)
One server-side secret, `TYPESAFE_API_KEY`, switches on every path below; without it each one is off and nothing is faked.
Every call is `POST https://api.typesafe.ai/v1/systemone` with the key only in `Authorization: Bearer` (never in a URL,
log, audit row, stored rating or page). **Only story rating asks the per-owner consent below**; the other paths are
recorded here as they are (the choice is Tony's, docs/JEV_RATING.md §12.2).

| Path | Code | When it runs | What it sends | Consent |
|---|---|---|---|---|
| Story rating | `deploy/cloudflare-edge/src/rating.js`, `library.js` `review` | Save, merge, "Rate again" | The story's title, industry, service lines, six answers and up to 10 sources (name, version, excerpt), after `scrub.recordView` and the record's own values masked: client name, location, contact, project id, link hosts, and the consultant's, colleagues', N+1's and owner's stored names. A containment guard refuses to send if any own value remains. Abbreviations, product names and other clients fused into longer words are not masked (docs/JEV_RATING.md §3.5). Model pinned to `jev-1.13.0` | The story owner's `jevRating` consent (asked once; revocable in the profile) |
| Private-memory relevance | `memory.js` `jevRelevant` | Before a live interview, when Hindsight recalls memories from other projects | The project's title, stage and sector as typed (the title is not masked) and the texts of those recalled memories (client name, location and contact were replaced before storage) | None beyond the interview consent |
| Next-question ranker | `jev.js` `jevRanker` | During a live interview, when the ledger leaves a free choice | The interview's structure only: fields covered, statuses, flags, stage. No transcript text, quotes or project names | None |
| Project classification ("Score impact") | `classify.js`, `/api/jev/classify` | A person clicks | Title, role, sector, stage and the six answers as typed (up to 3,000 characters each); client fields are refused, but names typed inside the text are not masked | The click |
| Bid ranking | `customer-jev.js` via `bids.js` | A bid match with "use JEV" and its consent ticked | The customer brief in placeholder form and the eligible published stories' sections and source metadata | Per run (`useJev` and `jevConsent`) |
| Admin connection test | `memory-routes.js` `GET /api/memory/test` | An admin clicks "test" | One fixed synthetic sentence; no user content | Admins only |

Story rating in detail (docs/JEV_RATING.md):
- **One request, typed answers.** Up to 11 questions (7 Scores, 3 Nouls, 1 Choice for the language) in one request; code
  combines them (completeness 0.45, JEV 0.55; weights in `rating.js`). The rule blockers stay decisive. A rating is `ready`
  only when no blocker applies, the score reaches `READY_SCORE`, and no uncertain answer could change that verdict.
- **Fast and reliable.** A person waiting: 2 s hard cap with one hedged duplicate at 0.7 s. Save and merge: 6 s with up to
  two retries (0.5 s doubling, `retry-after-ms` preferred over `Retry-After`). The last answer is reused when the story
  body is unchanged (`refs.state.lastJev`, 0 requests). A circuit breaker skips JEV for 60 s after 3 consecutive timeouts,
  network errors or 5xx; a 401/403 skips it until the key changes.
- **Fallback, never a fake.** No key, no consent, a failure or an open breaker: today's review agent rates. Uncertainty
  that could change a `ready` verdict, a non-English story, or a manager-staff story (no N+1) whose answers are not in the
  0.9+ band escalates to the review agent as a second opinion.
- **Metrics** (`story_rating`, numbers only): engine, fallback code, status, ms, attempts, hedged, http, cached, asked,
  holds, escalated, strict, language, input_tokens. Escalation share = Σ `escalated` / count(`engine` = 1); the second
  opinion's own row carries `fallback` 13 and `engine` 2 (answered) or 3 (did not answer). Cost = Σ `input_tokens` × $0.042
  per million (https://docs.typesafe.ai/models.md).
- **Local runs:** `FAKE_TYPESAFE=1 node deploy/cloudflare-edge/dev/local-edge.mjs` uses the local fake (model id
  `fake-jev-local`; `/__typesafe_mode?m=ok|down|unsure`). Without it, a local run refuses every request to api.typesafe.ai.

## Languages
- Understanding: Deepgram Nova-3 on Workers AI with `STT_LANGUAGE=multi` (automatic detection and code-switching):
  English, French, Spanish, Portuguese, German, Italian, Dutch, Russian, Hindi, Japanese.
- The browser's language opens the conversation; after that ATLAS switches with the consultant once two consecutive
  clear utterances (three words or more, not an echo) are heard in the same other language. One misdetected utterance
  changes nothing (Nova-3 `multi` gives no confidence to trust a single one). The talker gets a LANGUAGE note every turn.
- Speaking: English (Aura-2 `harmonia`) and Spanish (Aura-2 `aura-2-es`, `TTS_VOICE_ES`, default `celeste`) on Workers
  AI with no extra key. Every other language uses ElevenLabs Flash v2.5 (`ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID`,
  raw `pcm_24000`, 32 languages). Without that key ATLAS still understands the language, answers in English and says so
  once.
- Reports and the shared library stay in English (faithful translation), so search and review work across languages;
  the interview transcript keeps the original words.
