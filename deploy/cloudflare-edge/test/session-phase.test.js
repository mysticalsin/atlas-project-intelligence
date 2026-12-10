// ATL-76: the interview session lifecycle as one phase enum. Pure transitions and the full cross product.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PHASES, PHASE_EVENTS, PHASE_ID, phaseTransition, acceptsAudio, isLive } from '../src/session-phase.js';

const LEGAL = { 'new:begin': 'resolving', 'new:end': 'closing', 'resolving:open': 'open', 'resolving:end': 'closing', 'open:end': 'closing', 'closing:finish': 'closed' };

test('phases and events are frozen', () => {
  assert.deepEqual([...PHASES], ['new', 'resolving', 'open', 'closing', 'closed']);
  assert.deepEqual([...PHASE_EVENTS], ['begin', 'open', 'end', 'finish']);
  assert.ok(Object.isFrozen(PHASES) && Object.isFrozen(PHASE_EVENTS));
});

test('cross product: legal pairs move to their target, every other pair is rejected and changes nothing', () => {
  let legal = 0;
  for (const phase of PHASES) for (const type of PHASE_EVENTS) {
    const r = phaseTransition(phase, { type, text: 'ignored' }), key = phase + ':' + type;
    if (key in LEGAL) { legal++; assert.deepEqual([r.ok, r.illegal, r.phase], [true, false, LEGAL[key]], key); }
    else { assert.deepEqual([r.ok, r.illegal, r.phase], [false, true, phase], key); assert.deepEqual(r.rejection, { id: PHASE_ID, phase, event: type }); }
  }
  assert.equal(legal, Object.keys(LEGAL).length);
  assert.equal(phaseTransition('odd', { type: 'end' }).rejection.phase, 'unknown');
  assert.equal(phaseTransition('new', { type: 'x' }).rejection.event, 'unknown');
});

test('closing is idempotent (a second end is rejected, not repeated), and nothing leaves closed', () => {
  assert.equal(phaseTransition('closing', { type: 'end' }).illegal, true);
  for (const type of PHASE_EVENTS) assert.equal(phaseTransition('closed', { type }).illegal, true);
});

test('audio is accepted only in open; a session is live until it closes', () => {
  assert.deepEqual(PHASES.map(acceptsAudio), [false, false, true, false, false]);
  assert.deepEqual(PHASES.map(isLive), [true, true, true, false, false]);
});
