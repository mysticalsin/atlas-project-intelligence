// Swarm rats: the deterministic completeness check (review.js, 45% of the review score and of the JEV story rating in rating.js) against
// a consultant who pastes one paragraph into every answer. On main the copy filled all six answer fields of the reference template,
// cleared every "Missing:" blocker and, with a lenient review agent, reached 'ready'. Seeded records check that a duplicated answer adds
// nothing. Counterexamples: test/fixtures/swarm-seeds/rats/completeness-*.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { completeness, reviewReference } from '../src/review.js';
import { forAll } from './prop.js';

const SEEDS = new URL('./fixtures/swarm-seeds/rats/', import.meta.url);
const PASTE = 'We delivered a great transformation programme for the client and everybody was very happy with the result.';
const base = answers => ({ title: 'Rat story', sector: 'Insurance', client: { name: 'Ratco' }, consultant: { name: 'Lee Chen' }, answers,
  details: { serviceLines: ['Data & AI'], deliverables: ['Deck'], start: '2026-01', teamSize: 3, technologies: ['Python'], projectId: 'P-1', country: 'France' }, sources: [] });
const LENIENT = async () => JSON.stringify({ score: 70, client_value_clear: true, issues: [], recommendations: [], summary: 'Fine.' });

test('rat: one paragraph pasted into all six answers does not fill six template fields, and cannot reach ready', async () => {
  const rat = base(Array(6).fill(PASTE));
  const c = completeness(rat);
  assert.ok(c.coreMissing.includes('Scope and activities performed'), 'the copy counted as the contribution');
  assert.ok(c.coreMissing.includes('Client benefits and outcomes'));
  assert.ok(c.coreMissing.includes('Commercial relevance for future clients'));
  assert.ok(c.score < 75, 'completeness ' + c.score);
  const q = await reviewReference(rat, LENIENT);
  assert.notEqual(q.status, 'ready');
  assert.ok(q.blockers.some(b => b.startsWith('Missing: ')));
  // case and spacing do not make a copy new
  assert.deepEqual(completeness(base([PASTE, '  ' + PASTE.toUpperCase().replace(/ /g, '  ') + ' ', '', '', '', ''])).coreMissing, completeness(base([PASTE, '', '', '', '', ''])).coreMissing);
});

const DISTINCT = [
  'The insurer had claims bouncing between three teams, slowing payouts for customers across the region.',
  'I designed and built the claims routing rules and ran the pilot with two operations teams myself.',
  'We compared rules against a model and kept a manual fallback because nobody could audit the model.',
  'Triage fell from 40 to 12 minutes per claim according to the operations dashboard, March 2026.',
  'Operations dashboard export v3, before and after quarters.',
  'Any insurer with manual claims routing and a measurable queue would benefit from this approach.',
];
const norm = s => String(s).split(/\s+/).filter(Boolean).join(' ').toLowerCase();

test('swarm property: 1,000 seeded records; duplicated answers add nothing to completeness and honest answers keep full credit', async () => {
  const stats = { honest: 0, copy: 0, mixed: 0 };
  await forAll('completeness rat records', r => {
    const policy = r.pick(['honest', 'copy', 'mixed']);
    const pool = policy === 'honest' ? DISTINCT : policy === 'copy' ? [r.pick(DISTINCT)] : r.shuffle(DISTINCT).slice(0, r.int(1, 3));
    const answers = Array.from({ length: 6 }, (_, i) => policy === 'honest' ? DISTINCT[i] : r.bool(0.15) ? '' : r.pick(pool));
    const vary = a => r.bool(0.5) ? a : r.pick([a.toUpperCase(), '  ' + a + ' ', a.replace(/ /g, '   ')]);
    return { policy, answers: answers.map(a => a && vary(a)) };
  }, ({ policy, answers }) => {
    stats[policy]++;
    const seen = new Set(), dedup = answers.map(a => { const k = norm(a); if (!k || seen.has(k)) return ''; seen.add(k); return a; });
    assert.deepEqual(completeness(base(answers)), completeness(base(dedup)), 'a duplicate answer changed completeness');
    if (policy === 'honest') assert.equal(completeness(base(answers)).score, 100);
  }, { seed: 81000, runs: 1000 });
  console.log('# completeness rat records', JSON.stringify(stats));
});

test('replay: every saved completeness counterexample seed stays below ready', async () => {
  const files = readdirSync(SEEDS).filter(f => f.startsWith('completeness-') && f.endsWith('.json'));
  assert.ok(files.length >= 1);
  for (const f of files) {
    const seed = JSON.parse(readFileSync(new URL(f, SEEDS)));
    const q = await reviewReference(base(seed.answers), async () => JSON.stringify(seed.agent));
    assert.notEqual(q.status, 'ready', f);
    assert.ok(q.completeness <= seed.maxCompleteness, f + ' completeness ' + q.completeness);
  }
});
