# ATL-15: one outbound call helper

Plan: `assessment/ACTION_PLAN.md:138-141`. Built on `atl-15/egress` from `96d7d889`. Code: `deploy/cloudflare-edge/src/egress.js`.

## What it is

`egress(target, op, url, init, ctx)` is the only place in `src/` that calls the global `fetch` (plus one allowlisted line, the Cloudflare Access certs read in `app.js` `verifyAccess`, because it is the identity door and must work when every outbound target is switched off). It does the kill-switch check, the breaker, a per-attempt timeout, bounded retries and one log line carrying target, op, code and status. It returns the Response untouched. `test/egress-door.test.js` enforces it with an acorn lint (`test/egress-lint.js`); on origin/main the same lint flags 20 references in 13 call sites.

## `ATLAS_EXTERNAL_OFF`: what it means, and the mapping

`src/kill-switches.js` and `handoff/SECURITY_RUNBOOK.md` section 3 document `ATLAS_EXTERNAL_OFF=1` as: the external-confirmer role and `/confirm`, `/api/library/confirmations/*` answer 403. It is an inbound door for external people. It has nothing to do with outbound calls.

The plan's design mapped the `external` group of targets to this switch. That would have made the confirmation-channel switch also stop Teams, CRM, Graph and DNA, and an operator who flips it to contain an abused confirmation page would silently break integrations. So the mapping is **not** made:

- `ai` targets: stopped by `ATLAS_AI_OFF` (the documented meaning, "no model or third-party call that carries content").
- `external` targets (Teams, CRM connectors, Graph, DNA): stopped only by the new `ATLAS_EGRESS_OFF=<target,...>`. `ATLAS_EXTERNAL_OFF` and `ATLAS_INBOUND_OFF` do not touch them (tested).
- `auth` targets (Entra JWKS and code exchange, Teams OpenID and JWKS): never stopped by any switch, including `ATLAS_EGRESS_OFF` (tested).

`ATLAS_EGRESS_OFF` is a comma list of target names, or the family `crm`, read per request, case-insensitive, by name only in the flag_state line. The refusal codes: `AI_OFF` (the existing code, so `app.js` keeps its polite message), `EGRESS_OFF`, `EGRESS_OPEN`, `EGRESS_TIMEOUT`.

## Intentional behaviour changes

Each has a test that failed before the change.

1. A Teams send retries on 429 only (was 412, 429, 502, 504). A 502 or 504 can follow a post that already landed, and Bot Framework has no idempotency key. Token and member reads keep the old set. `test/teams.test.js`, `test/egress-external-sites.test.js`.
2. `ATLAS_AI_OFF` and `ATLAS_EGRESS_OFF` stop Hindsight, the JEV ranker, the memory relevance check, rating, classify, customer JEV, the memory test route, ElevenLabs, the voice providers and the s2s upgrade with no request sent, each through its caller's existing failure path. `ATLAS_EGRESS_OFF` also stops Teams, CRM, Graph and DNA. Rating answers `RatingError('switched_off')` before it spends a breaker trial. `test/egress-ai-sites.test.js`, `test/egress-external-sites.test.js`.
3. Breakers on `typesafe` (the JEV ranker, the relevance check, customer JEV, classify and the memory test route share one), `hindsight` and `dna`. The plan lists these in its design but not under behaviour changes; they are one, so they are listed here. While open, a call fails at once instead of waiting for its timeout; every caller already handles a failure there. Tested in `test/egress-ai-sites.test.js` and `test/egress-external-sites.test.js`.
4. The story-rating breaker survives LibraryStore eviction (`test/rating-breaker-persist.test.js`).
5. Entra JWKS and the code exchange gain a 10 s timeout; the exchange is never retried (`test/egress-external-sites.test.js`). The s2s upgrade gains a 10 s handshake timeout (it already had a 10 s timer in `s2s-engines.js`, so the visible behaviour is the same).
6. `/api/jev/classify` answers the polite AI-off message with code `AI_OFF` (503) when AI is off, where it used to call the model. A classify refusal by egress answers the route's generic 502, never egress text.

## Review fixes (independent review, same day)

- **Memory erase is never stopped (M2).** `forget-document`, `forget-all` and the `documents` list carry `aiSwitch: false, breaker: false`: neither `ATLAS_AI_OFF` nor a breaker stops a person deleting or listing their own memory. (`ATLAS_EGRESS_OFF=hindsight` still does: an operator who names Hindsight has chosen to stop all of it.) `retain` and `ensure-bank` honour `ATLAS_AI_OFF` by decision: they store model-adjacent content, so the AI switch should stop them. `recall` has its own breaker state (`hindsight:live`), so live recall timeouts cannot block anyone's remember. `GET /api/memory` answers 503 `unavailable: true` (no `documents` key) when the list call fails or is refused; it used to answer an empty list, which reads as "nothing stored".
- **Two TypeSafe breakers (M3).** `jev-rank` and `jev-memory` (2.5 s, live voice) use `typesafe:live`; `classify`, `jev-customer`, `probe` and rating use `typesafe`. Breakers are per isolate (only the rating one is persisted), so state is shared by every tenant served by that isolate: one tenant's failing calls can open a breaker for another's in the same isolate. That is acceptable for a provider outage (the provider is down for everyone) and wrong for a bad per-tenant key; a 401 or 403 is ignored by the breaker for that reason, and a per-tenant key id is the next step if it matters.
- **Only the trial may say `ignore` (L1).** A non-trial call ending 429, 401 or 403 while another caller's trial is in flight no longer reopens the breaker.
- **Refusal codes (L2).** The rating metric has `switched_off` (15). CRM and Graph answer `switched_off` (AI or EGRESS switch) or `circuit_open`, not `upstream`, and `noteMayBeStored` is false for them. A Teams send refused by a switch or breaker is recorded as "Teams sending is switched off by the operator for now. Nothing was sent.", not as an HTTP 503.
- **Visible fallback (L3).** `breakerStore` logs one line (`BREAKER_NOT_PERSISTED`, no other field) when `storage.kv` is missing.
- **Lint (M1).** A local named `fetch` no longer hides `globalThis.fetch`, `self.fetch` or `window.fetch`; four shadow plants were added.

## Behaviour kept

Timeouts, retry counts, retry statuses, `Retry-After` handling and the exact backoff delays of each site are unchanged (the existing tests assert the delays). So the "full jitter" in the plan's design is implemented and tested in `egress.js` (`jitter` per op) but **no shipped op uses it**: customer JEV, classify, Teams and the CRM connectors have tests that pin their exact delays, and jitter would change them. Turning it on is a one-line registry change with a decision of its own.

## Breaker state

The story-rating breaker is in the LibraryStore object's sync KV (`ctx.storage.kv`, key `egress:breaker:typesafe`). A trial that never settles (the object was evicted mid-probe) would otherwise block for ever, so a probe older than 120 s reads back as an elapsed window. Every other breaker is per isolate, as the plan says for Worker-context calls; the Interview object's calls (Hindsight, the JEV ranker) could take the same store, and that is left for a measured need.

## Not verified

- `ctx.storage.kv` on a real Durable Object. No workerd in this build (`workerd-do-conformance.test.js` skipped); the test uses a fake with the documented `get`/`put` shape. `breakerStore` falls back to memory when `storage.kv` is absent, and says so (`persisted: false`).
- No provider was called. Every test uses a fake fetch.
- The s2s upgrade race (a socket that arrives after the handshake timeout is accepted and closed) is tested with a fake, not a real WebSocket.

## Out of scope, as planned

Kill switches from storage (ATL-46); a Workers AI binding wrapper; tuning any timeout; a Teams idempotency key.
