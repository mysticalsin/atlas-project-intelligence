// Swarm session: the echo gate's end of playback, pinned at the Session level. The three counterexamples are the seeds
// echo-gate-dropped-audio, echo-gate-stale-report and echo-gate-unacked-cut (swarm-session-seeds.test.js replays them whole).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Session, clearPcmCache, LEAD_MS } from '../src/session.js';
import { initialPlayback, ECHO_TAIL } from '../src/playback-machine.js';

const PROJECT = { title: 'Project Falcon (synthetic)', role: 'Designer', sector: 'Insurance', stage: 'Pilot', answers: [] };
const START = JSON.stringify({ type: 'start', consent: true, csrf: 'tok', project: PROJECT, voice: 'asteria', capture: false });
const open = new Set();
async function started() {
  let t = 1000;
  const ai = { async transcribe() { return ''; }, async synthesize() { return new Uint8Array(960).fill(1); }, async *chatStream() { yield 'Hello there.'; } };
  const s = new Session({ io: { send() {}, sendBytes() {}, close() {} }, ai, csrf: 'tok', voice: 'asteria', model: 't', now: () => t, sleep: () => new Promise(r => setImmediate(r)) });
  open.add(s); await s.onText(START);
  for (let i = 0; i < 500 && (s.busy() || !s.sentMs['agent-1']); i++) await new Promise(r => setImmediate(r));
  return { s, at: x => { t = x; } };
}
test.afterEach(async () => { for (const s of open) if (!s.finished) await s.end(false, 'test'); open.clear(); clearPcmCache(); });
const report = (s, item, ms) => s.onText(JSON.stringify({ type: 'playback', item_id: item, played_ms: ms }));
const playing = (s, phase, extra = {}) => { s.playback = { ...initialPlayback(), everAcked: true, phase, resumedAt: s.bytesIn, ...extra }; };

test('a report about an item she is not sending, or never sent, leaves the stall and the wall-clock phase alone', async () => {
  const { s } = await started();
  s.currentItem = 'agent-7'; s.sentMs['agent-7'] = 4000; s.playedMs['agent-7'] = 500; s.ackStalled = true; playing(s, 'playing_unacked');
  await report(s, 'agent-999', 1); // never sent
  assert.equal(s.ackStalled, true); assert.equal(s.playback.phase, 'playing_unacked');
  s.sentMs['agent-6'] = 900; await report(s, 'agent-6', 900); // an older item, fully played
  assert.equal(s.ackStalled, true); assert.equal(s.playback.phase, 'playing_unacked');
  await report(s, 'agent-7', 4000 - LEAD_MS); // the current item, back within the lead
  assert.equal(s.ackStalled, false); assert.equal(s.playback.phase, 'playing_acked');
});

test('dropped audio: a current-item report that has stopped moving ends her playback, but only after half a second of microphone audio', async () => {
  const { s } = await started();
  s.currentItem = 'agent-3'; s.sentMs['agent-3'] = 756; s.ackStalled = false; s.queue = []; playing(s, 'playing_acked');
  s.sentAtBytes = s.bytesIn; // her last chunk just left
  await report(s, 'agent-3', 710); await report(s, 'agent-3', 710); // 46 ms the browser dropped never play
  assert.equal(s.playback.phase, 'playing_acked', 'too soon: that last chunk may still be on its way to the browser');
  s.bytesIn += 0.5 * 48000; // half a second of microphone audio on the same socket
  await report(s, 'agent-3', 710);
  assert.equal(s.playback.phase, 'tail'); assert.equal(s.playback.doneAt, s.bytesIn); assert.equal(s.playback.tailS, ECHO_TAIL);
});

test('a report that still moves never ends her playback early', async () => {
  const { s } = await started();
  s.currentItem = 'agent-3'; s.sentMs['agent-3'] = 3000; s.queue = []; playing(s, 'playing_acked'); s.sentAtBytes = s.bytesIn - 48000;
  for (const ms of [1000, 1100, 1200]) { await report(s, 'agent-3', ms); assert.equal(s.playback.phase, 'playing_acked', 'played ' + ms); }
});

test('a cut on wall-clock pacing projects the rest of the schedule plus the lead, not everything she sent', async () => {
  const { s, at } = await started();
  s.currentItem = 'agent-2'; s.sentMs['agent-2'] = 1374; s.playedMs['agent-2'] = 0; playing(s, 'playing_unacked');
  at(2000); s.nextTime = 2000.25; // 250 ms of her schedule left
  const before = s.bytesIn; s.stopped();
  assert.equal(s.playback.phase, 'tail'); assert.equal(s.playback.doneAt, before + (250 + LEAD_MS) * 48);
  playing(s, 'playing_unacked'); at(2010); s.nextTime = 2001; // her schedule ended 9 s ago
  s.stopped(); assert.equal(s.playback.doneAt, s.bytesIn, 'nothing of hers can still play');
  s.sentMs['agent-2'] = 100; playing(s, 'playing_unacked'); at(2010); s.nextTime = 2012; // the sent lead is the smaller bound
  s.stopped(); assert.equal(s.playback.doneAt, s.bytesIn + 100 * 48);
  playing(s, 'playing_acked'); s.sentMs['agent-2'] = 5000; s.playedMs['agent-2'] = 4800; // acknowledged pacing keeps the reported lead
  s.stopped(); assert.equal(s.playback.doneAt, s.bytesIn + 200 * 48);
});

// Seeds echo-gate-unsent-report and echo-gate-unsent-report-early: the browser reports only audio it received, so an id she never sent is
// a client that lies or is broken. It must not tell the gate the browser acknowledges (everAcked), and it must not grow playedMs.
test('a report about an id she never sent is ignored: the gate does not start trusting reports and nothing is counted as played', async () => {
  const { s } = await started();
  s.playback = initialPlayback(); const before = Object.keys(s.playedMs).length;
  for (const id of ['agent-999', 'x-1', '__proto__', 'constructor']) await report(s, id, 1);
  assert.equal(s.playback.everAcked, false, 'an unsent id made the gate trust playback reports');
  assert.equal(Object.keys(s.playedMs).length, before, 'an unsent id was counted as played');
  assert.equal(Object.hasOwn(s.playedMs, '__proto__'), false);
});

// Seed echo-gate-trailing-text: on wall-clock pacing, a text-only entry queued after her last chunk must not keep her playback going.
test('wall-clock pacing: her playback ends after her last chunk even when a text-only entry follows it in the queue', async () => {
  const { s } = await started();
  s.playback = initialPlayback(); s.ackStalled = true; s.queue = [];
  s.push({ gen: s.gen, item: 'agent-9', bytes: new Uint8Array(960).fill(1), text: 'Right.', lead: false });
  s.push({ gen: s.gen, item: 'agent-9', bytes: new Uint8Array(0), text: ' And then?', lead: false });
  for (let i = 0; i < 200 && s.queue.length; i++) await new Promise(r => setImmediate(r));
  for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
  assert.equal(s.queue.length, 0);
  assert.equal(s.playback.phase, 'tail', 'nothing of hers is playing, but the gate still says playing (' + s.playback.phase + ')');
  assert.equal(s.playback.tailS, 0.5);
});
