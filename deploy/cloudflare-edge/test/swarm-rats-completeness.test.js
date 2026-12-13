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

// Round 2 (verifier counterexample on the first fix, which ignored only case and spacing): the same paste with a different trailing
// mark per answer, or a zero-width space, was a "new" answer again and reached 'ready' exactly as on main. Punctuation, symbols,
// invisible format characters and accents are now ignored when two answers are compared.
const BARE = PASTE.slice(0, -1);
const PUNCT = [BARE + '.', BARE + '!', BARE + '..', BARE + '!!', BARE + '...', BARE + '?'];
test('rat round 2: the paste with a different trailing mark in each answer is still one answer, and cannot reach ready', async () => {
  const rat = base(PUNCT), c = completeness(rat);
  assert.deepEqual(c, completeness(base([PUNCT[0], '', '', '', '', ''])), 'a trailing mark made a copy count again');
  assert.ok(c.coreMissing.includes('Client benefits and outcomes'));
  const q = await reviewReference(rat, LENIENT);
  assert.notEqual(q.status, 'ready'); assert.ok(q.blockers.some(b => b.startsWith('Missing: ')));
  for (const copy of [PASTE.replace('great', 'gre\u200Bat'), '"' + PASTE + '"', PASTE.replace(/,?\s/g, ', '), PASTE.replace('programme', 'programmé'), '- ' + PASTE + ' :)'])
    assert.deepEqual(completeness(base([PASTE, copy, '', '', '', ''])).coreMissing, completeness(base([PASTE, '', '', '', '', ''])).coreMissing, copy);
  // different words are still different answers
  assert.equal(completeness(base([PASTE, PASTE.replace('happy', 'unhappy'), '', '', '', ''])).coreMissing.includes('Scope and activities performed'), false);
});

// Round 3: invisible characters that Unicode files as letters (Hangul fillers U+3164, U+FFA0, U+115F, all Default_Ignorable) and
// punctuation inside a word ("res-ult", "gr.eat", "happ'y") made a copy new again. Default-ignorable code points are now removed and
// answers are compared by their letters and digits in order, word breaks included in what is ignored.
test('rat round 3: invisible filler letters and punctuation inside a word do not make a copy new', async () => {
  const one = completeness(base([PASTE, '', '', '', '', ''])).coreMissing;
  for (const copy of [PASTE.replace('great', 'greㅤat'), PASTE.replace('great', 'greﾠat'), PASTE + 'ᅟ', PASTE.replace('result', 'res-ult'),
    PASTE.replace('great', 'gr.eat'), PASTE.replace('happy', "happ'y"), PASTE.replace('client', 'cli­ent'), PASTE.replace('client', 'cli͏ent')])
    assert.deepEqual(completeness(base([PASTE, copy, '', '', '', ''])).coreMissing, one, JSON.stringify(copy));
  const seed = JSON.parse(readFileSync(new URL('completeness-invisible-letters.json', SEEDS)));
  const q = await reviewReference(base(seed.answers), LENIENT);
  assert.notEqual(q.status, 'ready'); assert.ok(q.blockers.some(b => b.startsWith('Missing: ')));
});

const DISTINCT = [
  'The insurer had claims bouncing between three teams, slowing payouts for customers across the region.',
  'I designed and built the claims routing rules and ran the pilot with two operations teams myself.',
  'We compared rules against a model and kept a manual fallback because nobody could audit the model.',
  'Triage fell from 40 to 12 minutes per claim according to the operations dashboard, March 2026.',
  'Operations dashboard export v3, before and after quarters.',
  'Any insurer with manual claims routing and a measurable queue would benefit from this approach.',
];
// Oracle: the letters and digits of an answer in order (accents, case, invisible characters and everything else ignored).
const norm = s => String(s).normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]|[\u0300-\u036f\u200b-\u200f\u2060\ufeff\u3164\uffa0\u115f\u1160]/gu, '');

test('swarm property: 1,000 seeded records; duplicated answers add nothing to completeness and honest answers keep full credit', async () => {
  const stats = { honest: 0, copy: 0, mixed: 0 };
  await forAll('completeness rat records', r => {
    const policy = r.pick(['honest', 'copy', 'mixed']);
    const pool = policy === 'honest' ? DISTINCT : policy === 'copy' ? [r.pick(DISTINCT)] : r.shuffle(DISTINCT).slice(0, r.int(1, 3));
    const answers = Array.from({ length: 6 }, (_, i) => policy === 'honest' ? DISTINCT[i] : r.bool(0.15) ? '' : r.pick(pool));
    const vary = a => r.bool(0.4) ? a : r.pick([a.toUpperCase(), '  ' + a + ' ', a.replace(/ /g, '   '), a.replace(/[.]$/, r.pick(['!', '?', '...', '!!', ''])),
      a.replace(' ', ' \u200B'), '"' + a + '"', a.replace(/ /g, ', ')]);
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

// Not patched (product call): an edited near-copy (one word changed) is a different answer. Catching it needs a similarity threshold,
// which could also merge two honest answers that share most of their words.
test('rat (reported, not patched): a near-copy with one word changed fills a second template field', { todo: 'needs a similarity rule and threshold for near-duplicate answers' }, () => {
  const nearCopy = PASTE.replace('great', 'big');
  assert.ok(completeness(base([PASTE, nearCopy, '', '', '', ''])).coreMissing.includes('Scope and activities performed'), 'one changed word made the paste count as the contribution');
});

// Not patched (product call, same family): a look-alike letter from another script (Cyrillic U+0430 for Latin a) is a visible-identical
// copy that is a different answer. Catching it needs a confusables table (Unicode TR39 skeletons), which is a similarity decision.
test('rat (reported, not patched): a homoglyph copy fills a second template field', { todo: 'needs a confusables (TR39 skeleton) rule for look-alike copies' }, () => {
  const lookAlike = PASTE.replace('great', 'greаt');
  assert.ok(completeness(base([PASTE, lookAlike, '', '', '', ''])).coreMissing.includes('Scope and activities performed'), 'a Cyrillic a made the paste count as the contribution');
});
