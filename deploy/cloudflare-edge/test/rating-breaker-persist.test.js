// ATL-15: the story-rating breaker keeps its state in a store. Over a Durable Object's sync KV it survives eviction: a new rater over the
// same storage still sees the open circuit, and a trial that never settled does not block for ever.
import test from 'node:test';
import assert from 'node:assert/strict';
import { storyRater, RatingError } from '../src/rating.js';
import { breakerStore, memoryBreakerStore, breakerKey, PROBE_LEASE_MS } from '../src/egress.js';
import { BREAKER_OPEN_MS } from '../src/breaker.js';

const ENV = { TYPESAFE_API_KEY: 'sk-test-key-0001' };
const kvStorage = () => { const m = new Map(); return { m, kv: { get: k => m.get(k), put: (k, v) => m.set(k, structuredClone(v)) } }; };
const down = async () => new Response('x', { status: 503 });
const body = JSON.stringify({ model: 'jev-1.13.0', state: {}, questions: { a: { type: 'noul', instructions: 'x' } } });
const rate = r => r.rate(body, '{"story":{}}', { asked: ['a'], budget: 'background' }).catch(e => e);
const quiet = { log: () => {}, sleep: async () => {} };

test('an open rating breaker survives eviction: a new rater over the same storage still blocks', async () => {
  const storage = kvStorage(); let t = 10_000_000;
  const a = storyRater(ENV, down, { ...quiet, now: () => t, breakers: breakerStore(storage), budgets: { background: { retries: 0 } } });
  for (let i = 0; i < 3; i++) assert.ok((await rate(a)) instanceof RatingError);
  assert.equal(a.blocked(), 'circuit_open');
  assert.ok(storage.m.has(breakerKey('typesafe')), 'persisted under egress:breaker:typesafe');
  // the object is evicted: a new rater, a new store, the same storage
  const b = storyRater(ENV, down, { ...quiet, now: () => t + 1000, breakers: breakerStore(storage) });
  assert.equal(b.blocked(), 'circuit_open');
  const e = await rate(b); assert.equal(e.code, 'circuit_open');
  // and the window elapses on the clock, not on the instance
  const c = storyRater(ENV, async () => { throw new Error('no network in this test'); }, { ...quiet, now: () => t + BREAKER_OPEN_MS + 1, breakers: breakerStore(storage) });
  assert.equal(c.blocked(), null);
});

test('without a store the rater keeps the old per-instance memory behaviour', async () => {
  let t = 10_000_000;
  const a = storyRater(ENV, down, { ...quiet, now: () => t, budgets: { background: { retries: 0 } } });
  for (let i = 0; i < 3; i++) await rate(a);
  assert.equal(a.blocked(), 'circuit_open');
  assert.equal(storyRater(ENV, down, { ...quiet, now: () => t }).blocked(), null, 'a new instance starts closed');
});

test('a trial that never settled (evicted mid-probe) is not blocked for ever', async () => {
  const storage = kvStorage(); let t = 10_000_000;
  const a = storyRater(ENV, down, { ...quiet, now: () => t, breakers: breakerStore(storage), budgets: { background: { retries: 0 } } });
  for (let i = 0; i < 3; i++) await rate(a);
  t += BREAKER_OPEN_MS + 1;
  // begin moves open -> probing and the process dies before the answer is noted
  const hang = storyRater(ENV, () => new Promise(() => {}), { ...quiet, now: () => t, breakers: breakerStore(storage) });
  void rate(hang);
  await new Promise(r => setImmediate(r));
  const probing = storyRater(ENV, down, { ...quiet, now: () => t + 5, breakers: breakerStore(storage) });
  assert.equal(probing.blocked(), 'circuit_open', 'while the trial is in flight');
  const later = storyRater(ENV, down, { ...quiet, now: () => t + PROBE_LEASE_MS + 10, breakers: breakerStore(storage) });
  assert.equal(later.blocked(), null, 'after the lease the next call is the trial');
});

test('the memory store and the KV store give the same answers to the same moves', () => {
  for (const s of [memoryBreakerStore(), breakerStore(kvStorage())]) {
    assert.equal(s.get('x', 0).phase, 'closed');
    s.set('x', { phase: 'open', fails: 0, until: 99, authKey: null }, 0);
    assert.deepEqual(s.get('x', 1), { phase: 'open', fails: 0, until: 99, authKey: null });
  }
});
