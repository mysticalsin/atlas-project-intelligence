---
project: atlas-project-intelligence
shift: 5
agent: claude-code
updated: 2026-12-13 12:00 America/Toronto
status: ready-for-review
branch: cursor/batch-b (PR #184, base cursor/batch-a)
head: 04a1fbf7
---

# Handoff: ATLAS project intelligence

Read first: this file, then `_relay/PLAN.md` (ordered plan), then `CLAUDE.md` (product rules, binding for every tool). Find code with `handoff/CODE_MAP.md`, not by scanning the repo. History: `handoff/BUILD_STATUS.md` (append only, newest at the bottom).

## Objective and acceptance criteria
Voice-first project intelligence for Mantu on the Cloudflare edge (`deploy/cloudflare-edge`) plus a single built HTML page. Done for the pilot when the exit criteria E1 to E12 in `_relay/PLAN.md` section E have evidence, and Tony signs go-live.

## Current state
- `main` at `f53f696`: Tony approved and #179 (invariant swarm, 829d017), #180 (cursor groups 1 and 2, 4adc580) and #181 (cursor groups 3 and 4, f53f696) were merged in order on 2026-12-13, each at its reviewed head with CI green. Nothing deployed.
- PR #182 open (`cursor/group-5`, base main): dev fake fixes #156 to #159, each test seen failing first. Gates on 6e4c3fc: edge 2430 pass / 0 fail, root 533, pytest 433, handoff 0 FAIL; browser suites green except two intermittent orb suites (below).
- PR #183 open (`cursor/batch-a`, stacked on #182): bucket A of #1 to #131. 42 applied, #104 and #130 reworked, #88/#93/#98 reverted (unsafe features), 28 review fixes. Gates on 2459bd04: edge 2507 pass / 0 fail, root 535, pytest 547, 33 browser suites green, handoff 0 FAIL.
- Group 6 (frozen Python gateway: #152, #143, #141, #136, #135) not applied: the gateway is frozen; needs Tony's word.
- Swarm `swarm/bounds` (8f9a912) and session commit eb21cda still excluded; `swarm/*` branches kept locally.
- 140 open `cursor/*` PRs (#2 to #169); #132 to #169 triaged in `_relay/CURSOR_PR_TRIAGE.md`.

## Done this shift (2026-12-13)
- Bucket A applied and reviewed by four independent reviewers; every finding fixed test-first (PR #183).
- Bucket B and C (47 PRs) on PR #184: 19 reworked in full, 7 in part, 20 for Tony's decision, 1 obsolete (#66); 3 high review findings fixed. Gates on 04a1fbf7 green (edge 2579/0 fail, root 556, pytest 624, 35 browser suites).

## Tests actually run
- Per PR, in each PR body.

## Gates (run all before any PR)
1. `python3 build.py` twice: output must be byte-identical. Then update line 1 of `deploy/cloudflare-edge/generated/PAGE_SHA256.txt` and run `bash scripts/verify_page_build.sh`.
2. Root node tests, edge node tests, pytest (commands above).
3. `python scripts/check_handoff.py . --dev-git-index --write-manifest`, commit `MANIFEST.json`, rerun without `--write-manifest`: 0 FAIL.
4. Browser suites. JS suites need `NODE_PATH` pointing at a `node_modules` with `playwright-core` and `CHROMIUM_PATH` set to a Chromium headless shell; Python suites need Playwright for Python.

## Executed side effects: do NOT repeat
- Pushed `cursor/batch-a`, opened PR #183. Merged #174 to #181 on GitHub (2026-12-10 to 13; #179 to #181 on Tony's 2026-12-13 approval, retargeting #180 and #181 to main first). Pushed `cursor/group-5`, opened PR #182. No cursor PR was merged, closed or commented on.
- No deploys, no provider calls, no secrets set, no messages sent. Load and fuzz runs hit the local target only.

## Blockers
- Live provider tests: need Tony (keys, `AI_KEYS_SECRET`) and IT (Entra, Graph, Dynamics). See `_relay/PLAN.md` A and B. Mark such work `BLOCKED_EXTERNAL`, do not simulate it.

## Next steps (in order)
1. PRs #182 then #183 (stacked): if CI fails, fix on that branch and regenerate `MANIFEST.json`. Tony merges #182, retarget #183 to main, Tony answers its three questions (#115, #118, #109) and merges.
2. Tony's decisions: bounds erasure scope, DC-1, Studio config per tenant, voice gate lease, F9/F10, rats, PERF-5, D2/ATL-44, group 6. After bounds: rebase `swarm/bounds` (8f9a912), fix the privacy-log pseudonymisation regression and the PLATFORM_CLOCK false positive.
3. Product gap: telemetry is purged only when an admin runs it, but the disclosure states a retention period. Decide: schedule it or change the disclosure.
4. PR #184 (bucket B/C), stacked on #183: retarget down the stack as each merges. Its body lists the 20 PRs needing Tony's decision. When applying an old PR, never write its whole test file: apply only its diff (`git diff mb pr/N -- f | git apply -3`), or newer tests vanish.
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
- Merging parallel branches can drop an import another uses: run the full edge suite after every merge.
- Worktrees under `.claude/worktrees` make `check_handoff.py` FAIL (manifest-content): remove them before the MANIFEST step.
- `tests/orb_touch_browser.py` flake fixed on #182 (real-time wait after the click; proven by delaying the tab open). `tests/swarm-perf-orb_browser.js` failed once with an uncaught Node error in a full serial run and passed 9 of 9 reruns since: not reproduced, keep the log if it fails again.
