// ATL-15 review fix L1: only the trial call may tell the breaker `ignore`; a non-trial call that ends 429, 401 or 403 while another
// caller's trial is in flight must not reopen the breaker.
import test from 'node:test';
import assert from 'node:assert/strict';
import { egress, memoryBreakerStore } from '../src/egress.js';
import { BREAKER_OPEN_MS } from '../src/breaker.js';

const deferred = () => { let resolve; const p = new Promise(r => { resolve = r; }); return { p, resolve }; };

test('a late 429 from a call admitted before the breaker opened does not reopen it during the trial', async () => {
  let t = 1_000_000; const breakers = memoryBreakerStore(), ctx = extra => ({ breakers, now: () => t, log: false, timeoutMs: 0, ...extra });
  const a = deferred(), b = deferred();
  const first = egress('hindsight', 'stats', 'https://x.test/', {}, ctx({ fetch: () => a.p }));           // admitted while closed, still in flight
  for (let i = 0; i < 3; i++) await egress('hindsight', 'stats', 'https://x.test/', {}, ctx({ fetch: async () => new Response('x', { status: 500 }) }));
  assert.equal(breakers.get('hindsight', t).phase, 'open');
  t += BREAKER_OPEN_MS + 1;
  const trial = egress('hindsight', 'stats', 'https://x.test/', {}, ctx({ fetch: () => b.p }));            // the one trial
  await new Promise(r => setImmediate(r));
  assert.equal(breakers.get('hindsight', t).phase, 'probing');
  a.resolve(new Response('x', { status: 429 })); await first;                                              // the stale call ends 429
  assert.equal(breakers.get('hindsight', t).phase, 'probing', 'a non-trial ignore changes nothing');
  b.resolve(new Response('{}', { status: 200 })); await trial;
  assert.equal(breakers.get('hindsight', t).phase, 'closed');
});

test('the trial call itself ending 429 still reopens the breaker for a fresh window', async () => {
  let t = 1_000_000; const breakers = memoryBreakerStore(), ctx = f => ({ breakers, now: () => t, log: false, fetch: f });
  for (let i = 0; i < 3; i++) await egress('hindsight', 'stats', 'https://x.test/', {}, ctx(async () => new Response('x', { status: 500 })));
  t += BREAKER_OPEN_MS + 1;
  await egress('hindsight', 'stats', 'https://x.test/', {}, ctx(async () => new Response('x', { status: 429 })));
  const s = breakers.get('hindsight', t); assert.equal(s.phase, 'open'); assert.ok(s.until > t);
});
