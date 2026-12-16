// ATL-73 step 1: workersAI(env).openFlux. The Flux socket comes from env.AI.run(model, input, {websocket:true}). Fakes only: no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { workersAI } from '../src/app.js';

// A fake client-side WebSocket: listeners attach before accept(), like a Worker socket.
function fakeSocket() {
  const l = {}, ws = { sent: [], accepted: false, closed: false, closeArgs: null,
    addEventListener(t, f) { (l[t] ||= []).push(f); },
    accept() { ws.accepted = true; },
    send(x) { ws.sent.push(x); },
    close(...a) { ws.closed = true; ws.closeArgs = a; },
    emit(t, ev) { for (const f of l[t] || []) f(ev); } };
  return ws;
}
const ENV = (run, extra = {}) => ({ AI: { run }, ...extra });
const msg = o => ({ data: typeof o === 'string' ? o : JSON.stringify(o) });

test('opens @cf/deepgram/flux with linear16 at 16 kHz and websocket:true; thresholds only when given', async () => {
  const ws = fakeSocket(), calls = [];
  const flux = await workersAI(ENV(async (...a) => { calls.push(a); return { webSocket: ws }; })).openFlux({ eotThreshold: 0.8, eotTimeoutMs: 4000 });
  assert.equal(calls[0][0], '@cf/deepgram/flux');
  assert.deepEqual(calls[0][1], { encoding: 'linear16', sample_rate: '16000', eot_threshold: 0.8, eot_timeout_ms: 4000 });
  assert.deepEqual(calls[0][2], { websocket: true });
  assert.equal(ws.accepted, true);
  assert.equal(typeof flux.send, 'function');
  const bare = []; await workersAI(ENV(async (...a) => { bare.push(a); return { webSocket: fakeSocket() }; })).openFlux();
  assert.deepEqual(bare[0][1], { encoding: 'linear16', sample_rate: '16000' }, 'no threshold keys when not set');
});

test('JSON events reach onEvent; a malformed or non-object frame is dropped', async () => {
  const ws = fakeSocket(), got = [];
  const flux = await workersAI(ENV(async () => ({ webSocket: ws }))).openFlux();
  flux.onEvent(e => got.push(e));
  ws.emit('message', msg({ event: 'Update', transcript: 'hel' }));
  ws.emit('message', msg('{not json'));
  ws.emit('message', msg('42'));
  ws.emit('message', msg('null'));
  ws.emit('message', { data: new ArrayBuffer(4) });
  ws.emit('message', msg({ event: 'EndOfTurn', turn_index: 0, transcript: 'hello there', end_of_turn_confidence: 0.91 }));
  assert.deepEqual(got.map(e => e.event), ['Update', 'EndOfTurn']);
  assert.equal(got[1].transcript, 'hello there');
});

test('send passes the 16 kHz PCM bytes through; after close it is a no-op', async () => {
  const ws = fakeSocket();
  const flux = await workersAI(ENV(async () => ({ webSocket: ws }))).openFlux();
  const pcm = new Uint8Array([1, 2, 3, 4]);
  flux.send(pcm);
  assert.equal(ws.sent.length, 1); assert.deepEqual([...ws.sent[0]], [1, 2, 3, 4]);
  flux.close(); flux.close();
  assert.equal(ws.closed, true);
  flux.send(pcm); assert.equal(ws.sent.length, 1, 'nothing sent after close');
});

test('a close or an error from the socket calls onClose once with a reason; a throwing handler never breaks the adapter', async () => {
  const ws = fakeSocket(), closes = [];
  const flux = await workersAI(ENV(async () => ({ webSocket: ws }))).openFlux();
  flux.onEvent(() => { throw new Error('host bug'); });
  flux.onClose(r => closes.push(r));
  ws.emit('message', msg({ event: 'Update' })); // a throwing handler is swallowed
  ws.emit('error', {}); ws.emit('close', {});
  assert.deepEqual(closes, ['error'], 'once, with the first reason');
});

test('a local close() does not call onClose; a socket close does', async () => {
  const a = fakeSocket(), closesA = [];
  const fa = await workersAI(ENV(async () => ({ webSocket: a }))).openFlux(); fa.onClose(r => closesA.push(r));
  fa.close(); a.emit('close', {});
  assert.deepEqual(closesA, []);
  const b = fakeSocket(), closesB = [];
  const fb = await workersAI(ENV(async () => ({ webSocket: b }))).openFlux(); fb.onClose(r => closesB.push(r));
  b.emit('close', {});
  assert.deepEqual(closesB, ['closed']);
});

test('no webSocket on the response, or a failing run, rejects; with the AI kill switch on it never calls the binding', async () => {
  await assert.rejects(() => workersAI(ENV(async () => ({}))).openFlux(), /flux/i);
  await assert.rejects(() => workersAI(ENV(async () => { throw new Error('nope'); })).openFlux(), /nope/);
  let called = 0;
  await assert.rejects(() => workersAI(ENV(async () => { called++; return { webSocket: fakeSocket() }; }, { ATLAS_AI_OFF: '1' })).openFlux(), { code: 'AI_OFF' });
  assert.equal(called, 0);
});
