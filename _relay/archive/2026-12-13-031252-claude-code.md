---
project: atlas-project-intelligence
shift: 3
agent: claude-code
updated: 2026-12-13 05:30 America/Toronto
status: ready-for-review
branch: cursor/groups-3-4 (PR #181, stacked on #180 and #179)
head: 9ccafe2
---

# Handoff: ATLAS project intelligence

Read first: this file, then `_relay/PLAN.md` (ordered plan), then `CLAUDE.md` (product rules, binding for every tool). Find code with `handoff/CODE_MAP.md`, not by scanning the repo. History: `handoff/BUILD_STATUS.md` (append only, newest at the bottom).

## Objective and acceptance criteria
Voice-first project intelligence for Mantu on the Cloudflare edge (`deploy/cloudflare-edge`) plus a single built HTML page. Done for the pilot when the exit criteria E1 to E12 in `_relay/PLAN.md` section E have evidence, and Tony signs go-live.

## Current state
- `main` at `15e8cf4` (#178 merged). Nothing deployed.
- PR #179 open (`swarm/integration`): the invariant swarm (Tony pointed the game "rageprompt" at ATLAS on 2026-12-12). Branches library, once, grief, rats, perf, deadcode merged; session partial (eb21cda excluded: its lease retake can leave a live window uncounted); bounds excluded pending Tony. Details and behaviour changes in the PR body and `handoff/BUILD_STATUS.md` (2026-12-13).
- Branches `swarm/*` (8) kept locally; only `swarm/integration` is pushed.
- PR #180 open (`cursor/groups-1-2`, base `swarm/integration`): 13 cursor fixes from triage groups 1 and 2, each test seen failing first, plus 6 fixes from an independent review (#147 masking, #161 zero span, #150 body cancel, #134, #146, #132). Gates on e858055: edge 2414 pass / 0 fail, root 523, pytest 433, handoff 0 FAIL. #145 not needed: Tony decided (2026-12-13) an admin test copy publishes once both lanes approve, which is #179's rule.
- PR #181 open (`cursor/groups-3-4`, base `cursor/groups-1-2`): triage groups 3 and 4 (#153, #139, #144 reworked; #151, #155, #154 with one page rebuild), plus review fixes (one whole-word client matcher for the report and N+1 email, link never masked; admin-published slides not called validated; pptx drops XML-forbidden characters) and a race fix in `tests/zero_config_edge_browser.py`. Gates on 9ccafe2: edge 2422 pass / 0 fail, root 533, pytest 433, browser 5 JS + 28 Python green.
- 140 open `cursor/*` PRs (#2 to #169); #132 to #169 triaged in `_relay/CURSOR_PR_TRIAGE.md`.

## Done this shift (2026-12-12 to 13)
- #178 cursor triage merged at `15e8cf4`.
- Swarm: 16 agents in round 1 (79 findings, 51 fixed), one fixer plus a fresh verifier per area in round 2. Each counterexample is a seeded replay under `deploy/cloudflare-edge/test/fixtures/swarm-seeds/`.
- Integration fixes: `ECHO_WINDOW` import restored in `src/session.js` (ca83113), consent receipt export in recording order (89671c2), dead-export replay allows the real import (63ff8f6).

## Tests actually run
- Per PR, in each PR body and the lines above (#179 on 63ff8f6, #180 on e858055, #181 on 9ccafe2). GitHub CI: #179 green; #180 and #181 read from the PR.

## Gates (run all before any PR)
1. `python3 build.py` twice: output must be byte-identical. Then update line 1 of `deploy/cloudflare-edge/generated/PAGE_SHA256.txt` and run `bash scripts/verify_page_build.sh`.
2. Root node tests, edge node tests, pytest (commands above).
3. `python scripts/check_handoff.py . --dev-git-index --write-manifest`, commit `MANIFEST.json`, rerun without `--write-manifest`: 0 FAIL.
4. Browser suites. JS suites need `NODE_PATH` pointing at a `node_modules` with `playwright-core` and `CHROMIUM_PATH` set to a Chromium headless shell; Python suites need Playwright for Python.

## Executed side effects: do NOT repeat
- Merged #174 to #178 on GitHub (2026-12-10 to 12). Pushed `swarm/integration` and opened PR #179, pushed `cursor/groups-1-2` and `cursor/groups-3-4`, opened PRs #180 and #181 (2026-12-13). No cursor PR was merged, closed or commented on.
- Removed the 8 swarm worktrees (`.claude/worktrees/wf_9946ef2c-def-*`) after confirming they were clean; branches kept.
- No deploys, no provider calls, no secrets set, no messages sent. Load and fuzz runs hit the local target only.

## Blockers
- Live provider tests: need Tony (keys, `AI_KEYS_SECRET`) and IT (Entra, Graph, Dynamics). See `_relay/PLAN.md` A and B. Mark such work `BLOCKED_EXTERNAL`, do not simulate it.

## Next steps (in order)
1. PR #179: if CI fails, fix on `swarm/integration` (regenerate `MANIFEST.json`, rebuild the page if `src/` changed). Tony merges.
2. Tony's decisions listed under "Open for Tony" in the #179 body (bounds erasure scope, DC-1 privacy flags, Studio config per tenant, voice gate lease, F9/F10 idempotency, rats product calls, PERF-5, D2/ATL-44). After a bounds decision, rebase `swarm/bounds` (8f9a912) and fix the legacy privacy-log pseudonymisation regression and the PLATFORM_CLOCK oracle false positive first.
3. Merge order #179, #180, #181 (retarget each to `main` after the one below merges). Then triage groups 5 (dev fakes #156 to #159) and 6 (frozen Python, optional) the same way. Open product gap from the #181 review: telemetry is purged only when an admin runs the purge, while the privacy disclosure states a retention period (no scheduled job).
4. Triage cursor PRs #2 to #131 read-only, append to `_relay/CURSOR_PR_TRIAGE.md`.
5. ATL-68 Studio sandbox interview with a draft config (`src/studio-ui.js`, flag `bootstrap.studioSandbox`); then ATL-71/73, sandbox only.

## Decisions made (don't relitigate)
- Voice: Cloudflare Workers AI, ElevenLabs for languages Workers AI cannot speak. Python gateway frozen. Decision note: `handoff/decisions/ATL-60-interaction-studio.md`.
- OpenAI and Google: admin sandbox only until a processor decision. Speech-to-speech engines never reach consultant interviews.
- Default talker Llama; DeepSeek blocked as production talker.
- Microsoft first: Dynamics 365 first CRM; CRM notes written only on Approve; Entra-only API.
- Scale target 100,000 users; one library store per tenant behind a switch, off by default.
- An admin test copy publishes once both lanes approve it (Tony, 2026-12-13); cursor #145 not applied.
- Tony merges. Merge only at the reviewed head. Every change needs a failing-first test and an independent review.

## Watch out
- `build.py` writes four identical HTML aliases. Any `src/` change changes the page hash, so `PAGE_SHA256.txt` must be updated or CI fails.
- `MANIFEST.json` conflicts on every merge: take either side, then regenerate it.
- `ratelimit.js` and `security-log.js` (events, buckets) conflict often: keep both sides' entries.
- On macOS, two pytest `.GIT` casefold tests can fail locally and pass on Linux CI.
- No secrets in `_relay/`, logs or commits. Test keys in tests are synthetic (`sk-test-…`).
- Writing style for docs: no em dashes.
- Several swarm branches touch the same files; merging one into another can drop an import another uses (it happened with `ECHO_WINDOW`). Run the full edge suite after every merge, not per branch.
- Write test output to a file named after the head (`$TMPDIR/edge-<sha>.txt`); a shared name gave a stale count once.
