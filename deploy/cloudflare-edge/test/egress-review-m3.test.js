// ATL-15 review fix M3: live TypeSafe ops (jev-rank, jev-memory) and batch ops (classify, jev-customer, probe) do not share a breaker.
import test from 'node:test';
import assert from 'node:assert/strict';
import { jevRanker } from '../src/jev.js';
import { InterviewLedger, guidance } from '../src/ledger.js';
import { egress, memoryBreakerStore } from '../src/egress.js';

const TS = { TYPESAFE_API_KEY: 'ts-key' };
const counting = (status = 200, body = '{}') => { const f = async (...a) => { f.calls.push(a); return new Response(body, { status: typeof status === 'function' ? status(a) : status }); }; f.calls = []; return f; };
const plan = (() => { const l = new InterviewLedger('Delivery'); let n = 0; for (const [field, text] of [['problem', 'Tickets bounced between three teams'], ['contribution', 'I personally rebuilt the routing rules']]) { n++; l.addTranscript('u' + n, text); l.call('c' + n, 'record_details', { details: [{ field, item_id: 'u' + n, quote: text }] }); } return l.planProbe(); })();

test('M3: three slow live TypeSafe calls do not open the breaker for classify, customer JEV or the probe', async () => {
  const live = counting(503), rank = jevRanker(TS, live);
  for (let i = 0; i < 3; i++) await assert.rejects(rank(plan, guidance(plan)), /JEV HTTP 503/);
  await assert.rejects(rank(plan, guidance(plan)), e => e.code === 'EGRESS_OPEN');
  // the batch ops share the fetcher's default store with the live ops, and are still allowed
  const body = JSON.stringify({ answers: {} }), shared = counting(() => 503);
  const breakers = memoryBreakerStore();
  for (let i = 0; i < 3; i++) await egress('typesafe', 'jev-rank', 'https://x.test/', {}, { fetch: shared, breakers, log: false });
  await assert.rejects(egress('typesafe', 'jev-rank', 'https://x.test/', {}, { fetch: shared, breakers, log: false }), e => e.code === 'EGRESS_OPEN');
  for (const op of ['classify', 'jev-customer', 'probe']) assert.equal((await egress('typesafe', op, 'https://x.test/', {}, { fetch: counting(200, body), breakers, log: false, sleep: async () => {} })).status, 200, op);
  assert.equal(breakers.get('typesafe:live').phase, 'open'); assert.equal(breakers.get('typesafe').phase, 'closed');
});

test('M3: the memory relevance check is a live op and shares the live breaker with the ranker', async () => {
  const breakers = memoryBreakerStore(), f = counting(503);
  for (let i = 0; i < 3; i++) await egress('typesafe', 'jev-memory', 'https://x.test/', {}, { fetch: f, breakers, log: false });
  await assert.rejects(egress('typesafe', 'jev-rank', 'https://x.test/', {}, { fetch: f, breakers, log: false }), e => e.code === 'EGRESS_OPEN');
});
