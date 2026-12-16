---
project: atlas-project-intelligence
shift: 5
agent: claude-code
updated: 2026-12-15 19:30 America/Toronto
status: in-progress
branch: atl-73/flux-turn-engine (PR #188, base main)
head: c56b5ab3 (main, #187 merged)
---

# Handoff: ATLAS project intelligence

Read first: this file, then `_relay/PLAN.md` (ordered plan), then `CLAUDE.md` (product rules, binding for every tool). Find code with `handoff/CODE_MAP.md`, not by scanning the repo. History: `handoff/BUILD_STATUS.md` (append only, newest at the bottom).

## Objective and acceptance criteria
Voice-first project intelligence for Mantu on the Cloudflare edge (`deploy/cloudflare-edge`) plus a single built HTML page. Done for the pilot when the exit criteria E1 to E12 in `_relay/PLAN.md` section E have evidence, and Tony signs go-live.

## Current state
- `main` at `f2b8df73`: #182 to #184 (cursor work) and #186 (ATL-68) are merged. Nothing deployed.
- Cursor PRs #1 to #169 are all triaged and every viable fix is on main. Still open for Tony: the 20 decision PRs listed in #184's body, #183's three questions (#115, #118, #109), and closing the applied, merged-equivalent and obsolete cursor PRs.
- #186 merged 2026-12-13: ATL-68 Studio Try live runs a sandbox voice interview on a draft config; sandbox on for every verified admin. Provider verified: nothing.
- #187 merged 2026-12-15: ATL-71 (streaming aura-2 speech): a Studio config switch `voice.streaming`, default off, published only through the 3-run sandbox gate. Plan: `/Users/tony/.claude/plans/atl-71-streaming-speech.md`. Progressive arrival of the stream is UNVERIFIED until a live sandbox run.
- ATL-73 (`flux-en` turn engine, sandbox only) is PR #188 (`atl-73/flux-turn-engine`, base main), reviewed, 6 review findings fixed: Flux ends the turn and supplies the transcript for a sandbox draft in English; publish refuses it; every failure falls back to classic with one `turn_engine_switch`. Plan: `/Users/tony/.claude/plans/atl-73-flux-turn-engine.md`. Page unchanged, MANIFEST refreshed. Flux behaviour is UNVERIFIED until a live sandbox run.
- ATL-23 (idempotent inbound docks) built on `atl-23/idempotent-docks`, not pushed: `/api/triggers` and `/api/directory/push` now require an `Idempotency-Key` (a sender must add it before the PM and DNA connections go live). Notes: `handoff/decisions/ATL-23-idempotent-docks.md`.
- Group 6 (frozen Python gateway: #152, #143, #141, #136, #135) not applied: the gateway is frozen; needs Tony's word.
- Swarm `swarm/bounds` (8f9a912) and session commit eb21cda still excluded; `swarm/*` branches kept locally.
- 140 open `cursor/*` PRs (#2 to #169); #132 to #169 triaged in `_relay/CURSOR_PR_TRIAGE.md`.

## ATL-20 (2026-12-15)
- Approval outbox built on `atl-20/outbox` (from `c56b5ab3`), not pushed, no PR. Mechanics only, fake targets; spotlight is blocked until ATL-21 (needs the Spotlight contract, D6). Note: `handoff/decisions/ATL-20-outbox.md`. Tony rebuilds the page and MANIFEST (no page source changed).

## Done this shift (2026-12-13)
- Cursor buckets A, B and C merged (#183, #184); ATL-68 merged (#186). Every finding was fixed test-first.

## Tests actually run
- Per PR, in each PR body.

## Gates (run all before any PR)
1. `python3 build.py` twice: output must be byte-identical. Then update line 1 of `deploy/cloudflare-edge/generated/PAGE_SHA256.txt` and run `bash scripts/verify_page_build.sh`.
2. Root node tests, edge node tests, pytest (commands above).
3. `python scripts/check_handoff.py . --dev-git-index --write-manifest`, commit `MANIFEST.json`, rerun without `--write-manifest`: 0 FAIL.
4. Browser suites. JS suites need `NODE_PATH` pointing at a `node_modules` with `playwright-core` and `CHROMIUM_PATH` set to a Chromium headless shell; Python suites need Playwright for Python.

## Executed side effects: do NOT repeat
- Pushed `cursor/batch-a` and `cursor/batch-b`, opened #183 and #184; merged #182 to #184 on Tony's 2026-12-13 word (retargeting each to main first). Merged #174 to #181 on GitHub (2026-12-10 to 13; #179 to #181 on Tony's 2026-12-13 approval, retargeting #180 and #181 to main first). Pushed `cursor/group-5`, opened PR #182. No cursor PR was merged, closed or commented on.
- No deploys, no provider calls, no secrets set, no messages sent. Load and fuzz runs hit the local target only.

## Blockers
- Live provider tests: need Tony (keys, `AI_KEYS_SECRET`) and IT (Entra, Graph, Dynamics). See `_relay/PLAN.md` A and B. Mark such work `BLOCKED_EXTERNAL`, do not simulate it.

## Next steps (in order)
1. Tony: decide the 20 cursor PRs in #184's body and #183's three questions; close the cursor PRs whose fix is on main.
2. Tony's decisions: bounds erasure scope, DC-1, Studio config per tenant, voice gate lease, F9/F10, rats, PERF-5, D2/ATL-44, group 6. After bounds: rebase `swarm/bounds` (8f9a912), fix the privacy-log pseudonymisation regression and the PLATFORM_CLOCK false positive.
3. Product gap: telemetry is purged only when an admin runs it, but the disclosure states a retention period. Decide: schedule it or change the disclosure.
4. When applying an old PR, never write its whole test file: apply only its diff (`git diff mb pr/N -- f | git apply -3`), or newer tests vanish.
5. Tony: merge #188 when CI is green. First real check after deploy: an admin runs Try live; compare `first_ms` and `counters.streamed` between streamed and whole-path sandbox runs. ATL-74 provider voices in the sandbox run path stay later.

## Decisions made (don't relitigate)
- Voice: Cloudflare Workers AI, ElevenLabs for languages Workers AI cannot speak. Python gateway frozen. Decision note: `handoff/decisions/ATL-60-interaction-studio.md`.
- OpenAI and Google: admin sandbox only until a processor decision. Speech-to-speech engines never reach consultant interviews.
- Default talker Llama; DeepSeek blocked as production talker.
- Microsoft first: Dynamics 365 first CRM; CRM notes written only on Approve; Entra-only API.
- Scale target 100,000 users; one library store per tenant behind a switch, off by default.
- An admin test copy publishes once both lanes approve it (Tony, 2026-12-13); cursor #145 not applied.
- Tony merges. Merge only at the reviewed head. Every change needs a failing-first test and an independent review.

## Watch out
- `build.py` writes one page, `ATLAS_Voice.html`. Any `src/` change changes the page hash, so `PAGE_SHA256.txt` must be updated or CI fails.
- `MANIFEST.json` conflicts on every merge: take either side, then regenerate it.
- `ratelimit.js` and `security-log.js` (events, buckets) conflict often: keep both sides' entries.
- On macOS, two pytest `.GIT` casefold tests can fail locally and pass on Linux CI.
- No secrets in `_relay/`, logs or commits. Test keys in tests are synthetic (`sk-test-…`).
- Writing style for docs: no em dashes.
- Merging parallel branches can drop an import another uses: run the full edge suite after every merge.
- Worktrees under `.claude/worktrees` make `check_handoff.py` FAIL (manifest-content): remove them before the MANIFEST step.
- `tests/swarm-perf-orb_browser.js` failed once in a full serial run and passed 9 of 9 reruns: keep the log if it fails again.
