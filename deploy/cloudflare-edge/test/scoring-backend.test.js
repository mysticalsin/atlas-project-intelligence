// ATL-83: the shared scoring backend (src/scoring-backend.js): resolution, URL refusal, the Kev processor gate,
// feature flags and the per-backend threshold table. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { scoringBackend, scoringTarget, scoringConfigured, scoringKey, ScoringConfigError, SCORING_THRESHOLDS, DEFAULT_SCORING_URL } from '../src/scoring-backend.js';
import { choose, jevRanker } from '../src/jev.js';
import { customerJev, REVIEW_THRESHOLD } from '../src/customer-jev.js';
import { flags } from '../src/features.js';
import { InterviewLedger, guidance } from '../src/ledger.js';

const KEV = 'https://kev.example.test/v1/systemone';
const kev = (extra = {}) => ({ SCORING_BACKEND: 'kev', KEV_BASE_URL: KEV, KEV_API_KEY: 'k', ...extra });
const code = fn => { try { fn(); } catch (e) { assert.ok(e instanceof ScoringConfigError, String(e)); return e.code; } return null; };

test('default is typesafe: same URL, key by name, route model, pinned model ignores JEV_MODEL', () => {
  assert.equal(scoringBackend({}), 'typesafe'); assert.equal(DEFAULT_SCORING_URL, 'https://api.typesafe.ai/v1/systemone');
  const env = { TYPESAFE_API_KEY: 'ts', JEV_MODEL: 'jev-x' };
  const t = scoringTarget(env, { model: 'jev-latest' });
  assert.deepEqual([t.backend, t.url, t.model, t.key], ['typesafe', DEFAULT_SCORING_URL, 'jev-x', 'ts']);
  assert.deepEqual(t.headers, { Authorization: 'Bearer ts', 'Content-Type': 'application/json' });
  assert.equal(scoringTarget(env, { model: 'jev-1.13.0', pinned: true }).model, 'jev-1.13.0');
  assert.equal(scoringTarget({ TYPESAFE_API_KEY: 'ts' }, { model: 'jev-latest' }).model, 'jev-latest');
  assert.equal(code(() => scoringTarget({}, { model: 'm' })), 'no_key');
  assert.equal(scoringKey(env), 'ts'); assert.equal(scoringConfigured(env), true); assert.equal(scoringConfigured({}), false);
});

test('JEV_BASE_URL overrides the typesafe URL, under the same URL rules', () => {
  assert.equal(scoringTarget({ TYPESAFE_API_KEY: 'k', JEV_BASE_URL: 'https://proxy.example.test/x' }, { model: 'm' }).url, 'https://proxy.example.test/x');
  assert.equal(scoringConfigured({ TYPESAFE_API_KEY: 'k', JEV_BASE_URL: 'http://proxy.example.test/x' }), false);
});

test('kev: URL, key and model come from KEV_* only; kev model default is kev-4b', () => {
  const t = scoringTarget({ ...kev(), TYPESAFE_API_KEY: 'ts', JEV_MODEL: 'jev-x' }, { model: 'jev-1.13.0', pinned: true });
  assert.deepEqual([t.backend, t.url, t.model, t.key], ['kev', KEV, 'kev-4b', 'k']);
  assert.equal(scoringTarget(kev({ KEV_MODEL: 'kev-9b' }), { model: 'm' }).model, 'kev-9b');
  assert.equal(scoringKey(kev()), 'k');
});

test('the URL is refused unless it is https with no credentials, query or fragment; KEV_BASE_URL is required', () => {
  for (const [bad, why] of [[undefined, 'url_required'], ['', 'url_required'], ['http://kev.example.test/v1/systemone', 'url_invalid'], ['https://u:p@kev.example.test/x', 'url_invalid'],
    ['https://kev.example.test/x?token=1', 'url_invalid'], ['https://kev.example.test/x#f', 'url_invalid'], ['not a url', 'url_invalid'], ['ftp://kev.example.test', 'url_invalid']])
    assert.equal(code(() => scoringTarget(kev({ KEV_BASE_URL: bad }), { model: 'm' })), why, String(bad));
  assert.equal(scoringConfigured(kev({ KEV_BASE_URL: 'http://x.test' })), false);
});

test('an unknown SCORING_BACKEND fails closed', () => {
  assert.equal(code(() => scoringTarget({ SCORING_BACKEND: 'gpt', TYPESAFE_API_KEY: 'k' }, { model: 'm' })), 'bad_backend');
  assert.equal(scoringConfigured({ SCORING_BACKEND: 'gpt', TYPESAFE_API_KEY: 'k' }), false);
});

test('kev without a key is refused unless KEV_ALLOW_NO_KEY=1 (dev only); then no Authorization header is sent', () => {
  assert.equal(code(() => scoringTarget({ SCORING_BACKEND: 'kev', KEV_BASE_URL: KEV }, { model: 'm' })), 'no_key');
  const t = scoringTarget({ SCORING_BACKEND: 'kev', KEV_BASE_URL: KEV, KEV_ALLOW_NO_KEY: '1' }, { model: 'm' });
  assert.deepEqual(t.headers, { 'Content-Type': 'application/json' });
  assert.equal(scoringConfigured({ SCORING_BACKEND: 'kev', KEV_BASE_URL: KEV, KEV_ALLOW_NO_KEY: '1' }), true);
  assert.equal(code(() => scoringTarget({ SCORING_BACKEND: 'kev', KEV_BASE_URL: KEV, KEV_ALLOW_NO_KEY: 'true' }, { model: 'm' })), 'no_key', 'only the literal 1');
});

test('Kev is a new processor: production fails closed unless KEV_PROCESSOR_APPROVED=1; typesafe is unaffected', () => {
  assert.equal(code(() => scoringTarget(kev({ DATA_MODE: 'production' }), { model: 'm' })), 'processor_not_approved');
  assert.equal(code(() => scoringTarget(kev({ DATA_MODE: 'Production', KEV_PROCESSOR_APPROVED: 'yes' }), { model: 'm' })), 'processor_not_approved');
  assert.equal(scoringConfigured(kev({ DATA_MODE: 'production' })), false);
  assert.equal(scoringTarget(kev({ DATA_MODE: 'production', KEV_PROCESSOR_APPROVED: '1' }), { model: 'm' }).backend, 'kev');
  assert.equal(scoringTarget(kev({ DATA_MODE: 'test' }), { model: 'm' }).backend, 'kev');
  assert.equal(scoringConfigured({ TYPESAFE_API_KEY: 'k', DATA_MODE: 'production' }), true);
});

test('refused kev falls back as today: the factories return null and the feature flags stay off', () => {
  const env = kev({ DATA_MODE: 'production' });
  assert.equal(jevRanker(env), null); assert.equal(customerJev(env), null);
  assert.equal(flags({ ...env }, () => true).customerJev, false);
  assert.equal(flags(kev(), () => true).customerJev, true);
  assert.equal(flags({ TYPESAFE_API_KEY: 'k' }, () => true).customerJev, true);
  assert.equal(flags({ SCORING_BACKEND: 'kev', KEV_BASE_URL: KEV, TYPESAFE_API_KEY: 'k' }, () => true).customerJev, false, 'a typesafe key does not configure kev');
});

test('thresholds are a table keyed by backend; kev starts as an uncalibrated copy', () => {
  const t = SCORING_THRESHOLDS;
  assert.deepEqual(t.typesafe, { calibrated: true, rankerConfidence: 0.6, rankerMargin: 0.5, reviewThreshold: 0.70, strongScore: 70 });
  assert.deepEqual(t.kev, { ...t.typesafe, calibrated: false });
  assert.ok(Object.isFrozen(t) && Object.isFrozen(t.kev)); assert.equal(REVIEW_THRESHOLD, t.typesafe.reviewThreshold);
});

const ans = (score, confidence = .9) => { const p = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0 }; const lo = Math.floor(score), hi = Math.min(4, lo + 1), w = score - lo; p[lo] += 1 - w; if (w) p[hi] += w; return { type: 'score', score, confidence, probabilities: p }; };
const planFree = () => {
  const l = new InterviewLedger('Delivery'); let n = 0;
  for (const [field, text] of [['problem', 'Tickets bounced between three teams'], ['contribution', 'I personally rebuilt the routing rules']]) { n++; l.addTranscript('u' + n, text); l.call('c' + n, 'record_details', { details: [{ field, item_id: 'u' + n, quote: text }] }); }
  return l.planProbe();
};

test('ranker gates read the table: a stricter table suppresses an override the default allows', () => {
  const plan = planFree(), g = guidance(plan), other = Object.keys({ problem: 1, contribution: 1, outcome: 1, measurement: 1 }).find(f => f !== plan.next_field);
  const scores = { [plan.next_field]: { score: 1, confidence: .9 }, [other]: { score: 2, confidence: .7 } };
  assert.ok(choose(plan, g, scores), 'default gates accept margin 1.0 at confidence 0.7');
  assert.equal(choose(plan, g, scores, { ...SCORING_THRESHOLDS.typesafe, rankerConfidence: 0.8 }), null);
  assert.equal(choose(plan, g, scores, { ...SCORING_THRESHOLDS.typesafe, rankerMargin: 1.5 }), null);
});

test('customer-jev: kev marks the result uncalibrated and keeps the pilot note; typesafe is unchanged', async () => {
  const body = { model: 'm', answers: Object.fromEntries(['problem_fit', 'transferability', 'evidence', 'decision_value'].map(k => [k, ans(3.5)])) };
  const fetcher = async () => new Response(JSON.stringify(body), { status: 200 });
  const customer = { problem: 'a', buyer: 'b', constraints: 'c', desired_outcome: 'd' };
  const story = { id: 's1', title: 'T', revision: 1, content_hash: 'h', sections: {}, sources: [{ name: 'n', version: '2026-06-01' }] };
  const k = await customerJev(kev(), fetcher, { today: '2026-12-09' })(customer, [story]);
  assert.equal(k.thresholdStatus, 'uncalibrated for kev'); assert.match(k.thresholdNote, /pilot heuristic/);
  const t = await customerJev({ TYPESAFE_API_KEY: 'k' }, fetcher, { today: '2026-12-09' })(customer, [story]);
  assert.equal(t.thresholdStatus, 'pilot heuristic; calibrate on human-labelled customer/story pairs'); assert.equal('thresholdNote' in t, false);
});
