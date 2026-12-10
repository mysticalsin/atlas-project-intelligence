// ATL-76: the echo gate as an explicit machine. Pure transitions, the full state x event cross product, and echoable().
import test from 'node:test';
import assert from 'node:assert/strict';
import { PLAYBACK_STATES, PLAYBACK_EVENTS, PLAYBACK_ID, ECHO_TAIL, ECHO_WINDOW, initialPlayback, playbackTransition, echoable } from '../src/playback-machine.js';

const LEGAL = new Set([
  'idle:send_audio', 'tail:send_audio', 'playing_acked:send_audio', 'playing_unacked:send_audio',
  'idle:ack', 'tail:ack', 'playing_acked:ack', 'playing_unacked:ack',
  'playing_acked:ack_all_played', 'playing_unacked:ack_all_played',
  'playing_acked:ack_stalled', 'playing_unacked:ack_stalled',
  'playing_unacked:wallclock_done',
  'idle:cut', 'tail:cut', 'playing_acked:cut', 'playing_unacked:cut',
  'tail:tail_elapsed',
]);
const at = (phase, extra = {}) => ({ ...initialPlayback(), phase, ...extra });

test('the states and events are frozen and named as the standard asks', () => {
  assert.deepEqual([...PLAYBACK_STATES], ['idle', 'playing_acked', 'playing_unacked', 'tail']);
  assert.deepEqual([...PLAYBACK_EVENTS], ['send_audio', 'ack', 'ack_all_played', 'ack_stalled', 'wallclock_done', 'cut', 'tail_elapsed']);
  assert.ok(Object.isFrozen(PLAYBACK_STATES) && Object.isFrozen(PLAYBACK_EVENTS));
  assert.equal(initialPlayback().phase, 'idle');
});

test('cross product: every legal pair moves, every other pair is rejected with id, phase and event only and changes nothing', () => {
  let legal = 0, illegal = 0;
  for (const phase of PLAYBACK_STATES) for (const type of PLAYBACK_EVENTS) {
    const before = at(phase), r = playbackTransition(before, { type, at: 100, stalled: false });
    if (LEGAL.has(phase + ':' + type)) { legal++; assert.equal(r.ok, true, phase + ' ' + type); assert.equal(r.illegal, false); assert.ok(PLAYBACK_STATES.includes(r.state.phase)); }
    else {
      illegal++; assert.equal(r.ok, false, phase + ' ' + type); assert.equal(r.illegal, true); assert.equal(r.state, before);
      assert.deepEqual(r.rejection, { id: PLAYBACK_ID, phase, event: type });
    }
  }
  assert.equal(legal, LEGAL.size); assert.equal(legal + illegal, PLAYBACK_STATES.length * PLAYBACK_EVENTS.length); assert.ok(illegal > 0);
  assert.equal(playbackTransition({ phase: 'gone' }, { type: 'cut' }).rejection.phase, 'unknown');
  assert.equal(playbackTransition(at('idle'), { type: 'other' }).rejection.event, 'unknown');
});

test('transition targets', () => {
  const to = (state, type, extra) => playbackTransition(state, { type, ...extra }).state;
  assert.equal(to(at('idle'), 'send_audio', { at: 500, stalled: false }).phase, 'playing_unacked', 'a browser that never reported is paced by the wall clock');
  assert.equal(to(at('idle', { everAcked: true }), 'send_audio', { at: 500, stalled: false }).phase, 'playing_acked');
  assert.equal(to(at('idle', { everAcked: true }), 'send_audio', { at: 500, stalled: true }).phase, 'playing_unacked', 'acks stalled: wall clock until one is level again');
  assert.equal(to(at('idle'), 'send_audio', { at: 500, stalled: false }).resumedAt, 500);
  assert.equal(to(at('playing_acked', { resumedAt: 7 }), 'send_audio', { at: 900 }).resumedAt, 7, 'more audio of the same playback does not move where it began');
  assert.deepEqual([to(at('playing_unacked'), 'ack', { stalled: false }).phase, to(at('playing_unacked'), 'ack', { stalled: true }).phase], ['playing_acked', 'playing_unacked']);
  assert.equal(to(at('playing_unacked'), 'ack', { stalled: true }).everAcked, true);
  assert.equal(to(at('playing_acked'), 'ack_stalled').phase, 'playing_unacked');
  const done = to(at('playing_acked', { resumedAt: 5 }), 'ack_all_played', { at: 1000 });
  assert.deepEqual([done.phase, done.doneAt, done.tailS, done.everAcked], ['tail', 1000, ECHO_TAIL, true]);
  const wall = to(at('playing_unacked'), 'wallclock_done', { at: 2000 });
  assert.deepEqual([wall.phase, wall.doneAt, wall.tailS], ['tail', 2000, ECHO_WINDOW]);
  const cut = to(at('playing_acked'), 'cut', { at: 3000 });
  assert.deepEqual([cut.phase, cut.doneAt], ['tail', 3000]);
  assert.equal(to(at('idle'), 'cut', { at: 3000 }).phase, 'idle'); assert.equal(to(at('tail', { doneAt: 5 }), 'cut', { at: 3000 }).doneAt, 5);
  assert.equal(to(at('tail'), 'tail_elapsed').phase, 'idle');
});

test('echoable: pure, by state and onset', () => {
  const o = (onsetBytes, audible = false, sinceAudioS = 99) => ({ onsetBytes, audible, sinceAudioS });
  assert.equal(echoable(at('idle'), o(10000, false, 99)), false);
  assert.equal(echoable(at('playing_acked', { resumedAt: 1000 }), o(2000)), true, 'while her audio is in the microphone stream');
  assert.equal(echoable(at('playing_acked', { resumedAt: 30000, doneAt: 0 }), o(20000)), false, 'before her audio began, and past the earlier tail');
  assert.equal(echoable(at('playing_unacked'), o(10, true)), true);
  assert.equal(echoable(at('playing_unacked'), o(10, false, 0.4)), true);
  assert.equal(echoable(at('playing_unacked'), o(10, false, ECHO_WINDOW)), false);
  const tail = at('tail', { doneAt: 48000, tailS: ECHO_TAIL });
  assert.equal(echoable(tail, o(48000 + ECHO_TAIL * 48000 - 1)), true);
  assert.equal(echoable(tail, o(48000 + ECHO_TAIL * 48000)), false, 'the tail has a limit');
  assert.equal(echoable(at('tail', { doneAt: 48000, tailS: ECHO_WINDOW }), o(48000 + 20000)), true);
});

test('regression: acks stop, her reply ends by wall clock, and a later onset is not echoable (it was, with no tail limit)', () => {
  let s = initialPlayback(), step = (type, extra) => { const r = playbackTransition(s, { type, ...extra }); assert.equal(r.ok, true, type + ' from ' + s.phase); s = r.state; };
  step('send_audio', { at: 0, stalled: false }); step('ack', { stalled: false });
  assert.equal(s.phase, 'playing_acked');
  step('ack_stalled'); step('wallclock_done', { at: 96000 });
  assert.equal(s.phase, 'tail');
  assert.equal(echoable(s, { onsetBytes: 96000 + 480000, audible: false, sinceAudioS: 10 }), false);
});
