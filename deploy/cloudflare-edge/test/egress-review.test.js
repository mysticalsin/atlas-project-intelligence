// ATL-15 review fixes. M2: a person's memory erase is never stopped by the AI switch or a breaker; recall has its own breaker.
import test from 'node:test';
import assert from 'node:assert/strict';
import { hindsight } from '../src/memory.js';
import { memoryRoutes } from '../src/memory-routes.js';

const HS = { HINDSIGHT_OPT_IN: '1', HINDSIGHT_API_KEY: 'hs-key', HINDSIGHT_URL: 'https://hs.example.test' };
const counting = (status = 200, body = '{}') => { const f = async (...a) => { f.calls.push(a); return new Response(body, { status: typeof status === 'function' ? status(a) : status }); }; f.calls = []; return f; };

test('M2: erasing memory (forget one, forget all) is not stopped by ATLAS_AI_OFF', async () => {
  const f = counting(), hs = hindsight({ ...HS, ATLAS_AI_OFF: '1' }, f);
  await hs.forgetDocument('b', 'doc-1'); await hs.forgetAll('b');
  assert.equal(f.calls.length, 2);
  await assert.rejects(hs.retain('b', []), e => e.code === 'AI_OFF'); // storing new memory is model-adjacent: the AI switch still stops it
  await assert.rejects(hs.recall('b', 'q'), e => e.code === 'AI_OFF');
});

test('M2: erasing memory is never stopped by a Hindsight breaker, and live recall timeouts do not block remember or forget', async () => {
  const f = counting(503), hs = hindsight(HS, f);
  for (let i = 0; i < 3; i++) await assert.rejects(hs.recall('b', 'q'), e => e.status === 503);
  await assert.rejects(hs.recall('b', 'q'), e => e.code === 'EGRESS_OPEN');
  const sent = f.calls.length;
  await assert.rejects(hs.forgetDocument('b', 'd'), e => e.status === 503);   // reached the provider: not refused
  await assert.rejects(hs.forgetAll('b'), e => e.status === 503);
  await assert.rejects(hs.documents('b'), e => e.status === 503);
  await assert.rejects(hs.retain('b', []), e => e.status === 503);
  assert.ok(f.calls.length >= sent + 4, 'every one of them was sent');
  // and failing forgets never open anything for retain
  const g = counting(503), h2 = hindsight(HS, g);
  for (let i = 0; i < 5; i++) await assert.rejects(h2.forgetDocument('b', 'd'), e => e.status === 503);
  assert.equal(g.calls.length, 5);
  await assert.rejects(h2.recall('b', 'q'), e => e.status === 503);
});

test('M2: GET /api/memory says unavailable when the documents call is refused, not an empty list', async () => {
  const storage = { get: async () => undefined }, req = () => new Request('https://x.test/api/memory', { headers: { 'x-atlas-bank': 'b' } });
  const f = counting(), env = { ...HS, ATLAS_EGRESS_OFF: 'hindsight' };
  const res = await memoryRoutes(req(), { storage, hs: hindsight(env, f), env });
  const body = await res.json();
  assert.equal(res.status, 503); assert.equal(body.unavailable, true); assert.equal('documents' in body, false);
  const ok = await memoryRoutes(req(), { storage, hs: hindsight(HS, counting(200, '{"items":[{"id":"d1"}]}')), env: HS });
  assert.deepEqual((await ok.json()).documents.map(d => d.id), ['d1']);
});
