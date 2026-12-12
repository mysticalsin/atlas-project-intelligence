// Swarm session properties: random griefing interviews (genCase in swarm-session-sim.js: speech, noise, barge-ins, halts and
// microphone stalls, bad and bursting frames, stale and bogus playback reports, second starts, End, Discard, socket closes, newer
// windows, SCIM lockouts, ATLAS's own echo, and providers that fail, hang, stall, drip or answer in another language) drive the real
// Session on one virtual clock. Every case must keep every invariant of INVARIANTS, at every step:
//   lifecycle: only legal phase edges, no machine rejection, audio only while open, nothing after audio_stopped or ended, one end;
//   accounting: played never negative or ahead of sent per item, per-item sent equals the bytes that left, spokenMs too;
//   barge-in: an utterance that begins over her audible reply (not the protected greeting) clears it at once, and her audio never
//     runs on over the consultant's continuous speech for longer than a barge-in takes;
//   echo gate: speech that began after 0.6 s with nothing of hers playing or leaving is never judged possible echo;
//   caps: closed by the interview limit (plus the clean-end waits), failed after 12 s without microphone frames;
//   no softlock: once the world heals and goes quiet, the session is back to listening within 75 s and answers a new turn audibly.
// A failure prints the seed, the case index and the whole case: replay it with forAll(..., { seed, only: i }) or save it under
// test/fixtures/swarm-seeds/session/ (swarm-session-seeds.test.js replays every seed there).
import test from 'node:test';
import assert from 'node:assert/strict';
import { forAll } from './prop.js';
import { runCase, genCase } from './swarm-session-sim.js';

const seen = { cases: 0, endReasons: {}, bargeIns: 0, withdrawals: 0, echo: 0, served: 0, gap: 0, metrics: new Set() };
async function check(c) {
  const { findings, stats } = await runCase(c);
  seen.cases++; seen.endReasons[stats.endReason] = (seen.endReasons[stats.endReason] || 0) + 1;
  seen.bargeIns += stats.bargeIns; seen.withdrawals += stats.withdrawals; seen.echo += stats.echo; seen.served += stats.served ? 1 : 0; seen.gap += c.gap ? 1 : 0;
  for (const m of stats.metricNames) seen.metrics.add(m);
  assert.deepEqual(findings, [], 'invariants broken: ' + JSON.stringify(findings));
}

test('property: random griefing interviews keep the lifecycle, accounting, barge-in, echo-gate, cap and liveness invariants (seed 7101)', async () => {
  await forAll('session swarm 7101', r => genCase(r), check, { seed: 7101, runs: 60 });
});

test('property: the same, a second seed with the full-mode limits stretched (seed 7102)', async () => {
  await forAll('session swarm 7102', r => genCase(r, { maxSeconds: r.pick([150, 240]) }), check, { seed: 7102, runs: 45 });
});

test('the swarm runs were not vacuous: caps, closes, barge-ins, withdrawals, echo, gap mode and post-heal service all happened', () => {
  const shown = JSON.stringify({ ...seen, metrics: [...seen.metrics].sort() });
  console.log('# session swarm coverage ' + shown);
  assert.ok(seen.cases >= 100);
  for (const reason of ['time_up', 'client_end', 'frame_budget', 'mic_silence']) assert.ok(seen.endReasons[reason] > 0, 'no case ended by ' + reason);
  assert.ok(seen.bargeIns > 0 && seen.withdrawals > 0 && seen.served > 20 && seen.gap > 0, shown);
  for (const m of ['turn_resumed', 'reply_withdrawn', 'barge_in', 'ack_timeout', 'stt_error', 'reply_timeout', 'blip', 'still_thinking', 'wrap_up', 'language_switch'])
    assert.ok(seen.metrics.has(m), 'the swarm never reached ' + m);
});
