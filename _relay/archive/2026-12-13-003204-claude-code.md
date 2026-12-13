---
project: atlas-project-intelligence
shift: 2
agent: claude-code
updated: 2026-12-12 18:20 America/Toronto
status: ready-for-review
branch: main
head: 5974738
---

# Handoff: ATLAS project intelligence

Read first: this file, then `_relay/PLAN.md` (ordered plan), then `CLAUDE.md` (product rules, binding for every tool). Find code with `handoff/CODE_MAP.md`, not by scanning the repo. History: `handoff/BUILD_STATUS.md` (append only, newest at the bottom).

## Objective and acceptance criteria
Voice-first project intelligence for Mantu on the Cloudflare edge (`deploy/cloudflare-edge`) plus a single built HTML page. Done for the pilot when the exit criteria E1 to E12 in `_relay/PLAN.md` section E have evidence, and Tony signs go-live.

## Current state
- `main` at `5974738`. PRs #172 to #177 merged (#177 added this baton). Nothing deployed.
- Latest feature: ATL-130 admin AI providers (#176). Admins paste an OpenAI or Google key (AES-GCM, last 4 only), and Studio Try live talks to GPT-Live 1.1, gpt-realtime-2.1 / mini or Gemini Live through an admin-only WebSocket bridge. Sandbox only: never reaches a consultant interview.
- 140 open `cursor/*` PRs (#2 to #169) from a Cursor agent. The newest 30 (#132 to #169) are triaged in `_relay/CURSOR_PR_TRIAGE.md`; #2 to #131 are not.

## Done this shift (2026-12-10 to 12)
- #174 SCIM follow-ups, merged at `6ca6cfd`.
- #175 admin export and erasure for leavers, merged at `52ee43d`.
- #176 ATL-130, merged at `a8d4586`. Independent review: no key leak, no access bypass; 1 high, 1 medium, 6 low, all fixed test-first in `cf48c87`.
- `tests/interaction_studio_browser.py` fixed for six admin tabs (`cebc35f`).
- #177 relay baton merged at `5974738`. Read-only triage of cursor PRs #132 to #169: all 29 code PRs fix real bugs still on main, each with a regression test; see `_relay/CURSOR_PR_TRIAGE.md`.

## Tests actually run (on 55cef52, the head merged as a8d4586)
- `node --test tests/*.test.js`: 511 pass, 0 fail.
- `cd deploy/cloudflare-edge && node --test test/*.test.js`: 2230 tests, 2225 pass, 0 fail, 5 skipped.
- `python -m pytest tests/test_*.py -q`: 426 passed, 2 skipped.
- `python scripts/check_handoff.py . --dev-git-index`: 0 FAIL. `bash scripts/verify_page_build.sh`: exit 0.
- Browser: `tests/ai_browser.js` 68 checks, `tests/crm_browser.js` 99 checks, all 28 `tests/*_browser.py` pass.
- GitHub CI on #176: both `test` jobs SUCCESS.

## Gates (run all before any PR)
1. `python3 build.py` twice: output must be byte-identical. Then update line 1 of `deploy/cloudflare-edge/generated/PAGE_SHA256.txt` and run `bash scripts/verify_page_build.sh`.
2. Root node tests, edge node tests, pytest (commands above).
3. `python scripts/check_handoff.py . --dev-git-index --write-manifest`, commit `MANIFEST.json`, rerun without `--write-manifest`: 0 FAIL.
4. Browser suites. JS suites need `NODE_PATH` pointing at a `node_modules` with `playwright-core` and `CHROMIUM_PATH` set to a Chromium headless shell; Python suites need Playwright for Python.

## Executed side effects: do NOT repeat
- Merged #174, #175, #176, #177 on GitHub (2026-12-10 to 12). Pushed `feat/atl-130-ai-providers`, `docs/relay-baton`. No cursor PR was merged, closed or commented on.
- No deploys, no provider calls, no secrets set, no messages sent.

## Blockers
- Live provider tests: need Tony (keys, `AI_KEYS_SECRET`) and IT (Entra, Graph, Dynamics). See `_relay/PLAN.md` A and B. Mark such work `BLOCKED_EXTERNAL`, do not simulate it.

## Next steps (in order)
1. Cursor PRs, group 1 and 2 of `_relay/CURSOR_PR_TRIAGE.md`: one branch from `main` that cherry-picks #161, #145, #133, #140, #137 then #149, #148, #150, #146, #142, #147, #138, #134, #132 (source and test files only; regenerate `MANIFEST.json` once), full gates, independent review, one PR. Tony merges and closes the originals.
2. Triage cursor PRs #2 to #131 the same way (read-only), append to `_relay/CURSOR_PR_TRIAGE.md`.
3. ATL-68 Studio sandbox interview with a draft config (`src/studio-ui.js`, flag `bootstrap.studioSandbox`).
4. ATL-71/73 streaming speech and the Flux turn engine, sandbox only.
5. Update this baton and `handoff/BUILD_STATUS.md` after each merged PR.

## Decisions made (don't relitigate)
- Voice: Cloudflare Workers AI, ElevenLabs for languages Workers AI cannot speak. Python gateway frozen. Decision note: `handoff/decisions/ATL-60-interaction-studio.md`.
- OpenAI and Google: admin sandbox only until a processor decision. Speech-to-speech engines never reach consultant interviews.
- Default talker Llama; DeepSeek blocked as production talker.
- Microsoft first: Dynamics 365 first CRM; CRM notes written only on Approve; Entra-only API.
- Scale target 100,000 users; one library store per tenant behind a switch, off by default.
- Tony merges. Merge only at the reviewed head. Every change needs a failing-first test and an independent review.

## Watch out
- `build.py` writes four identical HTML aliases. Any `src/` change changes the page hash, so `PAGE_SHA256.txt` must be updated or CI fails.
- `MANIFEST.json` conflicts on every merge: take either side, then regenerate it.
- `ratelimit.js` and `security-log.js` (events, buckets) conflict often: keep both sides' entries.
- On macOS, two pytest `.GIT` casefold tests can fail locally and pass on Linux CI.
- No secrets in `_relay/`, logs or commits. Test keys in tests are synthetic (`sk-test-…`).
- Writing style for docs: no em dashes.
