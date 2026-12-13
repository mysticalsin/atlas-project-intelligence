// Swarm session: barge-in around the protected greeting, on the virtual clock of swarm-session-sim.js (the real Session, a modelled
// browser). The greeting itself is never cut; what was queued behind it is, once the consultant keeps speaking over it; a hello that
// stops with the greeting changes nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runCase } from './swarm-session-sim.js';
import { GREETINGS } from '../src/languages.js';

const MS_PER_CHAR = 16, GREETING_MS = GREETINGS.en.length * MS_PER_CHAR; // 912 ms of greeting audio
const base = script => ({ maxSeconds: 60, speakingLimit: 600, capture: true, memory: 'none', turnModel: 'none', acks: { mode: 'acks' }, echo: 0,
  msPerChar: MS_PER_CHAR, frameBytes: 960, healAt: 20, tailS: 20, script, stt: { list: [] }, talker: { list: [] }, tts: { list: [] }, analyst: { list: [] }, report: { list: [] } });
const OPENING = ['Thanks for that, reply 1 picks up the thread you started there.', 'Reply 1 wants to know which baseline you measured, and who signed it off?'];
const openingMs = GREETING_MS + OPENING.reduce((n, t) => n + t.length * MS_PER_CHAR, 0); // greeting plus both sentences

test('a hello over the greeting that stops with it is no barge-in: the opening keeps playing until their turn is transcribed', async () => {
  const { findings, stats } = await runCase(base([{ kind: 'speak', at: 0.2, dur: 0.6, amp: 0.4 }]));
  assert.deepEqual(findings, []);
  assert.equal(stats.bargeIns, 0, 'the held onset did not fire: they were quiet once the greeting had played');
  assert.ok(stats.sentMs['agent-1'] >= GREETING_MS + OPENING[0].length * MS_PER_CHAR, 'the opening went on past the greeting');
  // Their hello is still a turn: once it is transcribed (0.8 s + END_SILENCE), a reply still under way is stopped for it (finishTurn).
  assert.ok(stats.clears[0] >= 0.8 + 1.2, 'nothing was cleared before their turn ended: ' + stats.clears);
});

test('speaking on past the greeting: the greeting plays, the rest of the opening is cut within the barge-in time, and it is a barge-in', async () => {
  const { findings, stats } = await runCase(base([{ kind: 'speak', at: 0.2, dur: 3.0, amp: 0.4 }]));
  assert.deepEqual(findings, []);
  assert.ok(stats.sentMs['agent-1'] >= GREETING_MS, 'the greeting was never cut');
  assert.ok(stats.sentMs['agent-1'] < openingMs, 'the rest of the opening stopped');
  assert.ok(stats.clears.length >= 1 && stats.clears[0] < 0.2 + 3.0, 'her audio was cleared while they were still speaking: ' + stats.clears);
  assert.ok(stats.bargeIns >= 1);
  assert.match(stats.history[0], /\[interrupted by the consultant\]$/, 'what they heard of the opening is recorded as interrupted');
});

// Independent verifier, item 2: a held onset takes the floor only on the sound a barge-in needs while she is audible (every frame over the
// onset bar, 4x the room threshold), not on any frame above the end-of-speech level (0.7 of that bar). Her echo in the room can sit
// between the two: a hello that starts with the greeting (the room level not yet raised by her echo, bar 0.051) and stops before it ends,
// then her echo at 0.06 (a 0.042 RMS tone, within the modelled echo range) must not cut her own opening. A louder echo, over the bar
// itself (0.07 and up), already starts an onset of its own on every reply: no held-onset rule can tell that from speech.
test('a hello with the greeting, then her own echo between the two levels: the held onset does not take the floor', async () => {
  const c = base([{ kind: 'speak', at: 0.1, dur: 0.7, amp: 0.4 }]); c.echo = 0.06;
  const { findings, stats } = await runCase(c);
  assert.deepEqual(findings, []);
  assert.equal(stats.bargeIns, 0, 'her echo after the greeting took the floor from her own opening');
  assert.ok(stats.sentMs['agent-1'] >= GREETING_MS + OPENING[0].length * MS_PER_CHAR, 'the opening went on past the greeting');
});
