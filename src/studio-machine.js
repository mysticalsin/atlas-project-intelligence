// Interaction Studio view machine (ATL-69). Pure transitions, like admin-metrics-machine.js: studio-ui.js is the only writer and the
// only thing that touches the DOM or the network. Nothing here is stored.
// loading -> idle -> dirty -> saving -> saved -> validating -> validated -> evaluating -> evaluated -> publishable -> publishing -> published,
// plus error. Editing any field returns the draft to dirty and clears the evaluation (it is tied to the draft hash). Publish only from publishable.
export const STUDIO_STATES = Object.freeze(['loading', 'idle', 'dirty', 'saving', 'saved', 'validating', 'validated', 'evaluating', 'evaluated', 'publishable', 'publishing', 'published', 'error']);
export const STUDIO_EVENTS = Object.freeze(['loaded', 'load_failed', 'edit', 'save', 'saved', 'save_failed', 'validate', 'validated', 'validate_failed', 'evaluate', 'evaluated', 'eval_failed', 'gate', 'publish', 'published', 'publish_failed', 'dismiss', 'reload']);

const DRAFT = ['idle', 'saved', 'validated', 'evaluated', 'publishable'];
const FROM = {
  loaded: ['loading'], load_failed: ['loading'],
  edit: [...DRAFT, 'dirty'],
  save: ['dirty'], saved: ['saving'], save_failed: ['saving'],
  validate: DRAFT, validated: ['validating'], validate_failed: ['validating'],
  evaluate: ['validated', 'evaluated', 'publishable'], evaluated: ['evaluating'], eval_failed: ['evaluating'],
  gate: ['evaluated', 'publishable'],
  publish: ['publishable'], published: ['publishing'], publish_failed: ['publishing'],
  dismiss: ['error'],
  reload: [...DRAFT, 'dirty', 'published', 'error'],
};
// Where a failed operation resumes. A failed save leaves unsaved edits; a failed evaluation leaves what was there before; a failed validation or publish clears the gate flags and resumes as saved.
const RESUME = { save_failed: 'dirty', validate_failed: 'saved', eval_failed: 'validated', publish_failed: 'saved', load_failed: 'loading' };
const OP = { save_failed: 'save', validate_failed: 'validate', eval_failed: 'evaluate', publish_failed: 'publish', load_failed: 'load' };

export function initialStudio() {
  return { status: 'loading', valid: false, evalPassed: false, sandboxOk: false, error: null, resume: null };
}
export function canPublish(state) {
  return state?.status === 'publishable';
}

// The same test the server applies (studio.js audioPathChanged): a voice, the turn engine or one of the five timing numbers.
const AUDIO_PACING = ['earlyPause', 'turnProbability', 'endSilence', 'thinkingPause', 'fillerWords'];
function stable(v) {
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
  return JSON.stringify(v);
}
export function audioPathChanged(from, to) {
  const pick = c => ({ voice: c?.voice, turnEngine: c?.turnEngine, pacing: Object.fromEntries(AUDIO_PACING.map(k => [k, c?.pacing?.[k]])) });
  return stable(pick(from)) !== stable(pick(to));
}

// The gate checklist shown as an aria-live region. info: {audioChanged, sandboxRuns, sandboxNeeded}.
export function gateChecklist(state, info = {}) {
  const valid = state?.valid === true, evalOk = state?.evalPassed === true;
  const items = [
    { id: 'valid', ok: valid, text: valid ? 'Valid' : 'Not validated yet' },
    { id: 'eval', ok: evalOk, text: evalOk ? 'Evaluation passed for this draft' : 'Evaluation not run for this draft (or it failed, or the draft changed since)' },
  ];
  if (info.audioChanged) {
    const need = Number(info.sandboxNeeded) || 3, runs = Number(info.sandboxRuns) || 0;
    items.push({ id: 'sandbox', ok: runs >= need, text: `${Math.min(runs, need)} of ${need} sandbox runs (this changes the voice, timings or turn engine)` });
  }
  return items;
}

function reject(state, type) {
  // Previous state, plus a marker. status and event only: no draft text, no address.
  return { ok: false, illegal: true, state, effects: [], rejection: { atlas_metric: 'studio', illegal: true, status: state?.status || 'unknown', event: type || 'unknown' } };
}
const done = (state, patch, effects = []) => ({ ok: true, illegal: false, state: { ...state, ...patch }, effects });

export function studioTransition(state, event) {
  const type = event?.type;
  if (!STUDIO_STATES.includes(state?.status) || typeof type !== 'string' || !Object.hasOwn(FROM, type) || !FROM[type].includes(state.status)) return reject(state, type);
  if (type === 'evaluate' && state.valid !== true) return reject(state, type);

  if (type === 'loaded') return done(state, { status: 'idle', valid: false, evalPassed: false, sandboxOk: false, error: null, resume: null }, ['show_draft']);
  if (type === 'edit') return done(state, { status: 'dirty', valid: false, evalPassed: false, sandboxOk: false }, ['mark_dirty']);
  if (type === 'save') return done(state, { status: 'saving' }, ['save_draft']);
  if (type === 'saved') return done(state, { status: 'saved' }, ['show_saved']);
  if (type === 'validate') return done(state, { status: 'validating' }, ['validate_draft']);
  if (type === 'validated') {
    if (event.ok !== true) return done(state, { status: 'saved', valid: false, evalPassed: false, sandboxOk: false }, ['show_errors']);
    // The server keeps an evaluation against the exact draft hash: a draft that already has a passing one skips ahead.
    if (event.evalCurrent === true) return done(state, { status: event.sandboxOk === true ? 'publishable' : 'evaluated', valid: true, evalPassed: true, sandboxOk: event.sandboxOk === true }, ['show_gate']);
    return done(state, { status: 'validated', valid: true, evalPassed: false, sandboxOk: false }, ['show_valid']);
  }
  if (type === 'evaluate') return done(state, { status: 'evaluating', evalPassed: false, sandboxOk: false }, ['run_eval']);
  if (type === 'evaluated') {
    const passed = event.passed === true, sandboxOk = event.sandboxOk === true;
    return done(state, { status: passed && sandboxOk ? 'publishable' : 'evaluated', evalPassed: passed, sandboxOk }, ['show_gate']);
  }
  if (type === 'gate') {
    const sandboxOk = event.sandboxOk === true;
    return done(state, { status: state.evalPassed && sandboxOk ? 'publishable' : 'evaluated', sandboxOk }, ['show_gate']);
  }
  if (type === 'publish') return done(state, { status: 'publishing' }, ['publish_draft']);
  if (type === 'published') return done(state, { status: 'published' }, ['show_published']);
  if (type === 'dismiss') {
    const status = state.resume || 'loading';
    return done(state, { status, error: null, resume: null }, status === 'loading' ? ['fetch_overview'] : ['show_draft']);
  }
  if (type === 'reload') return done(state, { status: 'loading', valid: false, evalPassed: false, sandboxOk: false, error: null, resume: null }, ['fetch_overview']);
  // load_failed, save_failed, validate_failed, eval_failed, publish_failed
  // A failed validation or publish says nothing reliable about the draft: clear the gate flags so it resumes as merely saved and must be validated again.
  const stale = type === 'validate_failed' || type === 'publish_failed' ? { valid: false, evalPassed: false, sandboxOk: false } : {};
  return done(state, { ...stale, status: 'error', resume: RESUME[type], error: { op: OP[type], message: typeof event.message === 'string' ? event.message : '' } }, ['show_error']);
}

// A plain summary of what a draft changes against the active version, for the publish confirmation. Lists are one leaf (a question's alternates).
export function diffPaths(from, to) {
  const out = [];
  const walk = (a, b, path) => {
    const obj = v => v && typeof v === 'object' && !Array.isArray(v);
    if (obj(a) && obj(b)) { for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) walk(a[k], b[k], path ? path + '.' + k : k); return; }
    if (stable(a) !== stable(b)) out.push(path);
  };
  walk(from, to, '');
  return out.sort();
}
export function diffSummary(from, to, show = 12) {
  const paths = diffPaths(from, to);
  if (!paths.length) return 'No changes from the active version.';
  const shown = paths.slice(0, show).join(', ');
  return `${paths.length} field${paths.length === 1 ? '' : 's'} changed: ${shown}${paths.length > show ? ` and ${paths.length - show} more` : ''}.`;
}
