# ATL-125: direct Entra ID sign-in and token validation (module built, NOT wired)

Date: 2026-12-10. Status: ATL-125a module and tests done. Nothing imports it; no route, setting or deploy changed.
Context: `ATL-120-enterprise-integrations.md` decisions 3 and 4 (sign-in "both, configurable"; API and MCP callers "Entra only").
Entra through Cloudflare Access stays the default and is untouched.

## What was built
`deploy/cloudflare-edge/src/entra.js`, pure, WebCrypto only, `fetch` and `now` injected, no network of its own.

1. `entraVerifier({ fetch, now, tenants, audiences, cacheMs = 1h, minRefetchMs = 30s }).verify(token, { kind: 'id'|'access', nonce?, requiredRoles? })`
   - RS256 only; alg is checked before any key lookup, so `none`, `HS*` and every other algorithm fail `bad_alg`.
   - The tenant is taken from the token's own `tid` (must be a UUID on the allow-list), then `iss` must equal exactly
     `https://login.microsoftonline.com/{tid}/v2.0`. No JWKS fetch happens for a tenant that is not allowed.
   - Keys from `https://login.microsoftonline.com/{tid}/discovery/v2.0/keys`, cached per tenant, selected by `kid`.
     An unknown kid triggers at most one refetch per `minRefetchMs` per tenant (a flood of bad kids costs nothing);
     concurrent callers share one fetch; a failed refresh keeps the previous good keys.
   - `aud` must be in `audiences` (client id GUID; `api://<client-id>` only if listed). `ver` must be `2.0`.
     `exp`, `nbf`, `iat` with 120 s skew. `kind:'id'` requires the nonce to match (constant time).
     `kind:'access'` with `requiredRoles` is any-of over the `roles` claim.
   - Returns `{ tid, oid, subject: 'tid:oid', email, name, roles, scp[], azp, idtyp, appOnly }`.
     `appOnly` is true for `idtyp: 'app'`; false for `idtyp: 'user'`; with no `idtyp`, true when the token has no `scp`.
   - Codes: `bad_token bad_alg tenant_not_allowed bad_iss jwks_unavailable unknown_kid bad_sig bad_version bad_aud expired
     not_yet_valid bad_claims bad_nonce missing_role bad_config token_exchange_failed`. Messages are fixed (`entra: <code>`).
2. `authorizeUrl`, `pkcePair`, `pkceChallenge`, `randomToken`, `tokenUrl`, `exchangeCode` (code + PKCE S256, confidential client).
   `tenantSegment` is a tenant GUID or `organizations` (`common`/`consumers` refused). `exchangeCode` returns only the id token;
   the secret is only in the form body; failures raise one generic error with no response body.
3. `sealSession`/`openSession` (HMAC-SHA-256 over base64url JSON, `exp`, constant-time compare, payload limited to
   `{ sub, tid, oid, email, name, roles, iat, exp }`), `sealTransient`/`takeTransient` (state, nonce, codeVerifier; 10 minutes;
   returns the data plus the cookie-clearing header), `cookieHeader` (`__Host-` prefix, `Max-Age`, `Path=/; Secure; HttpOnly; SameSite=Lax`,
   no Domain), `clearCookieHeader`, `readCookie`. Session and transient cookies use different HMAC contexts, so one cannot be replayed as the other.
   Secrets shorter than 32 characters are refused (`bad_config`).

Tests: `test/entra.test.js` (20) and `test/entra-oidc.test.js` (15), helpers in `test/entra-helpers.js` (not a test file).

## Settings the wiring will need (names only)
| Name | Kind | Meaning |
|---|---|---|
| `IDENTITY_SOURCE=entra-direct` | var | selects this path (`entra` stays Access-based) |
| `ENTRA_CLIENT_ID` | var | app registration client id; also the `aud` of id tokens |
| `ENTRA_CLIENT_SECRET` | secret | confidential-client secret (token exchange only) |
| `ENTRA_TENANTS` | var | comma list of allowed tenant GUIDs (existing name, same rules) |
| `ENTRA_REQUIRED_ROLE` | var | existing name, same rule |
| `SESSION_SECRET` | secret | 32+ characters, HMAC key for both cookies |
| `ATLAS_API_AUDIENCE` | var | `aud` accepted for access tokens of API/MCP callers (client id GUID of the API app; the same app is fine) |
| `ENTRA_SESSION_TTL_SECONDS` | var, optional | default 28800 (8 h) |

## Wiring plan for app.js (a later step, not done here)
- `GET /auth/login`: `state = randomToken()`, `nonce = randomToken()`, `{codeVerifier, codeChallenge} = await pkcePair()`;
  `Set-Cookie: cookieHeader(TRANSIENT_COOKIE, await sealTransient(...), {maxAge: 600})`; 302 to `authorizeUrl(...)`.
  `tenantSegment` = the single GUID in `ENTRA_TENANTS`, or `organizations` when several. Accept only a same-origin relative `returnTo`, stored inside the transient payload.
- `GET /auth/callback`: `takeTransient` (always send `clear`), compare `state` constant-time, reject if `error` is present or `code` is missing,
  `exchangeCode`, `verify(idToken, {kind:'id', nonce})`, then the existing tenant and `ENTRA_REQUIRED_ROLE` rules (the verifier already enforces
  the allow-list; the role rule is applied by the caller exactly as `entraIdentity` does today), then `sealSession` and `Set-Cookie`.
- `POST /auth/logout`: `clearCookieHeader(SESSION_COOKIE)`, CSRF/Origin rules as for any state-changing route. Optional redirect to Entra `end_session_endpoint` (UNVERIFIED detail).
- Where the cookie replaces the header: in `verifyAccess`'s caller path, when `IDENTITY_SOURCE === 'entra-direct'`, read `readCookie(cookie, SESSION_COOKIE)`
  instead of `cf-access-jwt-assertion`; `openSession` result maps to `{ sub: payload.sub, email, roles }` (name claims forwarded as `signinClaims` does today).
  Admin/reviewer binding in `authz.js` is unchanged (roles come from the same `roles` array).
- API and MCP callers (decision 4): a separate path reading `Authorization: Bearer`, calling `verify(token, {kind:'access', requiredRoles})`;
  app-only tokens (`appOnly`) are service callers keyed by `tid:oid` of the service principal, delegated tokens are people. No cookie, no CSRF needed for bearer calls.
  Cookie-authenticated unsafe methods keep the existing CSRF and Origin checks, unchanged.
- Tenant rules unchanged: tenant = `tid`, subject `tid:oid`, allow-list from `ENTRA_TENANTS`, no tenant from user input.
- Never forward or store the id token, access token or refresh token. `offline_access` is requested by default per the brief; since nothing stores a refresh
  token, the wiring step should drop `offline_access` from `scopes` unless refresh is built (session length is then the cookie TTL).

## What IT must configure in Entra (see also `deploy/cloudflare-edge/entra/README.md`)
- App registration; Authentication, Web platform redirect URI `https://<atlas-host>/auth/callback` (exact match); no implicit grant.
- A client secret for ATLAS (stored only in Cloudflare as `ENTRA_CLIENT_SECRET`). Supported account type: single tenant, or multi-tenant only if several Mantu tenants are listed.
- Manifest: `requestedAccessTokenVersion = 2` (Expose an API, app registration manifest) so access tokens are v2 and `aud` is the client id GUID.
- App roles (allowed member types Users/Groups, and Applications for service callers): `ATLAS.Admin`, `ATLAS.Reviewer`, `ATLAS.Presales`, plus `ATLAS.Interview` if `ENTRA_REQUIRED_ROLE` is used.
  Assign users or groups under Enterprise applications, Users and groups.
- Expose an API: an Application ID URI (`api://<client-id>`) if callers will use it; client-credentials callers request `<client-id>/.default` or `api://<client-id>/.default` and need the app role granted with admin consent.
- API permissions `openid profile email offline_access` (+ `User.Read`); optional claims on the id token: `email`.
- Optional: Conditional Access (MFA, managed device) applies automatically.

## UNVERIFIED (not confirmed against official Microsoft pages in this step; nothing was fetched)
- `idtyp` as an optional claim in v2 access tokens, and its exact values `app` and `user`; the fallback "no `scp` means app-only" is a heuristic.
- That v2 access tokens for an API always carry `aud` as the bare client id GUID when `requestedAccessTokenVersion = 2`, and when `api://` appears.
- `azp` (v2) versus `appid` (v1) naming; the module accepts either.
- The JWKS URL `/{tid}/discovery/v2.0/keys` and that one tenant's keys are published under every tenant path (the module only trusts the keys of the token's own allowed tenant).
- `organizations` as the authority segment for a multi-tenant sign-in with a GUID allow-list, and that `tid` in id tokens equals the signing tenant.
- `email` is not always present in id tokens (it is optional and unverified by Microsoft); `preferred_username` is used as the fallback and is display-only, never an authorization key.
- The `end_session_endpoint` logout flow and the 120 s clock skew being enough for the Entra clock.
- `response_mode=query` and the `scope` default for confidential web clients; Entra's behavior when `offline_access` is requested without a stored refresh token.
- Cookie-only transient state gives one-use only by clearing it on the callback; true server-side single use needs a Durable Object or KV entry (a replayed code is also refused by Entra).
