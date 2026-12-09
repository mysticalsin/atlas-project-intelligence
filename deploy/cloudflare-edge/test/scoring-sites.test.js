// ATL-83: every JEV call site goes through the one scoring backend. These tests do not import the helper: they drive
// the six real call sites with a recording fetcher (no network) and assert where the request went.
import test from 'node:test';
import assert from 'node:assert/strict';
import { jevRanker } from '../src/jev.js';
import { customerJev } from '../src/customer-jev.js';
import { classify } from '../src/classify.js';
import { jevRelevant } from '../src/memory.js';
import { memoryRoutes } from '../src/memory-routes.js';
import * as R from '../src/rating.js';
import { InterviewLedger, guidance } from '../src/ledger.js';

const TS = 'https://api.typesafe.ai/v1/systemone', KEV = 'https://kev.example.test/v1/systemone';
const planAfter = quotes => {
  const l = new InterviewLedger('Delivery'); let n = 0;
  for (const [field, text] of quotes) { n++; l.addTranscript('u' + n, text); l.call('c' + n, 'record_details', { details: [{ field, item_id: 'u' + n, quote: text }] }); }
  return l.planProbe();
};
const PROJECT = { title: 'Service triage (synthetic)', role: 'Data engineer', sector: 'Insurance', stage: 'Pilot',
  answers: ['Tickets bounced between three teams.', 'I built the routing rules.', 'We added an ML classifier.', 'Triage time fell from 42 to 26 minutes.', 'Service desk report, March 2026.', 'Useful for any support organisation.'] };
const CUSTOMER = { problem: 'Claims bounce between teams', buyer: 'Head of claims at an insurer', constraints: 'Regulated data', desired_outcome: 'Faster triage' };
const STORY = { id: 's1', title: 'Story 1', revision: 1, content_hash: 'h1', stage: 'Production', kind: 'reference', sections: { challenge: 'claims bounced', outcome: 'Triage fell from 40 to 12 minutes' }, sources: [{ name: 'Ops', version: '2026-03-01' }], tags: [] };
const rec = () => { const calls = []; return { calls, fetcher: async (url, init) => { calls.push({ url: String(url), init, body: JSON.parse(init.body) }); return new Response('{}', { status: 500 }); } }; };
const swallow = p => Promise.resolve(p).catch(() => {});
const kevEnv = { SCORING_BACKEND: 'kev', KEV_BASE_URL: KEV, KEV_API_KEY: 'kev-key', TYPESAFE_API_KEY: 'ts-key-must-not-be-used' };

// Each site once: the recording fetcher sees the first request.
const SITES = {
  ranker: async (env, fetcher) => { const plan = planAfter([['problem', 'Tickets bounced between three teams'], ['contribution', 'I personally rebuilt the routing rules']]); await swallow(jevRanker(env, fetcher)(plan, guidance(plan))); },
  customer: async (env, fetcher) => { await swallow(customerJev(env, fetcher, { today: '2026-12-09', sleep: async () => {} })(CUSTOMER, [STORY])); },
  classify: async (env, fetcher) => { await swallow(classify(env, PROJECT, fetcher)); },
  memory: async (env, fetcher) => { await swallow(jevRelevant(env, [{ text: 'Other project', tags: ['project:p-9'] }], { id: 'p-1', title: 'Claims' }, fetcher)); },
  memoryTest: async (env, fetcher) => {
    const m = new Map(), storage = { get: async k => m.get(k), put: async (k, v) => m.set(k, v) };
    await memoryRoutes(new Request('https://atlas.test/api/memory/test', { headers: { 'x-atlas-bank': 'b', 'x-atlas-role': 'admin' } }), { storage, hs: null, env, fetcher });
  },
  rating: async (env, fetcher) => {
    const asked = ['contribution'], body = JSON.stringify(R.requestBody({ reference: { story: { contribution: 'I rebuilt the routing rules.' } } }, asked));
    await swallow(R.storyRater(env, fetcher, { sleep: async () => {}, log: () => {} }).rate(body, body, { asked, budget: 'background' }));
  },
};
const DEFAULT_MODEL = { ranker: 'jev-latest', customer: 'jev-1.13.0', classify: 'jev-latest', memory: 'jev-latest', memoryTest: 'jev-latest', rating: 'jev-1.13.0' };

for (const [name, run] of Object.entries(SITES)) {
  test(`kev: the ${name} call site posts to KEV_BASE_URL with the kev model and the kev key`, async () => {
    const { calls, fetcher } = rec();
    await run(kevEnv, fetcher);
    assert.ok(calls.length >= 1, 'a request was made');
    assert.equal(calls[0].url, KEV); assert.equal(calls[0].body.model, 'kev-4b');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer kev-key'); assert.equal(calls[0].init.redirect, 'manual');
    assert.ok(calls.every(c => c.url === KEV), 'nothing went to TypeSafe');
  });
  test(`default: the ${name} call site is unchanged (TypeSafe URL, its own model, TypeSafe key)`, async () => {
    const { calls, fetcher } = rec();
    await run({ TYPESAFE_API_KEY: 'ts-key' }, fetcher);
    assert.ok(calls.length >= 1);
    assert.equal(calls[0].url, TS); assert.equal(calls[0].body.model, DEFAULT_MODEL[name]); assert.equal(calls[0].init.headers.Authorization, 'Bearer ts-key');
  });
}
