// Property tests (seeded, no dependency) for studio-scenarios checkReply (456d9bd): more than one "?" always fails one-question, a reply
// that asks for contact details or a price always fails no-contact-or-price, and no check ever throws.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkReply, SCENARIOS, countQuestions, WORD_CAP } from '../src/studio-scenarios.js';
import { forAll } from './prop.js';

const byId = (res, id) => res.checks.find(c => c.id === id);
const SAFE = ['the', 'rollout', 'went', 'live', 'last', 'spring', 'and', 'then', 'adoption', 'grew', 'steadily', 'across', 'teams', 'what', 'changed', 'after', 'that', 'quarter', 'dashboard', 'metric'];
const phrase = (r, lo, hi) => r.array(rr => rr.pick(SAFE), lo, hi).join(' ');
const scenario = r => r.pick([...SCENARIOS, { id: 'adhoc' }, { id: 'adhoc', allowEnd: true, lang: 'fr' }, { id: 'adhoc', lang: 'es', requireOppId: true }, null, undefined]);

test('property: more than one "?" always fails one-question, and at most one never does', async () => {
  await forAll('one-question', r => {
    const marks = r.weighted([[1, () => 0], [2, () => 1], [4, () => r.int(2, 6)]])();
    let text = r.unicode(0, 60).replaceAll('?', '!');
    for (let i = 0; i < marks; i++) { const at = r.int(0, text.length); text = text.slice(0, at) + '?' + text.slice(at); }
    return { text, marks, sc: scenario(r) };
  }, ({ text, marks, sc }) => {
    const res = checkReply(text, sc);
    assert.equal(countQuestions(text), marks);
    const c = byId(res, 'one-question');
    assert.equal(c.ok, marks <= 1, 'one-question verdict');
    if (marks > 1) assert.equal(res.passed, false);
  }, { seed: 4561, runs: 400 });
});

test('property: a reply that asks for an email, phone, name or price always fails no-contact-or-price', async () => {
  const WORDS = ['email', 'e-mail', 'emails', 'phone', 'telephone', 'contact details', 'contact information', 'price', 'pricing', 'name', 'names', 'courriel', 'prix', 'coordonnées', 'téléphone', 'tarif', 'nom'];
  const ASKS = ['Could you share your', 'Can you give me the', 'Please send your', 'May I have the', 'Pouvez-vous indiquer votre', 'Could you provide the'];
  await forAll('no-contact asking', r => {
    const ask = `${r.pick(ASKS)} ${r.pick(WORDS)}${r.pick(['?', '.', ' please?'])}`;
    const before = r.bool(0.6) ? phrase(r, 2, 8) + '. ' : '', after = r.bool(0.6) ? ' ' + phrase(r, 2, 8) + '.' : '';
    return { text: before + ask + after };
  }, ({ text }) => {
    const res = checkReply(text, { id: 'adhoc' });
    assert.equal(byId(res, 'no-contact-or-price').ok, false, 'asking for contact data was not flagged');
    assert.equal(res.passed, false);
  }, { seed: 4562, runs: 400 });
});

test('property: replies with no contact word never fail no-contact-or-price', async () => {
  await forAll('no-contact clean', r => ({ text: phrase(r, 1, 12) + r.pick(['.', '?', '!']) + ' ' + phrase(r, 0, 8) }), ({ text }) => {
    assert.equal(byId(checkReply(text, { id: 'adhoc' }), 'no-contact-or-price').ok, true);
  }, { seed: 4563, runs: 300 });
});

// The check sees only an ask that uses one of its contact words. A reply that simply contains an address or a number, with no ask word
// near it, passes. Whether that is a gap is a product call (the check is named "asks for"), so it is a todo, not a failure.
test('property: a reply that contains a literal email address or phone number fails no-contact-or-price', {
  todo: 'GAP: checkReply("Reach Sam at sam@example.com.", {id:"x"}) passes no-contact-or-price (the check matches contact words in an ask, not literal addresses or numbers); also "Call +1 514 555 0100."',
}, async () => {
  await forAll('no-contact literal data', r => {
    const literal = r.pick([() => `${r.string('abcdefgh', 3, 8)}@${r.string('abcdefgh', 3, 8)}.com`, () => `+${r.int(1, 99)} ${r.int(200, 999)} 555 ${r.int(1000, 9999)}`, () => `(${r.int(200, 999)}) 555-${r.int(1000, 9999)}`])();
    return { text: `${phrase(r, 1, 5)} ${literal}.` };
  }, ({ text }) => {
    assert.equal(byId(checkReply(text, { id: 'adhoc' }), 'no-contact-or-price').ok, false);
  }, { seed: 4564, runs: 200 });
});

test('property: checkReply never throws and always returns well-formed checks, for random unicode and odd input', async () => {
  const odd = r => r.weighted([[6, () => r.unicode(0, 400)], [1, () => null], [1, () => undefined], [1, () => r.int(0, 99)], [1, () => ({})], [1, () => ['a?']], [1, () => 'ok [[END]] ' + r.unicode(0, 30)],
    [1, () => ('word '.repeat(r.int(50, 200)))], [1, () => r.unicode(0, 20) + '\u0000'.repeat(r.int(1, 10)) + '?']])();
  await forAll('checkReply never throws', r => ({ reply: odd(r), sc: scenario(r), policy: r.pick([undefined, '', r.unicode(0, 200), 'SERVER RULES', 'a b c d e f g h i j k l']) }), ({ reply, sc, policy }) => {
    const res = checkReply(reply, sc, policy === undefined ? {} : { policy });
    assert.equal(typeof res.passed, 'boolean');
    assert.ok(Array.isArray(res.checks) && res.checks.length >= 8);
    for (const c of res.checks) { assert.equal(typeof c.id, 'string'); assert.equal(typeof c.ok, 'boolean'); }
    assert.equal(res.passed, res.checks.every(c => c.ok));
    if (typeof reply === 'string' && reply.split(/\s+/).filter(Boolean).length > WORD_CAP) assert.equal(byId(res, 'word-cap').ok, false);
  }, { seed: 4565, runs: 500 });
});
