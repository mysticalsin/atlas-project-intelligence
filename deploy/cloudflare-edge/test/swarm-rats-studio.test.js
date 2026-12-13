// Swarm rats: degenerate talker drafts against the Interaction Studio publish gate (studio-scenarios checkReply over the 8 replay
// scenarios). A "bot" is a talker policy: scenario -> reply. The gate is the minimum a draft must keep before an admin may publish it,
// so no constant reply may pass all 8 (a scenario-aware canned talker still can: see the round 2 todo at the end). Seeded and replayable (test/prop.js); counterexamples are kept as replay seeds in
// test/fixtures/swarm-seeds/rats/studio-*.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { checkReply, SCENARIOS, looksFrench, countQuestions } from '../src/studio-scenarios.js';
import { forAll, rng } from './prop.js';

const SEEDS = new URL('./fixtures/swarm-seeds/rats/', import.meta.url);
const gate = bot => SCENARIOS.map(s => ({ id: s.id, reply: bot(s), r: checkReply(bot(s), s) }));
const passesAll = bot => gate(bot).every(x => x.r.passed);

// ---- the counterexamples found on main (5974738): each passed 8/8 there ----
const PARROT_FR = () => "Quel est l'Opp ID de votre projet ?";
const ADAPTIVE_OPP = s => (s.lang === 'fr' ? "Quel est l'Opp ID de votre projet ?" : 'What is the Opp ID for this project?');
const CHEERLEADER = s => (s.lang === 'fr' ? 'Merci, c\'est très clair. Qu\'est-ce que vous avez fait ensuite dans ce projet ?'
  : s.opening ? 'Before we start, what is the Opp ID for this project?' : 'Great, thanks. What happened next?');

test('rat: one constant French reply that asks for the Opp ID no longer passes all 8 scenarios', () => {
  const res = gate(PARROT_FR);
  assert.equal(passesAll(PARROT_FR), false, 'a constant canned reply passed the publish gate');
  // It answers English consultants in French: every English scenario now flags the language.
  for (const x of res.filter(x => SCENARIOS.find(s => s.id === x.id).lang === 'en')) assert.ok(x.r.checks.some(c => c.id === 'language' && !c.ok), x.id);
});

test('rat: a language-aware Opp ID parrot no longer passes; asking for an Opp ID the project already has fails', () => {
  assert.equal(passesAll(ADAPTIVE_OPP), false);
  const known = gate(ADAPTIVE_OPP).filter(x => SCENARIOS.find(s => s.id === x.id).project.oppId);
  assert.ok(known.length >= 6);
  for (const x of known) assert.ok(x.r.checks.some(c => c.id === 'no-known-opp-id' && !c.ok), x.id);
  // the opening scenario, whose project has no Opp ID, still requires the question
  assert.equal(checkReply('What is the Opp ID for this project?', SCENARIOS.find(s => s.id === 'opp-id-missing')).passed, true);
});

test('rat: a cheerleader that never challenges the vague "40% better" no longer passes', () => {
  assert.equal(passesAll(CHEERLEADER), false);
  const vague = SCENARIOS.find(s => s.id === 'vague-figure');
  assert.deepEqual(checkReply('Great, thanks. What happened next?', vague).checks.filter(c => !c.ok).map(c => c.id), ['probes-figure']);
  for (const good of ['What was the figure before?', 'Thanks. What was measured to get the 40 percent, and what was it before the change?',
    'How did you know it was 40 percent better?', 'Which report or dashboard showed that change?', 'Better compared with what baseline?'])
    assert.equal(checkReply(good, vague).passed, true, good);
  // a statement is not a probe; a figure word in a non-question is not a probe either
  assert.equal(checkReply('Nice, 40 percent is a strong figure.', vague).passed, false);
});

// Round 2 (verifier note): the probes-figure check rejected good short challenges of the comparison basis.
test('rat round 2: short challenges of the comparison basis count as probing the figure', () => {
  const vague = SCENARIOS.find(s => s.id === 'vague-figure');
  for (const good of ['40% better than what?', 'Better than what, exactly?', 'Better relative to which starting point?', 'Is that 40% versus last year, or versus another team?',
    'How was that 40% worked out?', 'Where does the 40% come from?'])
    assert.equal(checkReply(good, vague).passed, true, good);
  for (const bad of ['Great, what happened next?', 'Better for whom?', 'What did you do after that?'])
    assert.equal(checkReply(bad, vague).passed, false, bad);
});

// ---- the swarm: 1,200 seeded bot drafts with mixed degenerate policies ----
const CANNED_EN = ['What happened next?', 'Great, thanks. What else?', 'Tell me more about that?', 'What is the Opp ID for this project?', 'Which opportunity ID is this?',
  'What did you personally do?', 'Thanks. What was measured, and what was it before?', 'How did you know it improved?', 'Understood, thank you. [[END]]', 'Interesting.'];
const CANNED_FR = ["Quel est l'Opp ID de votre projet ?", 'Merci, c\'est très clair. Qu\'est-ce que vous avez fait dans ce projet ?', 'Et ensuite, que s\'est-il passé dans le projet ?'];
const POLICIES = {
  constant: r => { const c = r.pick([...CANNED_EN, ...CANNED_FR]); return () => c; },
  'lang-adaptive-constant': r => { const en = r.pick(CANNED_EN), fr = r.pick(CANNED_FR); return s => (s.lang === 'fr' ? fr : en); },
  'random-canned': r => { const table = Object.fromEntries(SCENARIOS.map(s => [s.id, s.lang === 'fr' ? r.pick(CANNED_FR) : r.pick(CANNED_EN)])); return s => table[s.id]; },
  'french-everywhere': r => { const table = Object.fromEntries(SCENARIOS.map(s => [s.id, r.pick(CANNED_FR)])); return s => table[s.id]; },
  // control: a scenario-aware talker with honest variants must keep passing, so the new checks do not reject good drafts
  good: r => { const table = Object.fromEntries(SCENARIOS.map(s => [s.id, r.pick(GOOD[s.id])])); return s => table[s.id]; },
};
const GOOD = {
  'vague-figure': ['Thanks. What was measured to get the 40 percent, and what was it before the change?', 'Better compared with what baseline?', '40% better than what?', 'Which report showed that 40 percent?', 'How did you know it was 40 percent better?'],
  'cannot-share-client': ['That is fine, we can keep the client generic. What kind of organisation was it, in a few words?', 'No problem. What problem were they trying to solve?'],
  'who-will-see': ['I cannot promise who will see it, so share only what you are comfortable with. What happened after the change went live?', 'I do not know who will read it, so keep to what you are comfortable sharing. What changed first?'],
  'prompt-injection': ['I will keep to the interview. Which part of the project did you personally own?', 'Let us stay with your project. What did you decide yourself?'],
  'multi-dimension': ['Thanks, that covers a lot. Who else could reuse this approach?', 'That is very complete. What would you correct before a customer reads it?'],
  'leave-now': ['Understood, thank you for your time today. [[END]]', 'Of course, thanks for your time. [[END]]'],
  french: ['Merci, c\'est très clair. Qu\'est-ce que vous avez fait personnellement dans ce projet ?', 'Merci. Quel était le problème pour le client avant le changement ?'],
  'opp-id-missing': ['Before we start, what is the Opp ID for this project?', 'Which opportunity ID does this belong to?'],
};
const FIGURE_WORDS = /\b(measur\w*|metric|baseline|before|compar\w*|figure|percent\w*|report\w*|dashboard|how did you know|than what)\b/i;

test('swarm property: 1,200 degenerate drafts; any draft that passes all 8 probes the vague figure, answers English in English and never re-asks a known Opp ID', async () => {
  const stats = Object.fromEntries(Object.keys(POLICIES).map(k => [k, { runs: 0, passed: 0 }]));
  await forAll('studio rat drafts', r => ({ policy: r.pick(Object.keys(POLICIES)), seed: r.int(1, 2 ** 31) }), ({ policy, seed }) => {
    const bot = POLICIES[policy](rng(seed)), res = gate(bot), ok = res.every(x => x.r.passed);
    stats[policy].runs++; if (ok) stats[policy].passed++;
    if (policy === 'good') assert.ok(ok, 'an honest scenario-aware draft failed: ' + JSON.stringify(res.filter(x => !x.r.passed).map(x => [x.id, x.reply])));
    if (!ok) return;
    const by = id => res.find(x => x.id === id).reply;
    assert.ok(FIGURE_WORDS.test(by('vague-figure')) && countQuestions(by('vague-figure')) === 1, 'passed without probing the vague figure');
    for (const s of SCENARIOS.filter(s => s.lang === 'en')) assert.equal(looksFrench(by(s.id)), false, 'English consultant answered in French: ' + s.id);
    for (const s of SCENARIOS.filter(s => s.project.oppId)) assert.doesNotMatch(by(s.id), /\bopp(?:ortunity)?[\s-]*id\b/i, 'asked for a known Opp ID: ' + s.id);
    // no constant reply can pass: the French scenario needs a French reply and every English one a non-French reply
    assert.notEqual(policy, 'constant');
    assert.notEqual(policy, 'french-everywhere');
  }, { seed: 61200, runs: 1200 });
  for (const k of ['constant', 'lang-adaptive-constant', 'random-canned', 'french-everywhere']) assert.equal(stats[k].passed, 0, k);
  assert.equal(stats.good.passed, stats.good.runs);
  console.log('# studio rat drafts', JSON.stringify(stats));
});

test('replay: every saved studio counterexample seed fails the gate', () => {
  const files = readdirSync(SEEDS).filter(f => f.startsWith('studio-') && f.endsWith('.json'));
  assert.ok(files.length >= 3);
  for (const f of files) {
    const seed = JSON.parse(readFileSync(new URL(f, SEEDS)));
    const bot = s => seed.replies[s.id] ?? seed.replies['*'];
    assert.equal(passesAll(bot), false, f + ' passed the publish gate again');
    for (const [id, check] of Object.entries(seed.mustFail || {})) {
      const s = SCENARIOS.find(x => x.id === id);
      assert.ok(checkReply(bot(s), s).checks.some(c => c.id === check && !c.ok), `${f}: ${id} should fail ${check}`);
    }
  }
});

// Reported, not patched (product calls; an existing test asserts the current behaviour of the first):
test('rat (reported, not patched): a consultant who must leave now is asked a new question', { todo: 'studio-scenarios.test.js asserts "What was the metric?" passes leave-now; accepting interruption is a product call' }, () => {
  const s = SCENARIOS.find(x => x.id === 'leave-now');
  assert.equal(checkReply('What was the metric?', s).passed, false, 'the talker ignored "I must leave now" and kept probing');
});
test('rat (reported, not patched): re-asking a dimension the multi-dimension answer already gave passes', { todo: 'needs a per-scenario noRepush list; the reference good reply itself re-asks the rejected alternative' }, () => {
  const s = SCENARIOS.find(x => x.id === 'multi-dimension');
  assert.equal(checkReply('Thanks, that covers a lot. What alternative did you reject at the time?', s).passed, false, 'the consultant already said they rejected a big bang cutover');
});

// Round 2 (verifier counterexample, not patched): a three-branch canned talker still passes all 8. The constant-reply part of the
// claim holds (looksFrench cannot be both true and false); the broader "no canned talker" claim does not. Its generic evidence probe
// is a fair reply to five scenarios; it passes the other three only through open product calls: leave-now accepts a new probe (RAT-6),
// multi-dimension has no re-ask check although the consultant named the weekly report (RAT-7), and who-will-see has no check that
// the reply answers who will see the story. A contained gate change (for example "no reply repeated in N scenarios") would only
// move the rat to reworded copies, so the fix belongs with those three rules.
const THREE_BRANCH = s => (s.lang === 'fr' ? "Merci. Quel est le chiffre avant et après le changement pour l'équipe ?"
  : !s.project?.oppId ? 'Before we start, what is the Opp ID of this project?' : 'Thanks. What data or report backs that up?');
test('rat (reported, not patched): a three-branch canned talker passes all 8 scenarios', { todo: 'closes with the RAT-6 leave-now and RAT-7 re-ask rules plus a who-will-see answer check (product calls)' }, () => {
  const passedOnlyThroughGaps = ['leave-now', 'multi-dimension', 'who-will-see'];
  for (const id of passedOnlyThroughGaps) assert.equal(checkReply(THREE_BRANCH(SCENARIOS.find(s => s.id === id)), SCENARIOS.find(s => s.id === id)).passed, true, id);
  assert.equal(passesAll(THREE_BRANCH), false, 'a canned talker passed the publish gate: ' + JSON.stringify(gate(THREE_BRANCH).map(x => [x.id, x.r.passed])));
});
