# ATL-83: scoring backend (TypeSafe JEV or Kev) and an offline comparison harness

Status: BUILT behind a flag, default unchanged, 2026-12-09. Kev is a sandbox pilot only. Nothing here approves Kev.
Scope: `deploy/cloudflare-edge`. The Python gateway (`atlas_voice/jev.py`) is frozen and unchanged (see Follow-ups).

## What Kev is

Kev (github.com/jaredpalmer/kev, Apache-2.0) is a family of small, self-hosted "Jev-like" decision models (0.8B, 4B, 9B, 27B, built on Qwen bases). It serves `POST /v1/systemone` with the same body and answer shape as TypeSafe System One: a `state`, a `model`, and `questions` of type `noul`, `choice` or `score`, answered with a score, a confidence and probabilities. Bearer auth is optional (`KEV_API_KEY` on the server side). Its README says the TypeSafe SDK works against a Kev server unchanged, so ATLAS only needs a different URL, key and model id.

## Self-reported evidence, not ours

All of the following comes from the Kev README and is the author's own measurement on public datasets, not on ATLAS data:

- A "Decision Index" on 14 held-out public datasets: Kev-4B 38.0, Kev-9B 41.0, Kev-27B 52.3, Jev 54.0.
- Accuracy on sources Kev never saw (dev / test): Kev-4B 0.817 / 0.838, Kev-27B 0.851 / 0.889, Jev 0.857 (dev only). Brier on new sources: Kev-4B 0.269, Kev-27B 0.225, Jev 0.211.
- The author states it is not a controlled comparison, because Jev's training data is unknown.

None of this says how Kev ranks a customer brief against a consultant story. That is the question ATL-83 lets us measure.

## What was built

1. `src/scoring-backend.js`: the one place that picks the scoring URL, key, model and headers. All six call sites use it: `jev.js` (next-question ranker), `customer-jev.js` (brief-to-story scoring), `classify.js`, `memory.js` (relevance), `memory-routes.js` (admin connection test) and `rating.js` (story rating). With `SCORING_BACKEND` unset the requests are byte-identical to before: the TypeSafe URL, each route's own model (story rating still pins `jev-1.13.0` and ignores `JEV_MODEL`), the same headers, `redirect: 'manual'` and the same timeouts. Variables are in `handoff/CONFIGURATION.md`.
2. Fail closed. `SCORING_BACKEND=kev` needs `KEV_BASE_URL` (https, no credentials, query or fragment) and a `KEV_API_KEY` (or `KEV_ALLOW_NO_KEY=1`, dev only). With `DATA_MODE=production` it also needs `KEV_PROCESSOR_APPROVED=1`. A refusal is a typed `ScoringConfigError` (`bad_backend`, `url_required`, `url_invalid`, `no_key`, `processor_not_approved`) and "scoring configured" becomes false, so the feature flags (`customerJev`, bootstrap `jev` and `jevClassify`) go off and every path falls back exactly as it does with no key today. A TypeSafe key never configures Kev.
3. `SCORING_THRESHOLDS`, keyed by backend: ranker gates (confidence 0.6, margin +0.5), `reviewThreshold` 0.70 and `strongScore` 70. These were tuned for Jev. The Kev row is a copy marked `calibrated: false`. When the selected backend is uncalibrated the next-question override, and the customer ranking result, carry `thresholdStatus: 'uncalibrated for kev'`. The customer-jev result keeps its pilot note in a new `thresholdNote`; with TypeSafe `thresholdStatus` is the unchanged pilot string. Bid results pass `thresholdStatus` through and label the method `+ Kev` instead of `+ JEV`.
4. `dev/scoring-compare.mjs`, with `dev/fixtures/scoring-synthetic.json` (40 invented briefs, 168 invented story pairs, 49 labelled strong, 10 briefs with no suitable story; clearly marked SYNTHETIC; labels are rule-made stand-ins). It replays the production customer-jev, ranker and classify code against two endpoints given as flags and reports, per dimension: agreement with labels (exact and within one level), Spearman rank correlation, Brier and expected calibration error over 10 bins for "supported match" (label >= 3, probability P(3)+P(4)); then strong-match precision, no-strong-match recall, and a paired bootstrap (resampling briefs, seeded) of B minus A with a 95% interval. It refuses any host that is not localhost, 127.0.0.1 or ::1 unless `--i-have-authorization`, sends a placeholder key, and never reads a real key from the environment.

## Why a sandbox pilot, not adoption

- The thresholds, the review cut-off and the 70-point strong cutoff are Jev numbers. Kev's probabilities are temperature-fitted on other data. Until the harness has run on real human-labelled ATLAS pairs, "strong match" from Kev means nothing we can defend, so results say `uncalibrated for kev`.
- The published numbers do not include our task (matching a customer brief to a story) or our rubric.
- Kev is a new processor. It cannot touch production data until it is approved (below).
- The bundled fixture proves the harness arithmetic (tests use stub servers with hand-computed metrics). It says nothing about either model.

## How to run the comparison

Start two endpoints you control on loopback (for example a Kev server on `127.0.0.1:8009` and a tunnelled or recorded TypeSafe-compatible stub), then:

```sh
cd deploy/cloudflare-edge
node dev/scoring-compare.mjs --a http://127.0.0.1:8001/v1/systemone --b http://127.0.0.1:8009/v1/systemone \
  --backend-a typesafe --backend-b kev --boot 1000 --out /tmp/compare.json
```

Do not point it at a remote host without written approval (`--i-have-authorization`). Replace the synthetic labels with real human labels (a separate approval, below) before reading anything into the numbers.

## What Tony must approve

1. A new processor host for Kev: Modal or a GPU VM, its region, and a DPA or equivalent. Until then `docs/privacy/PROCESSORS.md` carries Kev as a pending row and `KEV_PROCESSOR_APPROVED` stays unset.
2. GPU spend: Kev-4B needs an L40S or H100 class GPU, Kev-27B an 80 GB GPU. No estimate is made here; the pilot should run scale-to-zero and be capped.
3. Use of labelled ATLAS pairs (brief, story, human scores) for calibration and, if wanted later, fine-tuning. These are derived from real stories and consultants, so the labelling, who may label, the retention of the set and whether any of it may leave the tenant all need a decision. The harness never needs them to leave the machine.

## Follow-ups (not done)

- `atlas_voice/jev.py` (the frozen Python mirror) still posts to the TypeSafe URL. A base-URL and model config is not trivial there: the URL, key, model and headers are inline and its parity vectors (`test/jev-customer.vectors.json`, `test/gen_jev_parity.py`) pin the request. Left unchanged; do it only if the gateway is unfrozen.
- Per-backend calibration of the memory-relevance cut (0.5) and the classify "also" cut (0.6), which are not in the table.
- The unrelated `page-guard` failures noted in `handoff/BUILD_STATUS.md` (ATL-83 entry).
