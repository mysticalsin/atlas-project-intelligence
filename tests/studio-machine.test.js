// Interaction Studio view machine (ATL-69): every legal transition, the full cross product of the rest, the guards, and the gate checklist.
// Pure. No DOM. Written before src/studio-machine.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { STUDIO_STATES, STUDIO_EVENTS, initialStudio, studioTransition, canPublish, gateChecklist, audioPathChanged, diffPaths, diffSummary } from '../src/studio-machine.js';

const EXPECTED_STATES = ['loading', 'idle', 'dirty', 'saving', 'saved', 'validating', 'validated', 'evaluating', 'evaluated', 'publishable', 'publishing', 'published', 'error'];
const at = (status, extra = {}) => ({ status, valid: false, evalPassed: false, sandboxOk: false, error: null, resume: null, ...extra });
const DRAFT = ['idle', 'saved', 'validated', 'evaluated', 'publishable'];
const LEGAL = {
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
const sample = type => ({ type, ...(type === 'validated' ? { ok: true } : {}), ...(type === 'evaluated' ? { passed: true } : {}), ...(type === 'gate' ? { sandboxOk: true } : {}), ...(type === 'edit' ? {} : {}) });
const stateFor = status => at(status, status === 'evaluated' || status === 'publishable' || status === 'evaluating' ? { valid: true, evalPassed: true } : status === 'validated' ? { valid: true } : status === 'error' ? { resume: 'dirty', error: { op: 'save', message: 'x' } } : {});

test('the state list is the design list', () => {
  assert.deepEqual([...STUDIO_STATES], EXPECTED_STATES);
  assert.equal(initialStudio().status, 'loading');
  assert.deepEqual(Object.keys(LEGAL).sort(), [...STUDIO_EVENTS].sort());
});

test('every legal transition is accepted and every other state/event pair is rejected with a rejection marker', () => {
  const warns = [], original = console.warn;
  console.warn = (...a) => warns.push(a);
  let legal = 0, illegal = 0;
  try {
    for (const status of STUDIO_STATES) for (const type of STUDIO_EVENTS) {
      const before = stateFor(status);
      const r = studioTransition(before, sample(type));
      if (LEGAL[type].includes(status)) {
        legal++;
        assert.equal(r.ok, true, status + ' ' + type);
        assert.equal(r.illegal, false);
        assert.ok(STUDIO_STATES.includes(r.state.status), status + ' ' + type + ' -> ' + r.state.status);
      } else {
        illegal++;
        assert.equal(r.ok, false, status + ' ' + type);
        assert.equal(r.illegal, true);
        assert.deepEqual(r.state, before);
        assert.deepEqual(r.effects, []);
        assert.deepEqual(Object.keys(r.rejection).sort(), ['atlas_metric', 'event', 'illegal', 'status']);
        assert.equal(r.rejection.atlas_metric, 'studio');
      }
    }
  } finally { console.warn = original; }
  assert.equal(warns.length, 0, 'the machine does not log');
  assert.equal(legal + illegal, STUDIO_STATES.length * STUDIO_EVENTS.length);
  assert.ok(legal > 20 && illegal > 100);
});

test('the happy path: load, edit, save, validate, evaluate, gate, publish', () => {
  let s = initialStudio();
  const go = (event, want) => { const r = studioTransition(s, event); assert.equal(r.ok, true, event.type); assert.equal(r.state.status, want, event.type); s = r.state; return r; };
  go({ type: 'loaded' }, 'idle');
  go({ type: 'edit' }, 'dirty');
  assert.deepEqual(go({ type: 'save' }, 'saving').effects, ['save_draft']);
  go({ type: 'saved' }, 'saved');
  assert.deepEqual(go({ type: 'validate' }, 'validating').effects, ['validate_draft']);
  go({ type: 'validated', ok: true }, 'validated');
  assert.deepEqual(go({ type: 'evaluate' }, 'evaluating').effects, ['run_eval']);
  go({ type: 'evaluated', passed: true, sandboxOk: true }, 'publishable');
  assert.equal(canPublish(s), true);
  assert.deepEqual(go({ type: 'publish' }, 'publishing').effects, ['publish_draft']);
  go({ type: 'published' }, 'published');
  assert.equal(canPublish(s), false);
});

test('publish only from publishable: a green evaluation without the sandbox runs stays evaluated, and a gate event completes it', () => {
  let s = stateFor('evaluating');
  s = studioTransition(s, { type: 'evaluated', passed: true, sandboxOk: false }).state;
  assert.equal(s.status, 'evaluated');
  assert.equal(s.evalPassed, true);
  assert.equal(canPublish(s), false);
  const refused = studioTransition(s, { type: 'publish' });
  assert.equal(refused.illegal, true);
  s = studioTransition(s, { type: 'gate', sandboxOk: true }).state;
  assert.equal(s.status, 'publishable');
  assert.equal(canPublish(s), true);
  s = studioTransition(s, { type: 'gate', sandboxOk: false }).state;
  assert.equal(s.status, 'evaluated', 'sandbox runs can only count, but a refreshed answer is believed');
  const failed = studioTransition(stateFor('evaluating'), { type: 'evaluated', passed: false, sandboxOk: true });
  assert.equal(failed.state.status, 'evaluated');
  assert.equal(failed.state.evalPassed, false);
  assert.equal(canPublish(failed.state), false);
});

test('validation: errors leave the draft saved and not valid; a stored passing evaluation for this draft reaches publishable', () => {
  const bad = studioTransition(at('validating'), { type: 'validated', ok: false });
  assert.equal(bad.state.status, 'saved');
  assert.equal(bad.state.valid, false);
  assert.deepEqual(bad.effects, ['show_errors']);
  const plain = studioTransition(at('validating'), { type: 'validated', ok: true });
  assert.equal(plain.state.status, 'validated');
  assert.equal(plain.state.valid, true);
  const known = studioTransition(at('validating'), { type: 'validated', ok: true, evalCurrent: true, sandboxOk: true });
  assert.equal(known.state.status, 'publishable', 'the evaluation was stored against this exact hash');
  const needSandbox = studioTransition(at('validating'), { type: 'validated', ok: true, evalCurrent: true, sandboxOk: false });
  assert.equal(needSandbox.state.status, 'evaluated');
});

test('editing returns to dirty from any draft state and clears the evaluation, the validation and the sandbox result', () => {
  for (const status of [...DRAFT, 'dirty']) {
    const r = studioTransition(at(status, { valid: true, evalPassed: true, sandboxOk: true }), { type: 'edit' });
    assert.equal(r.state.status, 'dirty', status);
    assert.equal(r.state.valid, false);
    assert.equal(r.state.evalPassed, false);
    assert.equal(r.state.sandboxOk, false);
    assert.equal(canPublish(r.state), false);
  }
  for (const status of ['loading', 'saving', 'validating', 'evaluating', 'publishing', 'published']) assert.equal(studioTransition(stateFor(status), { type: 'edit' }).illegal, true, status);
});

test('evaluate needs a valid draft', () => {
  assert.equal(studioTransition(at('evaluated', { valid: false }), { type: 'evaluate' }).illegal, true);
  assert.equal(studioTransition(at('publishable', { valid: true, evalPassed: true }), { type: 'evaluate' }).state.status, 'evaluating');
  const rerun = studioTransition(at('publishable', { valid: true, evalPassed: true, sandboxOk: true }), { type: 'evaluate' });
  assert.equal(rerun.state.evalPassed, false, 'a run in progress is not a pass');
});

test('failures go to error, remember where to resume, and dismiss returns there', () => {
  const cases = [['saving', 'save_failed', 'dirty'], ['validating', 'validate_failed', 'saved'], ['evaluating', 'eval_failed', 'validated'], ['publishing', 'publish_failed', 'saved'], ['loading', 'load_failed', 'loading']];
  for (const [status, type, resume] of cases) {
    const r = studioTransition(stateFor(status), { type, message: 'The server said no.' });
    assert.equal(r.state.status, 'error', type);
    assert.equal(r.state.resume, resume, type);
    assert.equal(r.state.error.message, 'The server said no.');
    assert.deepEqual(r.effects, ['show_error']);
  }
  // A failed publish or validation must not leave stale gate flags behind: the draft resumes as merely saved.
  for (const [status, type] of [['publishing', 'publish_failed'], ['validating', 'validate_failed']]) {
    const r = studioTransition(at(status, { valid: true, evalPassed: true, sandboxOk: true }), { type, message: 'x' });
    assert.equal(r.state.valid, false, type + ' valid');
    assert.equal(r.state.evalPassed, false, type + ' evalPassed');
    assert.equal(r.state.sandboxOk, false, type + ' sandboxOk');
    assert.equal(r.state.resume, 'saved', type);
    const back = studioTransition(r.state, { type: 'dismiss' });
    assert.equal(back.state.status, 'saved');
    assert.equal(canPublish(back.state), false);
    assert.equal(studioTransition(back.state, { type: 'publish' }).ok, false, 'cannot publish after ' + type);
  }
  const back = studioTransition(at('error', { resume: 'dirty', error: { op: 'save', message: 'x' } }), { type: 'dismiss' });
  assert.equal(back.state.status, 'dirty');
  assert.equal(back.state.error, null);
  const stuck = studioTransition(at('error', { resume: 'loading', error: { op: 'load', message: 'x' } }), { type: 'dismiss' });
  assert.equal(stuck.state.status, 'loading');
  assert.deepEqual(stuck.effects, ['fetch_overview']);
  assert.equal(studioTransition(at('error', { resume: 'loading' }), { type: 'edit' }).illegal, true, 'nothing to edit when the load failed');
});

test('reload goes back to loading and drops everything about the old draft', () => {
  const r = studioTransition(at('publishable', { valid: true, evalPassed: true, sandboxOk: true }), { type: 'reload' });
  assert.equal(r.state.status, 'loading');
  assert.equal(r.state.valid, false);
  assert.equal(r.state.evalPassed, false);
  assert.deepEqual(r.effects, ['fetch_overview']);
});

test('gateChecklist: valid, evaluation for this draft, sandbox runs only when the audio path changed', () => {
  const ids = items => items.map(i => i.id);
  const base = gateChecklist(at('evaluated', { valid: true, evalPassed: true }), { audioChanged: false, sandboxRuns: 0, sandboxNeeded: 3 });
  assert.deepEqual(ids(base), ['valid', 'eval']);
  assert.ok(base.every(i => i.ok));
  const audio = gateChecklist(at('evaluated', { valid: true, evalPassed: true }), { audioChanged: true, sandboxRuns: 1, sandboxNeeded: 3 });
  assert.deepEqual(ids(audio), ['valid', 'eval', 'sandbox']);
  assert.equal(audio[2].ok, false);
  assert.match(audio[2].text, /1 of 3 sandbox runs/);
  const dirty = gateChecklist(at('dirty'), { audioChanged: false, sandboxRuns: 0, sandboxNeeded: 3 });
  assert.ok(dirty.every(i => !i.ok));
  assert.match(dirty[1].text, /not run for this draft/i);
  const done = gateChecklist(at('publishable', { valid: true, evalPassed: true, sandboxOk: true }), { audioChanged: true, sandboxRuns: 3, sandboxNeeded: 3 });
  assert.ok(done.every(i => i.ok));
});

test('audioPathChanged mirrors the server: voice, turn engine and the five timing numbers, not wording', () => {
  const a = { voice: { en: 'harmonia', es: 'celeste' }, turnEngine: 'classic', pacing: { interviewMinutes: 10, speakingMinutes: 8, earlyPause: 0.7, turnProbability: 0.85, endSilence: 1.2, thinkingPause: 2.5, fillerWords: 12 }, persona: { style: 'a' } };
  const clone = () => JSON.parse(JSON.stringify(a));
  assert.equal(audioPathChanged(a, clone()), false);
  const w = clone(); w.persona.style = 'b'; w.pacing.interviewMinutes = 12; assert.equal(audioPathChanged(a, w), false, 'wording and the time plan are not the audio path');
  for (const edit of [c => { c.voice.en = 'thalia'; }, c => { c.turnEngine = 'flux-en'; }, c => { c.pacing.endSilence = 1.5; }, c => { c.pacing.fillerWords = 10; }]) { const c = clone(); edit(c); assert.equal(audioPathChanged(a, c), true); }
});

test('diffPaths lists the changed leaves, treats a list as one leaf, and diffSummary caps the text', () => {
  const a = { persona: { style: 'a', situations: '' }, pacing: { endSilence: 1.2 }, questions: { x: { primary: 'p?', alternates: [] } } };
  const b = JSON.parse(JSON.stringify(a));
  assert.deepEqual(diffPaths(a, b), []);
  b.persona.style = 'b'; b.pacing.endSilence = 1.5; b.questions.x.alternates = ['q?'];
  assert.deepEqual(diffPaths(a, b), ['pacing.endSilence', 'persona.style', 'questions.x.alternates']);
  assert.equal(diffSummary(a, a), 'No changes from the active version.');
  assert.equal(diffSummary(a, b), '3 fields changed: pacing.endSilence, persona.style, questions.x.alternates.');
  const big = {}, big2 = {};
  for (let i = 0; i < 20; i++) { big['k' + String(i).padStart(2, '0')] = 0; big2['k' + String(i).padStart(2, '0')] = 1; }
  assert.match(diffSummary(big, big2), /^20 fields changed: k00, .*, k11 and 8 more\.$/);
});
