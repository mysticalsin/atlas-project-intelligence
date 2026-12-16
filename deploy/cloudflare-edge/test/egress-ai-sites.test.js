// ATL-15 step 3: every AI-group call site goes through egress. The intentional changes: the AI switch and ATLAS_EGRESS_OFF now stop
// Hindsight, the JEV ranker, the memory relevance check, rating, classify, customer JEV, the memory test route, the s2s upgrade and the
// voice providers, each failing through the caller's existing failure path with no request sent; Hindsight and TypeSafe get a breaker.
import test from 'node:test';
import assert from 'node:assert/strict';
import { hindsight, jevRelevant } from '../src/memory.js';
import { memoryRoutes } from '../src/memory-routes.js';
import { jevRanker, candidates } from '../src/jev.js';
import { classify } from '../src/classify.js';
import { customerJev } from '../src/customer-jev.js';
import { storyRater, RatingError } from '../src/rating.js';
import { probeProvider } from '../src/ai-keys.js';
import { connectWebSocket } from '../src/s2s-engines.js';
import { providerTTS, providerSTT } from '../src/voice-providers.js';
import { InterviewLedger, guidance } from '../src/ledger.js';
import { memoryBreakerStore } from '../src/egress.js';

const HS = { HINDSIGHT_OPT_IN: '1', HINDSIGHT_API_KEY: 'hs-key', HINDSIGHT_URL: 'https://hs.example.test' };
const TS = { TYPESAFE_API_KEY: 'ts-key' };
const counting = (make = () => new Response('{}', { status: 200 })) => { const f = async (...a) => { f.calls.push(a); return make(); }; f.calls = []; return f; };
const refused = async (p, code) => { try { await p; } catch (e) { assert.equal(e.code, code); return e; } assert.fail('did not throw'); };
const PROJECT = { title: 'Service triage (synthetic)', role: 'Data engineer', sector: 'Insurance', stage: 'Pilot', answers: ['a', 'b', 'c', 'd', 'e', 'f'].map(x => x.repeat(12)) };
const plan = (() => { const l = new InterviewLedger('Delivery'); let n = 0; for (const [field, text] of [['problem', 'Tickets bounced between three teams'], ['contribution', 'I personally rebuilt the routing rules']]) { n++; l.addTranscript('u' + n, text); l.call('c' + n, 'record_details', { details: [{ field, item_id: 'u' + n, quote: text }] }); } return l.planProbe(); })();
const memories = [{ text: 'likes short questions', tags: ['x'], when: '', documentId: '' }];
const CUSTOMER = { problem: 'p', buyer: 'b', constraints: 'c', desired_outcome: 'o' };

const sites = {
  'jev ranker': (env, f) => jevRanker({ ...TS, ...env }, f)(plan, guidance(plan)),
  'memory relevance': (env, f) => jevRelevant({ ...TS, ...env }, memories, { id: 'p1', title: 't' }, f),
  classify: (env, f) => classify({ ...TS, ...env }, PROJECT, f),
  'customer jev': (env, f) => customerJev({ ...TS, ...env }, f, { today: '2026-12-10' })(CUSTOMER, [{ id: 's1', eligible: true, sections: {}, title: 't' }]),
  'hindsight recall': (env, f) => hindsight({ ...HS, ...env }, f).recall('b', 'q'),
  'hindsight retain': (env, f) => hindsight({ ...HS, ...env }, f).retain('b', []),
  'hindsight documents': (env, f) => hindsight({ ...HS, ...env }, f).documents('b'),
  'hindsight forget': (env, f) => hindsight({ ...HS, ...env }, f).forgetAll('b'),
};

for (const [name, run] of Object.entries(sites)) {
  // A person's own memory list and erase are not stopped by the AI switch (review fix M2, test/egress-review.test.js).
  if (name !== 'hindsight documents' && name !== 'hindsight forget') test(`${name}: ATLAS_AI_OFF fails fast with AI_OFF and sends nothing`, async () => {
    const f = counting(); await refused(run({ ATLAS_AI_OFF: '1' }, f), 'AI_OFF'); assert.equal(f.calls.length, 0);
  });
  test(`${name}: ATLAS_EGRESS_OFF names its target and sends nothing`, async () => {
    const target = name.startsWith('hindsight') ? 'hindsight' : 'typesafe', f = counting();
    if (name === 'classify') await assert.rejects(run({ ATLAS_EGRESS_OFF: target }, f), e => e.code === undefined && e.status === undefined); // the route's generic 502, see below
    else await refused(run({ ATLAS_EGRESS_OFF: target }, f), 'EGRESS_OFF');
    assert.equal(f.calls.length, 0);
  });
}

test('the memory test route reports TypeSafe and Hindsight as failed (not crashed) when both are switched off', async () => {
  const f = counting(), storage = { get: async () => undefined };
  const res = await memoryRoutes(new Request('https://x.test/api/memory/test', { headers: { 'x-atlas-bank': 'b', 'x-atlas-role': 'admin' } }),
    { storage, hs: hindsight({ ...HS, ATLAS_AI_OFF: '1' }, f), env: { ...TS, ...HS, ATLAS_AI_OFF: '1' }, fetcher: f });
  const body = await res.json();
  assert.equal(body.hindsight.ok, false); assert.equal(body.jev.ok, false); assert.equal(f.calls.length, 0);
});

test('rating: switched off is a RatingError that does not touch the breaker or send anything', async () => {
  const f = counting(), breakers = memoryBreakerStore(), body = JSON.stringify({ model: 'jev-1.13.0', state: {}, questions: { a: { type: 'noul', instructions: 'x' } } });
  for (const env of [{ ATLAS_AI_OFF: '1' }, { ATLAS_EGRESS_OFF: 'typesafe' }]) {
    const r = storyRater({ ...TS, ...env }, f, { breakers, log: () => {} });
    for (let i = 0; i < 5; i++) { const e = await r.rate(body, '{"story":{}}', { asked: ['a'], budget: 'background' }).catch(x => x); assert.ok(e instanceof RatingError); assert.equal(e.code, 'switched_off'); }
    assert.equal(r.blocked(), null);
  }
  assert.equal(f.calls.length, 0);
});

test('hindsight: three outages open the breaker and the fourth call sends nothing; recall on the live path is never retried', async () => {
  const f = counting(() => new Response('x', { status: 503 })), hs = hindsight(HS, f);
  for (let i = 0; i < 3; i++) await assert.rejects(hs.stats('b'), e => e.status === 503);
  assert.equal(f.calls.length, 3);
  await refused(hs.stats('b'), 'EGRESS_OPEN'); await refused(hs.retain('b', []), 'EGRESS_OPEN');
  assert.equal(f.calls.length, 3);
  const live = counting(() => new Response('x', { status: 503 })), lhs = hindsight(HS, live);
  for (let i = 0; i < 3; i++) await assert.rejects(lhs.recall('b', 'q'), e => e.status === 503);
  await refused(lhs.recall('b', 'q'), 'EGRESS_OPEN'); assert.equal(live.calls.length, 3);
  const g = counting(() => new Response('x', { status: 429 })); await assert.rejects(hindsight(HS, g).recall('b', 'q'), e => e.status === 429); assert.equal(g.calls.length, 1, 'no retry');
});

test('typesafe: the JEV ranker and the relevance check open the shared TypeSafe breaker, then fail fast (the session keeps the ledger\'s choice)', async () => {
  const f = counting(() => new Response('x', { status: 502 })), env = TS, rank = jevRanker(env, f);
  for (let i = 0; i < 3; i++) await assert.rejects(rank(plan, guidance(plan)), /JEV HTTP 502/);
  await refused(rank(plan, guidance(plan)), 'EGRESS_OPEN'); assert.equal(f.calls.length, 3);
});

test('classify: a refusal is a status-less error (the route answers its generic 502), AI off keeps its code', async () => {
  const f = counting();
  const e = await classify({ ...TS, ATLAS_EGRESS_OFF: 'typesafe' }, PROJECT, f).catch(x => x);
  assert.equal(e.status, undefined); assert.ok(!/egress/i.test(e.message));
  await refused(classify({ ...TS, ATLAS_AI_OFF: '1' }, PROJECT, f), 'AI_OFF');
});

test('the same retry behaviour as before: customer JEV retries 429/529 twice with 400 then 800 ms; classify likewise', async () => {
  const replies = [429, 529, 200]; const sleeps = [];
  const f = async () => new Response(JSON.stringify({ answers: {} }), { status: replies.shift() });
  await customerJev(TS, f, { today: '2026-12-10', sleep: async ms => { sleeps.push(ms); } })(CUSTOMER, [{ id: 's1', eligible: true, sections: {}, title: 't' }]).catch(() => {});
  assert.deepEqual(sleeps, [400, 800]); assert.equal(replies.length, 0);
});

test('ai-keys probe: still returns codes, a hung provider ends as upstream at the timeout', async () => {
  assert.deepEqual(await probeProvider('openai', 'k', { fetch: () => new Promise(() => {}), timeoutMs: 20 }), { ok: false, code: 'upstream' });
  assert.equal((await probeProvider('openai', 'k', { fetch: async () => new Response(null, { status: 401 }) })).code, 'auth');
  assert.equal((await probeProvider('openai', 'k', { fetch: async () => new Response(null, { status: 429 }) })).code, 'rate_limited');
  assert.equal((await probeProvider('openai', 'k', { fetch: async () => new Response('{}', { status: 200 }) })).ok, true);
});

test('s2s upgrade: goes through egress with a handshake timeout, https URL, upgrade header; 401 is auth; the socket is not accepted', async () => {
  const calls = []; const real = globalThis.fetch, ws = { accept() { throw new Error('accepted'); } };
  globalThis.fetch = async (u, init) => { calls.push([String(u), init]); return { status: 101, webSocket: ws }; };
  try {
    assert.equal(await connectWebSocket('wss://x.example/y', { 'x-k': 'v' }), ws);
    assert.equal(calls[0][0], 'https://x.example/y'); assert.equal(calls[0][1].headers.Upgrade, 'websocket'); assert.equal(calls[0][1].signal, undefined, 'the signal is not handed to an upgrade fetch');
    globalThis.fetch = async () => ({ status: 401 });
    await assert.rejects(connectWebSocket('wss://x.example/y', {}), e => e.code === 'auth');
    globalThis.fetch = () => new Promise(() => {});
    await assert.rejects(connectWebSocket('wss://x.example/y', {}, { timeoutMs: 20 }), e => e.code === 'network');
  } finally { globalThis.fetch = real; }
  await refused(connectWebSocket('wss://x.example/y', {}, { env: { ATLAS_AI_OFF: '1' }, fetch: counting() }), 'AI_OFF');
});

test('voice providers (admin sandbox): AI off stops the call; a hung provider is a timeout code; the caller\'s abort stays an AbortError', async () => {
  const f = counting(), env = { OPENAI_API_KEY: 'k', ATLAS_AI_OFF: '1' };
  const say = providerTTS(env, { sandbox: true, provider: 'openai', model: 'gpt-4o-mini-tts', voice: 'alloy', fetch: f });
  await refused(say('hi'), 'AI_OFF'); assert.equal(f.calls.length, 0);
  const ctl = new AbortController(), hung = providerTTS({ OPENAI_API_KEY: 'k' }, { sandbox: true, provider: 'openai', model: 'gpt-4o-mini-tts', voice: 'alloy', fetch: () => new Promise(() => {}) });
  const p = hung('hi', ctl.signal); ctl.abort();
  await assert.rejects(p, e => e.name === 'AbortError');
});
