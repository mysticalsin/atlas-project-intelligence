// Property tests (seeded, no dependency) for the Interaction Studio view machine (17f680d, ATL-69): a model-based walk against a reference
// table. Random event sequences never reach `published` without passing through `publishable` (and `publishing`), an edit always clears
// the evaluation, a state/event pair outside the table is always rejected and leaves the state untouched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { STUDIO_STATES, STUDIO_EVENTS, initialStudio, studioTransition, canPublish } from '../src/studio-machine.js';
import { forAll } from './prop.js';

// The reference: the legal source states of each event (from the design comment at the top of studio-machine.js), written out
// independently of the module's own table.
const DRAFT = ['idle', 'saved', 'validated', 'evaluated', 'publishable'];
const REF = {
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
const legalNow = status => STUDIO_EVENTS.filter(t => REF[t].includes(status));

function event(r, type) {
  const e = { type };
  if (type === 'validated') { e.ok = r.pick([true, true, false, undefined, 'yes']); if (r.bool(0.5)) e.evalCurrent = r.pick([true, false, undefined]); if (r.bool(0.5)) e.sandboxOk = r.pick([true, false, undefined]); }
  if (type === 'evaluated') { e.passed = r.pick([true, true, false, undefined]); e.sandboxOk = r.pick([true, false, undefined]); }
  if (type === 'gate') e.sandboxOk = r.pick([true, false, undefined, 1]);
  if (/_failed$/.test(type) && r.bool(0.5)) e.message = r.pick(['boom', '', 42, null]);
  return e;
}
// Biased toward the happy path so a walk reaches publishable and published often.
const NEXT = { loading: ['loaded'], idle: ['edit', 'validate'], dirty: ['save', 'edit'], saving: ['saved'], saved: ['validate', 'edit'], validating: ['validated'], validated: ['evaluate', 'validate'], evaluating: ['evaluated'], evaluated: ['gate', 'publish'], publishable: ['publish', 'edit', 'gate'], publishing: ['published'], published: ['reload'], error: ['dismiss', 'reload'] };
const walk = r => {
  const steps = [];
  for (let i = r.int(1, 70); i > 0; i--) steps.push(r.weighted([[5, () => 'follow'], [2, () => 'legal'], [3, () => 'any']])());
  return { steps, seedr: r.int(0, 2 ** 31) };
};

test('property: model-based walk: legal pairs are accepted, illegal pairs rejected untouched, and the invariants hold after every step', async () => {
  const { rng } = await import('./prop.js');
  await forAll('studio walk', walk, ({ steps, seedr }) => {
    const r = rng(seedr), trail = ['loading'], warn = console.warn; let s = initialStudio(), evalWasPassed = false, sawPublishableSinceSave = false;
    const warns = []; console.warn = (...a) => warns.push(a);
    try {
      for (const mode of steps) {
        const status = s.status;
        const type = mode === 'follow' ? r.pick(NEXT[status]) : mode === 'legal' ? r.pick(legalNow(status)) : r.pick(STUDIO_EVENTS);
        const ev = event(r, type), before = structuredClone(s), res = studioTransition(s, ev), legal = REF[type].includes(status) && !(type === 'evaluate' && s.valid !== true);
        assert.equal(res.ok, legal, `${status} + ${type}`);
        assert.equal(res.illegal, !legal);
        if (!legal) { assert.deepEqual(res.state, before, 'a rejected event changed the state'); assert.deepEqual(res.effects, []); assert.equal(res.rejection.status, status); continue; }
        s = res.state;
        assert.ok(STUDIO_STATES.includes(s.status), 'unknown state ' + s.status);
        trail.push(s.status);
        // invariants
        if (type === 'edit') { assert.equal(s.status, 'dirty'); assert.deepEqual([s.valid, s.evalPassed, s.sandboxOk], [false, false, false], 'an edit must clear validation, evaluation and sandbox result'); }
        if (s.status === 'publishable') { assert.deepEqual([s.valid, s.evalPassed, s.sandboxOk], [true, true, true], 'publishable without the full gate'); sawPublishableSinceSave = true; }
        if (s.status === 'published') {
          const k = trail.length - 1;
          assert.equal(trail[k - 1], 'publishing', 'published not reached through publishing');
          assert.equal(trail[k - 2], 'publishable', 'published without passing through publishable');
        }
        if (s.status === 'publishing') assert.equal(trail.at(-2), 'publishable');
        if (['dirty', 'saving', 'saved', 'loading', 'idle'].includes(s.status)) assert.equal(s.evalPassed, false, s.status + ' with an evaluation still standing');
        if (['evaluated', 'publishable', 'evaluating'].includes(s.status) && s.status !== 'evaluating') assert.equal(s.valid, true, s.status + ' on a draft not validated');
        assert.equal(canPublish(s), s.status === 'publishable');
        if (type === 'dismiss') assert.equal(s.error, null);
        if (/_failed$/.test(type)) { assert.equal(s.status, 'error'); assert.ok(s.error && typeof s.error.message === 'string'); }
        evalWasPassed ||= s.evalPassed;
      }
    } finally { console.warn = warn; }
    assert.equal(warns.length, 0, 'the machine does not log');
    assert.ok(typeof sawPublishableSinceSave === 'boolean' && typeof evalWasPassed === 'boolean');
  }, { seed: 9901, runs: 400 });
});

test('property: from every state and every event, the verdict equals the reference table (exhaustive, random payloads)', async () => {
  await forAll('studio table', r => ({ status: r.pick(STUDIO_STATES), type: r.pick(STUDIO_EVENTS), flags: [r.bool(), r.bool(), r.bool()], seedr: r.int(0, 2 ** 31) }), async ({ status, type, flags, seedr }) => {
    const { rng } = await import('./prop.js'), r = rng(seedr);
    const state = { status, valid: flags[0], evalPassed: flags[1], sandboxOk: flags[2], error: null, resume: status === 'error' ? 'dirty' : null };
    const res = studioTransition(state, event(r, type));
    const legal = REF[type].includes(status) && !(type === 'evaluate' && state.valid !== true);
    assert.equal(res.ok, legal);
    if (!legal) assert.deepEqual(res.state, state);
    if (type === 'edit' && legal) assert.deepEqual([res.state.valid, res.state.evalPassed, res.state.sandboxOk], [false, false, false]);
    if (type === 'publish' && legal) assert.equal(status, 'publishable');
  }, { seed: 9902, runs: 600 });
});

test('property: a state or event outside the lists is always rejected, never thrown', async () => {
  await forAll('studio junk', r => ({ state: r.pick([null, undefined, {}, { status: 'nope' }, { status: r.pick(STUDIO_STATES), valid: true }, 5, 'idle']), ev: r.pick([null, undefined, {}, { type: 'nope' }, { type: r.pick(STUDIO_EVENTS) }, 'edit', { type: r.string('abcdefghij_', 1, 12) }]) }), ({ state, ev }) => {
    let res;
    assert.doesNotThrow(() => { res = studioTransition(state, ev); });
    if (!STUDIO_STATES.includes(state?.status) || !STUDIO_EVENTS.includes(ev?.type)) assert.equal(res.ok, false);
  }, { seed: 9903, runs: 300 });
});

// FROM[type] is a plain object lookup, so an event named after an Object.prototype member finds a function or the prototype and
// `.includes` is not a function: the machine throws a TypeError instead of rejecting the event.
test('property: an event type named like an Object.prototype member is rejected, not thrown', {
  todo: 'BUG: studioTransition({status:"saved",valid:true,evalPassed:false,sandboxOk:false,error:null,resume:null}, {type:"constructor"}) throws TypeError (FROM[type].includes is not a function); same for "__proto__", "toString", "hasOwnProperty", "valueOf" (also minor: {type:["edit"]} is coerced to the key "edit" and accepted)',
}, async () => {
  await forAll('studio proto names', r => ({ state: { status: r.pick(STUDIO_STATES), valid: r.bool(), evalPassed: r.bool(), sandboxOk: r.bool(), error: null, resume: null }, type: r.pick(['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf', 'isPrototypeOf']) }), ({ state, type }) => {
    let res;
    assert.doesNotThrow(() => { res = studioTransition(state, { type }); });
    assert.equal(res.ok, false);
    assert.deepEqual(res.state, state);
  }, { seed: 9904, runs: 100 });
});
