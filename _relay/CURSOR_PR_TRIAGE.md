# Triage: open `cursor/*` PRs #132 to #169

Done 2026-12-12 by claude-code (read-only: nothing merged, closed or commented). Base for every check: `main` at `a8d4586`.

Scope: these are the newest 30 of **140 open `cursor/*` PRs (#2 to #169)** from a Cursor agent. #2 to #131 are not triaged yet.

## How it was checked
- Every PR head fetched and test-merged against `origin/main` with `git merge-tree`.
- Each PR's new test run on main (bug still there?), then with the PR's source change (fix works?). Python in a scratch venv with `requirements-test.txt`.

## Facts that hold for all 30
- All 29 code PRs branch from `8b0972e` (2026-11-20), 50 commits behind main.
- Each is one source file, one new test file and a hand-edited `MANIFEST.json`. 20 conflict only on `MANIFEST.json`: regenerate it, do not hand-merge it.
- CI is red on all of them for an environmental reason: missing `ffmpeg` (17 `test_voice.py` tests) in the old runner; main's CI is green now. Rerun CI after rebasing. (Checked on #169 and one other; older logs expired.)
- All 29 code PRs have a regression test that fails on current main and passes with the fix, except #144 (see below). None is already fixed on main.

## Table

| PR | What | Area | Conflicts | Recommendation |
|---|---|---|---|---|
| 169 | Cursor portfolio backlog snapshot | docs | none | close (stale agent ledger, fails manifest check) |
| 161 | Consent sweep with missing category | edge, consent | MANIFEST | rebase, merge |
| 159 | Hindsight title word | dev fake | MANIFEST | rebase, merge (low) |
| 158 | Capitalised bid buyer | dev fake | MANIFEST | rebase, merge (low) |
| 157 | Sheet challenge answers | dev fake | none | rebase, merge (low) |
| 156 | TypeSafe bracket path | dev fake | MANIFEST | rebase, merge (low) |
| 155 | XML noncharacters in docx | `src/` | none | rebase, rebuild HTML, merge |
| 154 | Draft pptx warning | `src/` | none | rebase, rebuild HTML, merge |
| 153 | Telemetry retention disclosure | edge, privacy | MANIFEST + `operate.js` | needs rework |
| 152 | Transcript cap | `atlas_voice` (frozen) | none | low priority |
| 151 | Client name in N+1 draft | `src/`, confidentiality | MANIFEST | rebase, rebuild HTML, merge |
| 150 | Cancel oversized DNA body | edge | MANIFEST | rebase, merge |
| 149 | Bare journey note erases a confirmed one | edge, data loss | none | rebase, merge |
| 148 | Teams event without dashed ids | edge, identity | MANIFEST | rebase, merge |
| 147 | URL as contact name | edge | MANIFEST | rebase, merge |
| 146 | Confirmations past inbox page 1 | edge | MANIFEST | rebase, merge |
| 145 | Admin bypass lost on lane approval | edge, publish access | MANIFEST | rebase, merge |
| 144 | Rating guard trips on field names | edge, confidentiality | MANIFEST | needs rework |
| 143 | Blank memory text | `atlas_voice` (frozen) | none | low priority |
| 142 | Blank title before scoring | edge | MANIFEST | rebase, merge |
| 141 | Wiki export line break | `atlas_voice` (frozen) | none | low priority |
| 140 | Other-project memories on relevance failure | edge, privacy | MANIFEST | rebase, merge |
| 139 | JEV half-point margin | edge | MANIFEST + `jev.js` | needs rework |
| 138 | Short gap ask | edge | MANIFEST | rebase, merge |
| 137 | Teams serviceUrl query or fragment | edge, outbound URL | MANIFEST | merge one of #137 / #84, close the other |
| 136 | Bulgarian hard sign | `atlas_voice` (frozen) | MANIFEST | low priority |
| 135 | Ghe-with-upturn fold | `atlas_voice` (frozen) | none | low priority |
| 134 | Abbreviation turn end | edge | MANIFEST | rebase, merge |
| 133 | Memory forget id not a token | edge, erasure | MANIFEST | rebase, merge |
| 132 | Zero ask limit | edge | MANIFEST | rebase, merge |

## Rework notes
- **#153:** main now also purges voice runs; apply the same 7 to 3650 day clamp to that path.
- **#139:** main's `choose()` now uses `thresholds.rankerMargin`; re-apply the tolerance there. The bug is still present (the PR's test returns null on main).
- **#144:** the test's fake library lacks `backfillNames`, which main now requires, so the test errors on main and with the patch. Update the stub. Dropping key-name scanning is safe only while reference keys are a fixed schema (`ratingInput`); add a code comment saying so.
- **#155, #154, #151:** change `src/` without running `build.py`. After rebasing: rebuild, update line 1 of `deploy/cloudflare-edge/generated/PAGE_SHA256.txt`, run `bash scripts/verify_page_build.sh`. Batch the three so the page hash changes once.

## Spot-checked correct (diff read)
- **#161:** a missing consent category returned `undefined`, the caller checked only `=== null`, retention became 0 and the cutoff "now": every consent receipt would be swept. Returning `null` fixes it (`library.js:342` is the only caller). Extra hardening worth adding: refuse when the category's span is 0 too.
- **#145:** one lane approval after an admin publish reset the status to `pending` (silent unpublish), and two approvals could publish an admin test copy. The fix keeps `admin_bypass`; a change request still ends it.
- **#133:** old code stripped bad characters, then deleted whatever id remained (could be another document). New code refuses unless the id matches `^[A-Za-z0-9_-]{1,100}$`; stored ids fit.
- **#140:** a throwing relevance check kept every recalled memory, leaking other projects' memories. The fix keeps only rows tagged with the current project (fails closed).
- **#137 / #84:** both refuse a query, fragment or bare `?` / `#` before adding the activities path; host allow-list and userinfo checks kept. #84 is slightly stricter.

## Suggested order
Fold groups 1 and 2 into one cherry-pick branch from `main` (regenerate `MANIFEST.json` once) rather than about 20 separate rebases. Each still needs the full gates and an independent review before its PR; Tony merges.
1. Consent and access: #161, #145, #133, #140, #137 (close #84).
2. Edge data integrity and identity: #149, #148, #150, #146, #142, #147, #138, #134, #132.
3. Rework first: #153, #139, #144.
4. Frontend, one page rebuild: #151, #155, #154.
5. Dev fakes: #156, #157, #158, #159.
6. Frozen Python gateway, optional: #152, #143, #141, #136, #135.
7. Close #169. Closing PRs is Tony's call.
