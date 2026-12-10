# ATL-120 to ATL-125: enterprise integrations on a Microsoft estate

Status: PROPOSED (2026-12-10). Direction from Tony, 2026-12-10: ATLAS may run on Cloudflare, but identity, Teams and
the enterprise around it are Microsoft. CRM and other systems must be plug and play: several CRMs (Odoo, HubSpot,
Salesforce, and Dynamics 365 because the estate is Microsoft), plus an API and an MCP server. Enterprise ready.

This note is the design. Vendor facts are in "Verified facts" with their source and date; anything not confirmed on an
official page is marked UNVERIFIED. Nothing here calls a provider, changes a cloud account or deploys.

## What exists today (survey, 2026-12-10)

- Sign-in: Cloudflare Access in front of the Worker; one-time PIN today, Entra ID through the Access "azureAD" connector
  is built and switched off (`deploy/cloudflare-edge/entra/`, `IDENTITY_SOURCE=entra`, `src/app.js` `verifyAccess`,
  `entraIdentity`). Subject is `tid:oid`; tenant is the Entra `tid`; roles come from Entra app roles mapped by
  `ATLAS_ADMIN_ROLES`, `ATLAS_PRESALES_ROLES`, `ATLAS_REVIEWER_ROLES` (`src/authz.js`), none set yet.
- Teams: bot and tab built, not connected (`src/teams.js`, `src/teams-routes.js`, `teams/`). Proactive sends only after a
  reviewer approves.
- Integrations: each provider is its own module with a status shape `{status: 'on' | 'BLOCKED_EXTERNAL', reason, needs}`
  (DNA directory, Teams, Hindsight, TypeSafe/JEV). No CRM code, no common connector contract, no admin Integrations page.
- No programmatic API (no service tokens, no OpenAPI, no `/api/v1`), no MCP server.
- Data a CRM touches: stories (`refs`: client name, sector, country, project id, dates), bids (`src/bids.js`: customer
  problem, buyer, prospects, outcome; nearest thing to an opportunity, no external id), staffing.
- ATL-00 D8 (proposed): the CRM is master for client and project identifiers. D1 (open): Cloudflare for production or
  Mantu Azure.

## Design

### ATL-120 Connector core (one contract, many providers)

One module, `src/connectors/`, inside the existing Worker (no new service, no new framework):

- A provider is a plain object: `{ id, label, kind: 'crm', capabilities, needs(env), client(env, deps) }`.
  `needs` lists the setting and secret NAMES it requires (never values); missing ones give the existing
  `BLOCKED_EXTERNAL` status with that list, so an admin sees exactly what IT must supply.
- One normalised model, the only shape the rest of ATLAS sees:
  - `Account { ref, name, domain, industry, country, ownerEmail, url }`
  - `Opportunity { ref, accountRef, name, stage, status (open|won|lost), closeDate, amount?, currency?, description, url }`
  - `ref` is `{ provider, id }`; ATLAS stores it, never the provider's raw record.
- Capabilities, each off unless the provider supports it and the admin turns it on:
  `accounts.read`, `opportunities.read`, `notes.write`. Writes are separate, see ATL-123.
- One active CRM per tenant (`CRM_PROVIDER`), chosen by the admin. No automatic fallback between providers
  (repository rule).
- Shared plumbing: bounded `fetch` with timeout, retry only on 429/503 honouring `Retry-After`, a per-provider circuit
  (the existing `breaker.js`), token cache for client-credentials flows, typed errors with no body, URL or key in the
  message, one metric line per call (provider, op, status, ms).
- Every adapter is tested against a recorded-shape fake (`test/fakes/`), never a live tenant, until IT provides a
  sandbox.

### ATL-121 Adapters

| Provider | Auth (server to server) | Reads | Write (ATL-123) |
|---|---|---|---|
| Dynamics 365 Sales (Dataverse Web API v9.2) | Entra client credentials, scope `<env-url>/.default`, Dataverse application user with a custom security role | `accounts`, `opportunities` | `annotations` (`notetext`) on the opportunity |
| Salesforce (API 68.0, Winter '27) | External Client App, OAuth client credentials as a dedicated API-only integration user (no refresh token: re-mint) | Account, Opportunity (SOQL `query`) | ContentNote, then ContentDocumentLink (two writes) |
| HubSpot (date-versioned API `2026-09`) | Service key, `Authorization: Bearer`, per-object scopes | companies, deals (`/crm/objects/2026-09/{object}/search`) | note (object 0-46) associated to the deal |
| Odoo 19+ (JSON-2) | API key, `Authorization: bearer`, optional `X-Odoo-Database`; customer needs the Custom plan; keys expire within 3 months | `res.partner` (companies), `crm.lead` (opportunities) | `message_post` on the lead |
| Generic REST | bearer or header key, admin-supplied field map | any JSON list endpoint | none |

Built on the current surfaces only: no HubSpot v3 paths (retired September 2027), no Salesforce Connected App (creation
disabled from Spring '26), no Odoo XML-RPC or JSON-RPC (removed on Odoo Online 21.1, winter 2027). Push from the CRM
(Salesforce Pub/Sub is gRPC, HubSpot webhooks need a project app) is out of scope: ATLAS reads on demand.

Dynamics 365 is first in the list because the estate is Microsoft: it reuses the Entra app registration pattern IT
already knows.

### ATL-122 Where the CRM shows up in the product

- Bids: "Start from an opportunity": search the CRM, pick one, and the bid's customer brief, prospect and dates are
  prefilled from it (still editable). The bid keeps the opportunity `ref`, so outcome (won, lost) can be read back.
- Stories: the client field can be linked to a CRM account `ref` (client identity from the master, D8); matching and
  masking keep working on the name as today.
- Nothing from the CRM becomes evidence or a customer claim. CRM text is input to a brief, the same as typed text.

### ATL-123 Write-back (off by default)

- One write only: a note on the opportunity listing the shortlisted, published stories (title, link, why they match),
  with client-confidential masking applied exactly as for any reader outside the story's access.
- Never automatic: a reviewer or presales user approves each write, the same pattern as Teams outreach. The note is
  shown before it is sent. Private memory, drafts and withdrawn stories can never be written.
- Audit line per write (who approved, which opportunity ref, which story ids), no note text in logs.
- Review fixes (2026-12-10): the opportunity ref, the outcome read-back and the note are for the bid author's view only (owner or admin); a reviewer's
  masked view of another person's bid gets no ref and 403 `not_author`. After the CRM accepts a note, the Worker records it in the library through the
  system word `crm-sent` (digest and time on the bid, one hash-chained audit row with provider, story ids and digest, never the text); a browser cannot
  reach that word. A send whose digest equals the last recorded one is 409 `already_sent` with no CRM call and no rate-limit spend; a failed send records
  nothing. If recording fails after a successful send, the CRM result is still returned and `CRM:SENT_NOT_RECORDED` is logged.

### ATL-124 ATLAS as a source: API and MCP

- `/api/v1` read API for other systems: stories search, story by id (access-checked), match for a customer brief.
  Callers are Entra-authenticated (client credentials of a registered app with an ATLAS app role) or, where IT prefers,
  ATLAS service tokens (hashed at rest, scoped, per tenant, expiry, rate limited per client). OpenAPI 3.1 document
  served at `/api/v1/openapi.json`.
- MCP server on the same Worker, spec revision 2026-07-28 (stateless, Streamable HTTP only; HTTP+SSE is gone),
  implemented directly on `fetch` (no SDK dependency; Cloudflare's `McpAgent` is deprecated). It publishes RFC 9728
  Protected Resource Metadata, validates the token audience (for Entra v2 tokens the `aud` is the app's client id GUID)
  and never passes tokens through. Entra has no dynamic client registration: Copilot Studio and other clients are
  pre-registered. Read-only tools: `search_stories`, `get_story`,
  `match_customer_brief`. Same access checks as the page; no tool can approve, publish, grant access or write memory
  (CLAUDE.md interview and evidence contract). Authorization through Entra ID so Copilot Studio, Microsoft 365 Copilot
  agents and Claude can call it as the signed-in user.

### ATL-125 Microsoft identity, hardened

- Keep Entra through Cloudflare Access (built) as the default. Option for estates that will not use Access: direct
  Entra OIDC (authorization code with PKCE) in the Worker, same `tid:oid` subject and app roles.
- Zero-config role defaults: if the role lists are unset, the app roles `ATLAS.Admin`, `ATLAS.Reviewer`,
  `ATLAS.Presales` map to admin, reviewer, presales (today nobody is elevated until env lists are set).
- Lifecycle: Entra provisioning (SCIM 2.0 endpoint) so a leaver is disabled, and their open invitations closed, the day
  IT removes them. Microsoft Graph (application permission, admin consent) for manager lookup, replacing the DNA push
  where DNA is not available.
- Admin "Integrations" page: one row per connector (Entra, Teams, CRM, Graph, SCIM, API clients, MCP) with status,
  the setting names still missing, and a "Test connection" button that makes one read call.

## Decisions for Tony

See the bottom of this file once answered. Proposed defaults are in brackets.

1. First real CRM to connect with a sandbox [Dynamics 365 if Mantu runs it, else the one Mantu's sales team uses].
2. Write-back to the CRM allowed at all [built, off by default, approval per write].
3. Identity path for production [Entra through Cloudflare Access, as built; direct OIDC as the option].
4. API callers authenticate with [Entra app roles first; ATLAS service tokens only if IT asks].
5. Hosting (ATL-00 D1) stays open; nothing here depends on it.

## Verified facts

Checked 2026-12-10 against official pages by a research agent; UNVERIFIED where the page could not be confirmed.

- HubSpot: legacy private app creation ended for existing accounts on 26 Oct 2026; new integrations use service keys
  (Bearer, per-object scopes, REST only, no webhooks). Date-based API versions, latest `2026-09`; v1 to v4 lose support
  September 2027. Search: 5 requests/s, 200 per page, 10,000 results per query, no rate-limit headers. Sources:
  developers.hubspot.com changelog `legacy-private-app-creation-sunset`, docs `account-service-keys`,
  `legacy/migration-guide`, `search/guide`, `api/usage-details`.
- Salesforce: new Connected Apps disabled by default from Spring '26; use External Client Apps. Client credentials runs
  as one execution user, no refresh token. API 68.0 (Winter '27). ContentNote needs a ContentDocumentLink. Enterprise
  Edition: 100,000 + 1,000 per licence per 24 h. Sources: help.salesforce.com article 005228017,
  `remoteaccess_oauth_client_credentials_flow`, developer.salesforce.com Winter '27 guide, ContentNote object reference.
  UNVERIFIED (official page blocked to the fetcher): REST paths `/services/data/v68.0/sobjects/...` and `/query`.
- Odoo: JSON-2 API `POST /json/2/<model>/<method>`, bearer API key, keys at most 3 months; external API needs the Custom
  plan; `/xmlrpc`, `/jsonrpc` removed in Odoo Online 21.1 and Odoo 22. Source: odoo.com documentation 19.0
  `external_api`. UNVERIFIED (forum): use `message_post` for notes; on-premise plan gating.
- Dataverse: Web API v9.2; application user, no paid licence; throttling 6,000 requests and 1,200 s per 5 minutes per
  user per web server, 429 with `Retry-After`. Sources: learn.microsoft.com `authenticate-oauth`, `api-limits`, entity
  reference `account`, `annotation`. UNVERIFIED: the `opportunities` entity set name (Sales table, not in the base
  reference); confirm on the customer's `/api/data/v9.2/`.
- MCP: specification 2026-07-28, stateless, stdio and Streamable HTTP only; OAuth 2.1, RFC 9728 metadata, RFC 8707
  resource, audience validation, no token passthrough; DCR deprecated. Entra: `aud` is the client id GUID, no DCR, CIMD
  in preview. Copilot Studio and Microsoft 365 Copilot declarative agents consume remote MCP over Streamable HTTP.
  Sources: modelcontextprotocol.io specification 2026-07-28 (transports, authorization), learn.microsoft.com
  `secure-mcp-server-with-entra-id`, `mcp-add-existing-server-to-agent`, `build-mcp-plugins`. UNVERIFIED: whether
  Entra and Copilot already speak the stateless 2026-07-28 revision (their pages cite 2025-06-18); the server will
  answer both.
- Teams: Bot Framework SDK, TeamsFx and Agents Toolkit for Teams are deprecated (page updated 2026-11-25); Teams SDK
  replaces the Teams AI Library. A Teams agent registers an Entra app plus an Agent Communication Service registration.
  A Teams-managed registration needs no Azure subscription but has no SSO or OAuth; an Azure Bot resource (Single
  Tenant type) is needed for those. ATLAS calls the Bot Connector protocol directly (`src/teams.js`), not the SDK, so
  the deprecation does not remove code; UNVERIFIED: that inbound tokens from an Agent Communication Service
  registration still carry the `api.botframework.com` issuer `verifyBotActivity` accepts. Check on the first sandbox
  install. Sources: learn.microsoft.com `deprecated-tools-sdks`, `registering-agent-teams-platform`,
  `choose-agent-registration-type`, `abs-quickstart`.

## Decisions (Tony, 2026-12-10)

1. First live CRM: **Dynamics 365** (Dataverse). All five adapters are built; Dynamics is the first one tested against a
   sandbox when IT provides an environment URL, an Entra app registration and a Dataverse application user.
2. Write-back: **yes, approval per write.** Off by default (`CRM_WRITE_ENABLED`); a reviewer or presales user sees the
   exact note and approves each one; published stories only, masking applied, one audit line per write.
3. Sign-in: **both, configurable.** Entra through Cloudflare Access stays the default; direct Entra OIDC (authorization
   code with PKCE) inside ATLAS is a switch for estates that will not put Access in front. Same `tid:oid` subject, same
   app roles, same tenant rules either way.
4. API and MCP callers: **Entra only.** No ATLAS-issued API keys. Callers are Entra app registrations (client
   credentials, app role) or the signed-in user (delegated, for Copilot Studio and Microsoft 365 Copilot).
5. Hosting (ATL-00 D1): still open, unchanged.
