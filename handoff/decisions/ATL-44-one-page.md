# ATL-44 One page file

Medium. `build.py` wrote the same bytes to four files. Done when it writes one page file and every script, test and live document uses it.

Main checked before this branch: `0c4c00ad`. Branch: `atl-44/one-page`. Plan: `/Users/tony/.claude/plans/atl-44-one-page.md`.

## Decision

Keep `ATLAS_Voice.html`. Drop `ATLAS_Project_Intelligence.html`, `ATLAS_Intelligence.html` and `ATLAS_Voice_Studio.html`.

Why this name: it was already the pinned page (`verify_page_build.sh`, `tests/page-pin.test.js`, `deploy.sh`, `build_edge.py`, `local-edge.mjs`), and the frozen Python gateway reads and serves it (`atlas_voice/server.py`), so `atlas_voice/` needed no change. The deployed Worker serves none of the names; a navigation to `/ATLAS_Voice.html` already answers 302 to `/`, so no redirect was added.

## What changed

- `build.py` writes only `ATLAS_Voice.html`. The bytes are unchanged, so `PAGE_SHA256.txt` is unchanged.
- `scripts/verify_page_build.sh` snapshots, rebuilds and compares one file. The cmp-alias stage (exit 25) is gone.
- `scripts/check_handoff.py` check `html-aliases` now requires `ATLAS_Voice.html` and fails when any dropped name exists. The check name is kept so existing tooling that reads it still works.
- Tests: `page-pin.test.js`, `test_build_home.py`, `test_csp.py`, `test_handoff.py` assert one file and that the dropped names are not produced. `test_preview.py` asserts the dropped name answers 404.
- Scripts and browser tests that read a dropped name now read `ATLAS_Voice.html`. `scripts/preview.py` serves it on `/` and on `/ATLAS_Voice.html`.
- `runpod_bakeoff.sh` no longer excludes the three names from its upload (they no longer exist).
- `START_HERE.html` linked the dropped primary; it now links `ATLAS_Voice.html`.

## What still names a dropped file, on purpose

- Logs and history: past entries in `handoff/BUILD_STATUS.md`, `_relay/archive/`, `handoff/status/`, `handoff/provenance/`, `handoff/verification/`, `tests/run-v12/`, `tests/RESULTS.json`, and the decision notes `handoff/decisions/page-pin-refresh.md` and `check-handoff-rebuild.md` (they describe the build as it was then).
- The package folder name `ATLAS_Project_Intelligence/` (README `cd`, `00_START_HERE.md`, `CLAUDE_BUILD_PROMPT.md`, `handoff/CONFIGURATION.md`, `docs/REPOSITORY_MAP.md`, the systemd example). That is the directory and ZIP name, not a page file.
- Guards that name the dropped files so they cannot come back: `scripts/check_handoff.py`, `tests/page-pin.test.js`, `tests/test_build_home.py`, `tests/test_csp.py`, `tests/test_handoff.py`, `tests/test_bakeoff.py`, `tests/test_preview.py`.
- `MANIFEST.json` (Tony regenerates it; `primary` is set there, not by `check_handoff.py`, so it must become `ATLAS_Voice.html` when it is regenerated).

## Not verified here

Browser suites (Playwright is not installed in this environment) and the pytest files that import `aiohttp` (`test_csp.py` and others) were not run.
