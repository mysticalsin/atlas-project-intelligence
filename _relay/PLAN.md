# ATLAS plan: what is left, in order

Updated 2026-12-12 18:20 America/Toronto by claude-code. Live status is in `_relay/HANDOFF.md`; full history is in `handoff/BUILD_STATUS.md`. Tony also keeps a visual tracker (the "Atlas Floor Map" Claude artifact); this file is the copy other agents can read.

How every ticket is built (Code Factory Procedure, mandatory): branch or worktree from `main`, a test that fails first, the fix, all gates (see HANDOFF "Gates"), an independent review with every finding fixed test-first, push, PR against `main`, CI green. Tony approves each merge; merge only at the reviewed head (`gh pr merge N --merge --match-head-commit <sha>`). Nothing is deployed without Tony.

## A. Waiting on Tony (do not do these for him)

1. ATL-130 go-live: set the Worker secret `AI_KEYS_SECRET` (32+ characters), paste an OpenAI key in Admin > AI providers, press Test connection, then open Studio > Try live with GPT-Live 1.1. The first real session should confirm the UNVERIFIED items in `handoff/decisions/ATL-130-admin-ai-providers.md`: GPT-Live voice list and `marin` default, the GPT-Live barge-in signal, a 5 minute Worker WebSocket bridge, whether Workers Logs record `Sec-WebSocket-Protocol`.
2. Processor decision for OpenAI and Google (`AI_PROCESSORS_APPROVED`, `docs/privacy/PROCESSORS.md`). Until then both stay admin sandbox only.
3. File the Workers AI limit increase form (sized for 250 interviews at once).
4. Go-ahead for the staging load test (ATL-111, `bc4ffab`) and the staging restore drill (ATL-112, `6b4b368`).
5. At deploy: migrate the shared library store or start fresh per tenant (ATL-107/108).
6. Approve the Kev scoring host (ATL-83) if Kev is wanted.
7. SCIM: decide what happens when the store is down during a lockout check (ATL-125b; today it is recorded as Tony's decision).

## B. Waiting on Mantu IT

- Entra app registration, the ATLAS.Admin / Reviewer / Presales roles, Graph `User.Read.All` consent, SCIM provisioning with objectId as externalId.
- A Dynamics 365 sandbox for the CRM live test (ATL-120/121/123).
- Cloudflare Access bypass for `/api/v1`, MCP, auth and SCIM paths.

## C. Next build work an agent can start now

1. Land the open `cursor/*` PR fixes (140 open, #2 to #169). #132 to #169 are triaged with an order in `_relay/CURSOR_PR_TRIAGE.md`: fold groups 1 and 2 into one cherry-pick branch, rework #153 / #139 / #144, batch the frontend three. Then triage #2 to #131 the same way. Never merge or close them yourself: list them for Tony.
2. ATL-68: Studio sandbox interview that runs a draft interaction config. `src/studio-ui.js` waits on `bootstrap.studioSandbox === true` (default false). ATL-130 Try live is a separate provider showcase and does not cover this.
3. ATL-71/73: streaming speech, then the Flux English turn engine (sandbox only).
4. ATL-01/02: staging and production environments on a Mantu domain, deploy only CI-green commits, rollback runbook (needs D1 platform decision in `handoff/decisions/ATL-00-platform-and-scope.md`).
5. Remaining phases from the 38-ticket plan: Phase 1 vault proof (ATL-10 to ATL-16), Phase 2 Spotlight outbox and connector (ATL-20 to ATL-24), Phase 3 more connectors (ATL-30 to ATL-37), Phase 4 modular front end and config (ATL-40 to ATL-46), Phase 5 pilot proof (ATL-50 to ATL-52). Exit criteria: section E below. Full ticket list: Floor Map "Action plan" section; summary in `handoff/BUILD_PLAN.md`.

## D. Not done anywhere (be honest about these)

- No live call yet to OpenAI, Google, Microsoft Graph, Entra, Dynamics or any CRM.
- Nothing deployed from these PRs.
- Live interview quality, voice latency and barge-in are unmeasured on the selected Workers AI path.

## E. Pilot exit criteria (go-live evidence pack, ATL-52)

| Id | Criterion | Evidence |
|---|---|---|
| E1 | Approved platform with dev, staging and prod on a Mantu domain | Decision record and live staging URL |
| E2 | No deploy without green CI; rollback rehearsed | Blocked deploy on red CI; rollback log |
| E3 | Every 5xx and provider failure logged with request id, alert within 5 minutes | Forced-throw drill in staging |
| E4 | Restore from platform recovery and from an off-platform export | Restore drill; audit chain verifies |
| E5 | Entra on, roles by config, cross-tenant reads refused | Automated 403 test on staging config |
| E6 | Data in the agreed jurisdiction; every AI processor has location and DPA | Processor register signed by DPO |
| E7 | Legal decision per downstream feed | Signed decision per feed |
| E8 | Agreed p95 for save and search at 50,000 records, 250 readers | Load test report |
| E9 | Approved records reach Spotlight exactly once, replay-safe, with dead-letter | Outbox contract tests and sandbox delivery |
| E10 | No single-manager review bottleneck | Pilot SLA report |
| E11 | One implementation of each policy | Python duplicates retired or isolated |
| E12 | Topic, role, theme or language changes ship by config | Config change demo |
