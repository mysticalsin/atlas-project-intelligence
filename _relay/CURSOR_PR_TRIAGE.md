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

## Triage of #1 to #131 (2026-12-13, read-only, against main f53f696)

Method: for each open PR, its own unit tests were run on current main, then with its source diff applied (`git apply -3`), in a scratch worktree. Generated files (page aliases, pin, CSP, MANIFEST) were left out of the apply. Only the PR's own tests were run, not the full suites, and duplicates were not checked yet. Nothing was merged, closed or commented on. A test that fails on main may fail only because it imports a file the PR adds.

| Bucket | Meaning | Count |
|---|---|---|
| A | Test fails on main, fix applies cleanly, test passes: merge candidate after a duplicate check and full gates | 47 |
| B | Test fails on main, fix conflicts with current code: rework or close | 44 |
| C | Fix applies but its test still fails on current main: rework | 3 |
| D | Test already passes on main: bug fixed meanwhile, close | 4 |
| E | No unit test: review by hand | 8 |
| F | Large feature PR (over 40 files): owner decision, not a cursor fix | 5 |

### A: merge candidates

- #75 Quote spreadsheet cells when a lead hides a formula starter (1 tests)
- #76 Reject unequal lengths in the timing-safe compare (1 tests)
- #77 Store an invitation source up to 254 characters (1 tests)
- #78 Keep a string quality field from being mapped as rows (1 tests)
- #79 Refuse an oversized voice start with an error (1 tests)
- #80 Match invitation erase tenant trim to JavaScript trim (1 tests)
- #81 Match a journey tenant id without regard to letter case (1 tests)
- #82 Escape a semicolon in an interview calendar summary (1 tests)
- #86 Refuse a capitalised production data mode when a demo switch is on (1 tests)
- #87 Keep needs-work stories out of the pre-sales queue (1 tests)
- #88 Show project impact beside each consultant's scope (1 tests)
- #89 Refuse a username or password in a Teams package URL (1 tests)
- #90 Refuse an absolute-form target on the local preview (1 tests)
- #91 Refuse an operator grant that would not store its reference (1 tests)
- #93 Attach a success story to a group or a multi-consultant project (1 tests)
- #95 Reject a quote that is only a slice inside a longer word (3 tests)
- #96 Scrub client names before the snippet cut (1 tests)
- #97 Refuse erase when subject rate-limit rows would remain (1 tests)
- #98 Wire story links into the live registry (2 tests)
- #100 Refuse an operator endpoint that is not a plain URL (1 tests)
- #101 Keep a limitation that only sits inside a longer word (1 tests)
- #102 Keep a bid sector boost on the whole word (1 tests)
- #103 Keep a library industry boost on the whole word (1 tests)
- #104 Keep a gap quote that is its own word (1 tests)
- #105 End a sentence after a contraction (2 tests)
- #108 Keep a speaker label on each kept report line (2 tests)
- #109 Refuse an email longer than the stored cap (1 tests)
- #110 Keep customer ranking order on the gateway sum (1 tests)
- #111 Keep a thousands comma as the same figure (1 tests)
- #112 Keep a dated clock out of the phone mask (1 tests)
- #113 Keep a pilot coming out of testing off the disclosure flag (1 tests)
- #114 Refuse git metadata hidden by a trailing dot or space (1 tests)
- #115 Capitalise the letter after an apostrophe in an email name guess (1 tests)
- #116 Record the typed draft sentence on the consent receipt (1 tests)
- #117 Keep an impossible interview slot off the calendar file (1 tests)
- #118 Let a failed preference save be retried at once (1 tests)
- #119 Keep attributed PowerPoint text runs (1 tests)
- #120 Keep a hash inside an env assignment (1 tests)
- #121 Refuse a confirmer whose address differs only by case (1 tests)
- #122 Keep a non-ASCII question from ending the interview (1 tests)
- #124 Accept one Entra audience UUID in either case (1 tests)
- #125 Count letters in a spaceless gap answer (2 tests)
- #126 Keep the last chat delta when the stream ends (1 tests)
- #127 Keep win-loop totals current after an outcome correction (1 tests)
- #129 Reject a record_details payload that is not a list (1 tests)
- #130 Count awaiting pre-sales only while that lane is open (1 tests)
- #131 Keep a retained memory from splitting a character (1 tests)

### B: conflicts

- #15 Atlas: fail closed when the signed-in identity changes (2 tests)
- #16 Stop blank labels and crashes in the record dialog (2 tests)
- #17 Resolve a throwing interactive rating onEnd (1 tests)
- #18 Refuse invalid ask-runner counts and correct the PR10 check command (1 tests)
- #19 Classify vacuum and reindex aliases, and walk EXPLAIN QUERY PLAN (3 tests)
- #21 Fail closed on four check_handoff residuals (1 tests)
- #23 Show a role, a summary, and a link as text (4 tests)
- #25 Reap orphaned check_handoff git homes without deleting a live one (2 tests)
- #27 Refuse empty and comment-only SQL with SQL_EMPTY (3 tests)
- #29 Prepare Atlas to be published as open source (1 tests)
- #30 Remove the mailbox and live deployment identifiers from HEAD (7 tests)
- #32 Fix sweep 01 small-logic findings M2, M4, L1–L4 (8 tests)
- #34 Fix Sweep 01 library merge, import, lock, review deadline, and impact (8 tests)
- #35 Sweep 01 groups 2–8 and ATLAS-09: cap the wiki list and close the edge gaps (9 tests)
- #36 Add an uncalled artifact lifecycle so an unverified publish is illegal (1 tests)
- #37 CI installs the hashed locks and runs the locked workerd proofs (6 tests)
- #39 Keep a withheld utterance out of the confirmation read-back (4 tests)
- #40 Catch the placeholder spellings the sql-bound guard missed (1 tests)
- #41 Cover the CV brand tagline from make test-ui (6 tests)
- #42 Tailor a CV from a stored requirement (5 tests)
- #45 Make the interactive rating attempt lifecycle explicit (2 tests)
- #47 Make the colleague confirm page lifecycle explicit (2 tests)
- #48 A29: early Nova-3 batches and a cancellable draft (2 tests)
- #49 Use one persona and one greeting set (10 tests)
- #51 Sweep 01 group 11: voice prompt transport (B4, HAM-03, ARTEX-10) (3 tests)
- #55 A22 row 5: PersonaPlex voice socket is one phase (1 tests)
- #56 Sweep 01 group 14: durable rate limits and serialized consent (4 tests)
- #57 A22 row 6: browser voice status is one phase (1 tests)
- #58 Sweep 01 group 13: pin Access certs and derive the forwarded identity (9 tests)
- #59 A22 rows 2-4: interview status, probe budget, cascade run (3 tests)
- #60 Sweep 01 group 9: profile retention, overlapping edits, and directory lookup (3 tests)
- #63 Stop re-appending story text and partial client tokens (2 tests)
- #65 Classify a timer abort as a timeout by error code (2 tests)
- #66 Advance the audit anchor inside appendAudit (2 tests)
- #67 Keep the privacy-delete receipt across a later failure (1 tests)
- #69 Match dev trailing-slash excludes as a prefix (1 tests)
- #71 Sweep 01 group 10: erase addresses and stamp Teams tenants (9 tests)
- #72 Keep an in-flight consent receipt with its grant (1 tests)
- #73 Refuse a development identity that cannot be a request header (1 tests)
- #74 Refuse a listed .dev.vars file in release hygiene (1 tests)
- #85 Include invitations a subject sent in the export (1 tests)
- #106 Keep the retention cutoff on the captured clock (1 tests)
- #107 Scrub sheet client names before JSON encoding (1 tests)
- #128 Keep a blocked security-log URL down to its origin (1 tests)

### C: fix not enough on current main

- #31 Sweep 01: failing tests for confirmed findings (8 tests)
- #54 Sweep 01 group 17: keep Entra bootstrap secrets off curl argv (1 tests)
- #83 Keep a string memory list as one value (1 tests)

### D: already fixed on main

- #38 Sweep 01 high-risk fix plans (for plan debate, docs only, do not merge) (conflict)
- #52 Scrub inherited ATLAS_DEPLOY_STUB from the page-guard harness (no-src)
- #84 Refuse a Teams serviceUrl that hides the conversation path (conflict)
- #123 Stop a streamed project trigger past 16 KiB (conflict)

### E: no unit test

- #20 Keep long story titles inside their containers (browser test only)
- #22 Plan: build generated files and pages in the pipeline (R1+R2) (no test)
- #46 Backlog high-risk plans (for plan debate, docs only, do not merge) (no test)
- #61 Wrap an unbroken aiScore inside the reference dialog (browser test only)
- #62 Print aiScore only when it is a finite number (browser test only)
- #64 Raise short studio controls and summaries to 44 px (browser test only)
- #92 Keep gateway secrets out of the voice codec process (no test)
- #94 Show project impact in the record dialog (no test)

### F: large feature PRs

- #1 ATLAS Agent Brain v2.1 + v2.2: humane interview, multilingual, GDPR controls, strict CSP, unslop UI (+75507/-3919 f505)
- #2 Put every paid model call under the same $5 ledger (+7285/-466 f102)
- #4 Preview gate8: fake-data Cloudflare preview behind a separate Access app, under the $5 cap (+1317/-34 f28)
- #44 Fix sweep 01 UI shell, navigation, and library record (+760/-326 f64)
- #53 Sweep 01 group 12: UI shell fixes on main (+985/-184 f41)
