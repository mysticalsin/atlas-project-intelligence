# ATL-124a: read API and MCP server (built, not wired)

Status: BUILT as standalone modules (2026-12-10). Nothing imports them: `src/app.js` and `src/worker.js` are untouched.
Design source: `ATL-120-enterprise-integrations.md` (ATL-124 section, decision 4: Entra only, no ATLAS API keys).

## Modules (deploy/cloudflare-edge/src/)

- `api-caller.js`: `callerFromToken(verified, env)` plus the shared plumbing (bearer parsing, 401/403 challenges, rate-limit spend, library error mapping). Token checks are `entraVerifier` only.
- `api-v1.js`: `handleApiV1(request, { verifier, env, lib, rateLimit, now })`. Returns `null` outside `/api/v1`.
- `mcp.js`: `handleMcp(request, deps)` at `POST /mcp`, exports `TOOLS`. Returns `null` for other paths.
- `oauth-metadata.js`: `handleOAuthMetadata(request, { env })` at `GET /.well-known/oauth-protected-resource`. Returns `null` for other paths.
- Tests: `test/api-caller.test.js`, `api-v1.test.js`, `mcp.test.js`, `oauth-metadata.test.js`, helpers in `test/api-helpers.js` (46 tests).

## Caller rules

- Delegated (token has `scp`): must contain `ATLAS_API_SCOPE` (default `Atlas.Read`), whole word. Role is `elevatedRole(env, { sub: tid:oid, roles }) || 'user'`, as the page does. Library identity `email` is the `tid:oid` subject when `IDENTITY_SOURCE=entra` (what the page forwards as `x-atlas-user`), else the verified email; `mail` carries the verified address.
- App-only: needs app role `ATLAS_API_APP_ROLE` (default `ATLAS.Api.Read`). Always `{ email: 'app:<azp>', role: 'user', tenantEnforced: true }`: published, masked, own tenant. ATLAS.Admin or Reviewer on the same token is ignored.
- Tenant must be in `ENTRA_TENANTS`. Refusals: `insufficient_scope`, `missing_role`, `tenant_not_allowed`, `invalid_caller`; HTTP 403 with `{ error: code }`, no claim echoed.
- 401 always carries `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource"` (plus `error="invalid_token"` for a bad token, `error="insufficient_scope"` on the 403). Origin is `ORIGIN` when set.
- Cookies are never read or set. No `Access-Control-*` header on any answer.

## Dependency injection contract for wiring

- `verifier`: `entraVerifier({ fetch, tenants, audiences: [ENTRA_CLIENT_ID] })`.
- `lib`: a `Library` for the caller's tenant (the Worker must pick the tenant object from the verified `tid`, as `libraryStub(env, tenant)` does for the page). The module does not choose the object.
- `rateLimit({ key, bucket, max, windowMs, now }) -> { ok, retryAfter }`. Adapter over `ratelimit.consume`: `consume(storage, [{ bucket, max, windowMs }], { now, subj: key })`. The test helper does exactly that. A throwing limiter refuses the request (503), it does not run it. Buckets: `api-v1` 120/h per caller (shared by API and MCP), `api-match` 30/h per caller.

## MCP

- Stateless 2026-07-28 and the 2025-06-18 handshake. Supported versions: 2026-07-28, 2025-11-25, 2025-06-18, 2025-03-26. No session id, no SSE, GET/DELETE are 405.
- Order of checks: path, method, Origin, bearer, `MCP-Protocol-Version`, content type, size (64 KB), JSON parse, batch refusal, envelope.
- Origin: a request with an `Origin` header is served only when it equals our origin or is in `MCP_ALLOWED_ORIGINS` (comma list). No `Origin` (non-browser clients) is fine.
- Tools (exactly three, pinned by a test): `search_stories { query, limit<=10 }`, `get_story { id }`, `match_customer_brief { brief<=4000 }`. All `readOnlyHint: true`. No tool approves, publishes, edits, grants access or writes memory.
- Bad arguments and unknown tool: JSON-RPC `-32602`. Execution failure: `isError` with `{ error: not_found | invalid_request | forbidden | unavailable | internal }`. A story the caller may not see is `not_found`, same as a missing id.

## Design choices to review

1. `email` for delegated callers is the subject under `IDENTITY_SOURCE=entra`, not the mailbox (task text said `email`): story ownership and sharing are keyed on that value, so the mailbox would break "sees what the page shows".
2. `match` also spends a 30/hour bucket (the page's own recommend limit), on top of the 120/hour, so the API is not a way round that limit. Say if you want a single 120.
3. 404 bodies are fixed `{ error: 'not_found' }`, not the library message, to keep draft, other-tenant and missing ids indistinguishable.
4. `Library.list` output includes `facets` on the first page and `Library.get` includes `permissions`, `audit` and `revisions` for a full-access reader. They are the library's own fields for that user; none were added or removed. An external consumer may not need them; trimming is a wiring-time decision.
5. Metadata endpoint has no CORS either; a browser-based MCP client would need it opened deliberately.
6. Library `recommend` takes `{ query }`; the API field is `brief` and is mapped.

## UNVERIFIED

- Entra's MCP authorization-server URL shape (oauth21 preview path in the design note). Default is the v2.0 issuer per tenant; `ENTRA_MCP_AUTHORITY` overrides.
- Exact `_meta` key names for protocol version and capabilities in spec 2026-07-28; we read two likely keys and never require them. Whether 2026-07-28 adds a discovery method: not implemented.
- Whether Copilot Studio and M365 Copilot send `MCP-Protocol-Version`, and which version.
- That Entra access tokens for a custom API carry `scp` for delegated and `roles` for app-only with `idtyp` as `entra.js` assumes (taken from entra.js, not re-checked here).
- `ATLAS_API_SCOPE`, `ATLAS_API_APP_ROLE`, `ENTRA_CLIENT_ID`, `ENTRA_MCP_AUTHORITY`, `MCP_ALLOWED_ORIGINS` are new setting names; not yet in `CONFIGURATION.md` (another editor owns it).
- Nothing was run against a live Entra tenant, Copilot Studio or a real MCP client. Tests use generated RSA keys and a fake JWKS fetch.

## Not done (by instruction)

No wiring in `app.js`/`worker.js`, no `authz.js` change, no CONFIGURATION/INTEGRATIONS/BUILD_STATUS edits, no manifest regeneration (`check_handoff.py --write-manifest` refuses inside a worktree; regenerate on merge).
