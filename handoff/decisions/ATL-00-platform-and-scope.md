# ATL-00: Platform and scope decisions (Gate D0)

Status: PROPOSED. Each decision below is open until its owner signs it. Until then the "Default" column applies, and the "Blocks" column lists the work that waits.

## Context
The enterprise-readiness assessment of 9 December 2026 found that the interview and manager-review core is built and well tested. It also found that none of the six downstream Mantu systems is connected, that all records sit in one global Durable Object, that two backends implement the same product, and that there is no staging environment, restore drill or data-residency decision. Phase 1 and later work in the action plan depends on the ten decisions below.

## Decisions

| ID | Question | Owner | Default until signed | Blocks |
|---|---|---|---|---|
| D1 | Is Cloudflare approved as the production platform, or must ATLAS run on Mantu Azure / VibeApps? | Tony + Mantu IT | Cloudflare for dev and staging only; no production cut-over | ATL-01 production env, all of Phase 1 |
| D2 | Retire the Python gateway (`atlas_voice/`), or keep it as an optional GPU voice worker? | Tony | Freeze it: no new features; retire in Phase 1 | ATL-16 |
| D3 | 6,000 or 12,000 writers, and how many interviews per person per year? | Tony + Business | 12,000 writers (the headcount in `handoff/SCALE_PLAN.md:1-2`), one interview every 3 months (the busier end of its 3 to 6 month cadence) | ATL-13 load targets |
| D4 | May interview output feed HR decisions (MAAP, IMP, DNA skills), or only references and CVs? | DPO + HR | No: references and CVs only until a signed legal decision | ATL-30, ATL-32, ATL-33 |
| D5 | Which pilot countries, and must data be stored and processed in the EU? | Tony + DPO | EU-only storage and processing | ATL-12, processor selection |
| D6 | Who owns each downstream API contract (Spotlight, DNA, MiChat, IMP, MAAP, Project review), and by when? | Tony | Spotlight first; the others are not scheduled | Phase 3 |
| D7 | Who reviews when the manager is absent, and within what SLA? | Business owner | Delegate to the manager's manager; 10 working days | ATL-22 |
| D8 | Which system is master for client, project, person and skill identifiers? | Tony + Mantu IT | Person and manager: DNA. Client and project: CRM | ATL-14, ATL-35 |
| D9 | What is the voice budget per interview? | Tony | Measure first in ATL-50, then cap | ATL-50 |
| D10 | Who are the DPO and business owner who sign go-live? | Tony | None named: go-live cannot be scheduled | ATL-52 |

## Consequence
- Phase 0 tickets (environments, gated deploy, exception logging, backup and restore, CI scanning, legal track) proceed now; none of them depends on D1 to D10 except the production half of ATL-01.
- A default is a holding position, not a decision. Work that a default would make hard to undo (production data, HR feeds, a non-EU store) does not start on a default.
- When a decision is signed, update its row with the answer, the signer and the date, and keep the old default in the history of this file.

## Evidence
- Source: an external enterprise-readiness assessment and action plan of 9 December 2026, held outside this repository. Every claim below is checkable in the repository.
- Single global vault: `deploy/cloudflare-edge/src/worker.js:81` and ten `idFromName('global')` call sites (six in `app.js`, one each in `gaps.js`, `privacy.js`, `teams-routes.js`, `winloop.js`).
- Downstream systems not connected: `docs/privacy/PROCESSORS.md:19-21` (DNA, MiChat, IMP, Spotlight CMS, MAAP, Project Review, Teams). Code stubs for three of them in `deploy/cloudflare-edge/src/journey.js:19-37` (the code names MAAP "MAP").
- Processor locations "to verify": `docs/privacy/PROCESSORS.md`. `PROCESSORS.md:21` points to `docs/CONNECTIONS.md`, which does not exist in this tree.

## Sign-off

| ID | Answer | Signed by | Date |
|---|---|---|---|
| D1 | | | |
| D2 | | | |
| D3 | | | |
| D4 | | | |
| D5 | | | |
| D6 | | | |
| D7 | | | |
| D8 | | | |
| D9 | | | |
| D10 | | | |
