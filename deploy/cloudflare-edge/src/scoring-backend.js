// ATL-83: the one place that decides where a "System One" scoring request goes (TypeSafe JEV today, optionally a
// self-hosted Kev behind the same POST /v1/systemone body and answer shape). Every call site asks scoringTarget()
// for the URL, key, model and headers; nothing else in the Worker names a scoring host or a scoring key.
//
//   SCORING_BACKEND        typesafe (default) | kev. Anything else is refused.
//   JEV_BASE_URL           typesafe only, default https://api.typesafe.ai/v1/systemone
//   KEV_BASE_URL           kev only, required
//   TYPESAFE_API_KEY / KEV_API_KEY   the key, by name; never logged, never put in a URL
//   KEV_MODEL              kev model id, default kev-4b (typesafe keeps each route's own model)
//   KEV_ALLOW_NO_KEY=1     DEV ONLY: let kev run without a key (no Authorization header)
//   KEV_PROCESSOR_APPROVED=1   required for kev when DATA_MODE=production: Kev is a new processor (docs/privacy/PROCESSORS.md)
//
// Fail closed: anything not valid is a typed ScoringConfigError, and scoringConfigured() is false, so every caller
// falls back exactly as it does with no key today.
export const DEFAULT_SCORING_URL = 'https://api.typesafe.ai/v1/systemone';
export const KEV_DEFAULT_MODEL = 'kev-4b';

// Gates tuned for Jev (jev.js ranker, customer-jev.js review and strong cutoff). Kev starts as an uncalibrated copy:
// the numbers are not evidence for Kev until scoring-compare.mjs has run on labelled pairs.
export const SCORING_THRESHOLDS = Object.freeze({
  typesafe: Object.freeze({ calibrated: true, rankerConfidence: 0.6, rankerMargin: 0.5, reviewThreshold: 0.70, strongScore: 70 }),
  kev: Object.freeze({ calibrated: false, rankerConfidence: 0.6, rankerMargin: 0.5, reviewThreshold: 0.70, strongScore: 70 }),
});

export class ScoringConfigError extends Error {
  constructor(code, message) { super(message); this.name = 'ScoringConfigError'; this.code = code; this.status = 503; }
}

export function scoringBackend(env) {
  const raw = String(env?.SCORING_BACKEND ?? '').trim().toLowerCase();
  if (raw === '' || raw === 'typesafe') return 'typesafe';
  if (raw === 'kev') return 'kev';
  throw new ScoringConfigError('bad_backend', 'SCORING_BACKEND must be typesafe or kev.');
}

function checkedUrl(raw, name) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) throw new ScoringConfigError('url_required', name + ' is required.');
  let u;
  try { u = new URL(text); } catch { throw new ScoringConfigError('url_invalid', name + ' is not a valid URL.'); }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) throw new ScoringConfigError('url_invalid', name + ' must be https with no credentials, query or fragment.');
  return u.href;
}

// Thresholds for the selected backend (the typesafe row when the backend value is invalid: nothing is called then).
export function scoringThresholds(env) {
  try { return SCORING_THRESHOLDS[scoringBackend(env)]; } catch { return SCORING_THRESHOLDS.typesafe; }
}
// null when the table was tuned for this backend; else the text a result carries.
export function thresholdStatusOf(env) {
  let backend; try { backend = scoringBackend(env); } catch { return null; }
  return SCORING_THRESHOLDS[backend].calibrated ? null : 'uncalibrated for ' + backend;
}
export const scoringLabel = env => { try { return scoringBackend(env) === 'kev' ? 'Kev' : 'JEV'; } catch { return 'JEV'; } };

// route: { model: the route's current default, pinned: true when typesafe must ignore JEV_MODEL (story rating) }.
export function scoringTarget(env, { model, pinned = false } = {}) {
  const backend = scoringBackend(env);
  if (backend === 'kev') {
    if (String(env.DATA_MODE || '').toLowerCase() === 'production' && env.KEV_PROCESSOR_APPROVED !== '1')
      throw new ScoringConfigError('processor_not_approved', 'Kev is not an approved processor for production data (set KEV_PROCESSOR_APPROVED=1 only after approval).');
    const url = checkedUrl(env.KEV_BASE_URL, 'KEV_BASE_URL'), key = env.KEV_API_KEY || '';
    if (!key && env.KEV_ALLOW_NO_KEY !== '1') throw new ScoringConfigError('no_key', 'Kev is not configured on this deployment.');
    return { backend, url, key, model: env.KEV_MODEL || KEV_DEFAULT_MODEL, thresholds: SCORING_THRESHOLDS.kev,
      headers: { ...(key ? { Authorization: 'Bearer ' + key } : {}), 'Content-Type': 'application/json' } };
  }
  const key = env.TYPESAFE_API_KEY;
  if (!key) throw new ScoringConfigError('no_key', 'JEV is not configured on this deployment.');
  const url = env.JEV_BASE_URL ? checkedUrl(env.JEV_BASE_URL, 'JEV_BASE_URL') : DEFAULT_SCORING_URL;
  return { backend, url, key, model: pinned ? model : env.JEV_MODEL || model, thresholds: SCORING_THRESHOLDS.typesafe,
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' } };
}

export function scoringConfigured(env) {
  try { scoringTarget(env || {}, { model: '' }); return true; } catch { return false; }
}
// The selected backend's key by name ('' when none): for the circuit breaker's "same key" check only.
export function scoringKey(env) {
  try { return scoringBackend(env) === 'kev' ? env.KEV_API_KEY || '' : env.TYPESAFE_API_KEY || ''; } catch { return ''; }
}
