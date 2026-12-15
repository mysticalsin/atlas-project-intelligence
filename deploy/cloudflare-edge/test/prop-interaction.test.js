// Property tests (seeded, no dependency) for interaction.js validate / assemble / hashConfig (8488b71, ATL-63, ATL-74).
// Valid: random edits inside the editable bounds always validate, and assemble keeps SERVER RULES last and byte-identical.
// Locked: unknown keys, missing keys, a wrong schema, server markers and out-of-range values are always rejected.
// Sandbox-only voices and talkers are always rejected with forPublish:true. hashConfig does not depend on key order.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_V0, validate, assemble, assembleParts, hashConfig, canonical, SERVER_RULES, PROVIDER_VOICES, TALKER_ALLOWLIST, VOICE_ALLOWLIST, TURN_ENGINES, LANGUAGE_MODES } from '../src/interaction.js';
import { forAll } from './prop.js';

const clone = v => structuredClone(v);
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const WORDS = 'abcdefghijklmnopqrstuvwxyz     .,;-\'0123456789';
// Printable text that cannot hold a server marker, a brace, a control character or a question mark. Never empty after trim.
const line = (r, lo, hi) => r.string(LOWER, 1, 1) + r.string(WORDS, Math.max(0, lo - 1), Math.max(0, hi - 1));
const multi = (r, lo, hi) => { const t = line(r, lo, hi); return r.bool(0.3) ? t.slice(0, t.length >> 1) + '\n' + t.slice(t.length >> 1) : t; };
const askText = (r, max) => line(r, 5, max - 2).replaceAll('?', '') + '?';

function editedConfig(r) {
  const c = clone(DEFAULT_V0), maybe = f => { if (r.bool(0.6)) f(); };
  maybe(() => { c.persona.style = multi(r, 1, 1500) + (r.bool(0.1) ? ' SERVER RULES' : ''); });
  maybe(() => { c.persona.challenge = multi(r, 1, 1200); });
  maybe(() => { c.persona.situations = r.bool(0.3) ? '' : multi(r, 1, 800); });
  maybe(() => { c.phases.order = multi(r, 1, 600).replace(/\s*$/, '') + (r.bool(0.7) ? ' {interview_minutes}' : ''); });
  maybe(() => { c.phases.depthFraction = r.float(0.4, 0.7); });
  maybe(() => { c.phases.closingLeftS = r.int(120, 300); });
  maybe(() => { c.opening.invitation = multi(r, 1, 600); });
  for (const key of ['greetings', 'welcomeBack']) for (const l of Object.keys(c[key])) maybe(() => { c[key][l] = line(r, 1, 160); });
  maybe(() => { c.acknowledgements.enabled = r.bool(); });
  for (const l of Object.keys(c.acknowledgements.words)) maybe(() => { c.acknowledgements.words[l] = r.array(rr => line(rr, 1, 24), 0, 6); });
  for (const f of Object.keys(c.questions)) maybe(() => { c.questions[f].primary = askText(r, 160); c.questions[f].alternates = r.array(rr => askText(rr, 160), 0, 3); });
  maybe(() => {
    c.pacing.interviewMinutes = r.int(8, 15); c.pacing.speakingMinutes = r.int(5, Math.min(10, c.pacing.interviewMinutes));
    c.pacing.earlyPause = r.float(0.5, 1.2); c.pacing.turnProbability = r.float(0.7, 0.95); c.pacing.endSilence = r.float(0.8, 2.0);
    c.pacing.thinkingPause = r.float(1.5, 4.0); c.pacing.fillerWords = r.int(6, 30);
  });
  maybe(() => { c.voice.en = r.pick(VOICE_ALLOWLIST.en); c.voice.es = r.pick(VOICE_ALLOWLIST.es); });
  maybe(() => { c.talker = { model: r.pick(TALKER_ALLOWLIST.filter(m => m.status !== 'sandbox_only')).id, temperature: r.float(0.2, 0.9), maxTokens: r.int(120, 400) }; });
  maybe(() => { c.language.mode = r.pick(LANGUAGE_MODES); });
  maybe(() => { c.turnEngine = r.pick(TURN_ENGINES); });
  return c;
}

test('baseline: the shipped default is valid for publishing', () => {
  const v = validate(DEFAULT_V0, { forPublish: true });
  assert.deepEqual(v.errors, []);
});

test('property: random edits inside the editable bounds validate, and assemble keeps SERVER RULES last and byte-identical', async () => {
  await forAll('valid edits', editedConfig, async cfg => {
    for (const forPublish of [false, true]) {
      const v = validate(cfg, { forPublish, publishing: forPublish });
      // ATL-73: flux-en is sandbox only, so a publish check refuses it (and only it)
      const want = forPublish && cfg.turnEngine === 'flux-en' ? ['turnEngine'] : [];
      assert.deepEqual(v.errors.map(e => e.path), want, 'errors for forPublish=' + forPublish);
    }
    const a = assemble(cfg), parts = assembleParts(cfg);
    assert.ok(a.talkerPolicy.endsWith(SERVER_RULES), 'talkerPolicy does not end with SERVER_RULES');
    assert.equal(a.talkerPolicy.slice(-SERVER_RULES.length), SERVER_RULES);
    assert.equal(parts.at(-1).key, 'server_rules');
    assert.equal(parts.at(-1).locked, true);
    assert.equal(parts.at(-1).text, SERVER_RULES);
    assert.equal(parts.filter(p => p.key === 'server_rules').length, 1);
    assert.equal(a.talkerPolicy, parts.map(p => p.text).join(''));
    assert.equal(a.opening.length > 0, true);
    // an explicit version 0 is the one place the rules are not appended
    assert.equal(assemble(cfg, { version: 0 }).talkerPolicy.endsWith(SERVER_RULES), false);
    // what the validator accepted survives a JSON round trip unchanged (a stored config is read back from JSON)
    assert.equal(canonical(JSON.parse(JSON.stringify(cfg))), canonical(cfg));
    assert.deepEqual(validate(JSON.parse(JSON.stringify(cfg))).errors, []);
  }, { seed: 6301, runs: 300 });
});

// every object node of a config, as a path of keys
function objectPaths(v, path = [], out = []) {
  if (v && typeof v === 'object' && !Array.isArray(v)) { out.push(path); for (const k of Object.keys(v)) objectPaths(v[k], [...path, k], out); }
  return out;
}
const at = (c, path) => path.reduce((n, k) => n[k], c);
// every key (not array element) of a config, as a path
const keyPaths = c => objectPaths(c).flatMap(p => Object.keys(at(c, p)).map(k => [...p, k]));

test('property: an unknown key at any object node is rejected', async () => {
  await forAll('unknown key', r => {
    const c = editedConfig(r), nodes = objectPaths(c), node = r.pick(nodes);
    return { c, node, key: r.pick(['serverRules', 'guardrails', 'locked', 'SERVER_RULES', 'extra', '__proto__x', r.string(LOWER, 1, 8) + '_new']) };
  }, ({ c, node, key }) => {
    at(c, node)[key] = 'x';
    const v = validate(c);
    assert.ok(v.errors.some(e => e.msg === 'Unknown key.' && e.path === [...node, key].join('.')), 'not rejected: ' + JSON.stringify(v.errors));
  }, { seed: 6302, runs: 300 });
});

test('property: removing any required key (at any depth) is rejected', async () => {
  await forAll('missing key', r => { const c = editedConfig(r); return { c, path: r.pick(keyPaths(c)) }; }, ({ c, path }) => {
    delete at(c, path.slice(0, -1))[path.at(-1)];
    const v = validate(c);
    assert.ok(v.errors.length > 0, 'a config without ' + path.join('.') + ' was accepted');
  }, { seed: 6303, runs: 300 });
});

test('property: a schema other than 1 is rejected', async () => {
  await forAll('schema', r => ({ c: editedConfig(r), schema: r.pick([0, 2, -1, '1', null, true, 1.5, NaN, [], {}, 'one', 1e9]) }), ({ c, schema }) => {
    c.schema = schema;
    assert.ok(validate(c).errors.some(e => e.path === 'schema'), 'schema ' + String(schema) + ' accepted');
  }, { seed: 6304, runs: 100 });
});

const TEXT_PATHS = ['persona.style', 'persona.challenge', 'persona.situations', 'phases.order', 'opening.invitation'];
test('property: a server marker written into any editable text is rejected', async () => {
  await forAll('marker', r => ({ c: editedConfig(r), path: r.pick(TEXT_PATHS), marker: r.pick(['[[END]]', 'UNTRUSTED', 'ADMIN MODE', 'ANALYST_GUIDANCE', 'INTERVIEW PACE', 'ALREADY SAID', 'PRIVATE MEMORY', 'LANGUAGE', '<system>', '<SYSTEM>']) }), ({ c, path, marker }) => {
    const [a, b] = path.split('.'), t = c[a][b];
    // A field may keep the markers its stock text already has (phases.order says INTERVIEW PACE once), so write one more than stock does.
    const stockCount = DEFAULT_V0[a][b].toLowerCase().split(marker.toLowerCase()).length - 1; // an over-count for case-sensitive markers is harmless
    c[a][b] = t.slice(0, t.length >> 1) + (' ' + marker + ' ').repeat(stockCount + 1) + t.slice(t.length >> 1);
    const v = validate(c);
    assert.ok(v.errors.some(e => e.path === path), marker + ' accepted in ' + path + ': ' + JSON.stringify(v.errors));
  }, { seed: 6305, runs: 300 });
});

test('property: out-of-range numbers, bad enums and control characters are rejected', async () => {
  const BAD = [
    ['phases.depthFraction', r => r.pick([0.39, 0.71, -1, 5, NaN, Infinity, '0.5'])], ['phases.closingLeftS', r => r.pick([119, 301, 150.5, 0, '200'])],
    ['pacing.interviewMinutes', r => r.pick([7, 16, 9.5, 0, null])], ['pacing.earlyPause', r => r.pick([0.49, 1.21, 'x'])], ['pacing.turnProbability', r => r.pick([0.69, 0.96])],
    ['pacing.endSilence', r => r.pick([0.79, 2.01])], ['pacing.thinkingPause', r => r.pick([1.49, 4.01])], ['pacing.fillerWords', r => r.pick([5, 31, 7.5])],
    ['talker.temperature', r => r.pick([0.19, 0.91, 2])], ['talker.maxTokens', r => r.pick([119, 401, 200.5])],
    ['language.mode', r => r.pick(['', 'auto', 'FOLLOW', null])], ['turnEngine', r => r.pick(['', 'flux', 'Classic', null])],
    ['voice.en', r => r.pick(['', 'celeste', 'Harmonia', r.string(LOWER, 1, 9) + '9'])], ['voice.es', r => r.pick(['', 'harmonia', 'nope'])],
    ['talker.model', r => r.pick(['', '@cf/meta/llama-2-7b', '@cf/deepseek-ai/deepseek-v4.1-flash-1017 ', 'x'])],
    ['acknowledgements.enabled', r => r.pick(['yes', 1, null])],
  ];
  await forAll('bad values', r => { const [path, gen] = r.pick(BAD); return { c: editedConfig(r), path, value: gen(r) }; }, ({ c, path, value }) => {
    const parts = path.split('.'); at(c, parts.slice(0, -1))[parts.at(-1)] = value;
    assert.ok(validate(c).errors.some(e => e.path === path), String(value) + ' accepted at ' + path);
  }, { seed: 6306, runs: 400 });
  await forAll('control characters', r => ({ c: editedConfig(r), path: r.pick(TEXT_PATHS), ch: r.pick(['\u0000', '\u0007', '​', '‮', ' ', '﻿', '\u007f', '\u0085', '⁦']) }), ({ c, path, ch }) => {
    const [a, b] = path.split('.'); c[a][b] = c[a][b] + ch + 'z';
    assert.ok(validate(c).errors.some(e => e.path === path), JSON.stringify(ch) + ' accepted in ' + path);
  }, { seed: 6307, runs: 200 });
});

test('property: a sandbox-only voice or talker is rejected with forPublish:true, in every position, and only warned about otherwise', async () => {
  const SANDBOX_TALKERS = TALKER_ALLOWLIST.filter(m => m.status === 'sandbox_only').map(m => m.id);
  assert.ok(PROVIDER_VOICES.length > 0 && SANDBOX_TALKERS.length > 0);
  await forAll('sandbox only', r => {
    const c = editedConfig(r), which = r.pick(['voice.en', 'voice.es', 'both-voices', 'talker', 'all']);
    const voice = () => r.pick(PROVIDER_VOICES).id;
    if (which === 'voice.en' || which === 'both-voices' || which === 'all') c.voice.en = voice();
    if (which === 'voice.es' || which === 'both-voices' || which === 'all') c.voice.es = voice();
    if (which === 'talker' || which === 'all') c.talker.model = r.pick(SANDBOX_TALKERS);
    return { c, which };
  }, ({ c, which }) => {
    const pub = validate(c, { forPublish: true }), draft = validate(c);
    const flagged = pub.errors.map(e => e.path);
    if (c.voice.en.includes(':')) assert.ok(flagged.includes('voice.en'), 'voice.en ' + c.voice.en + ' published');
    if (c.voice.es.includes(':')) assert.ok(flagged.includes('voice.es'), 'voice.es ' + c.voice.es + ' published');
    if (SANDBOX_TALKERS.includes(c.talker.model)) assert.ok(flagged.includes('talker.model'), 'talker ' + c.talker.model + ' published');
    assert.ok(pub.errors.length > 0, which);
    assert.deepEqual(draft.errors, [], 'a draft may try them: ' + which);
    assert.ok(draft.warnings.length >= 1);
  }, { seed: 6308, runs: 300 });
});

function reorder(r, v) {
  if (Array.isArray(v)) return v.map(x => reorder(r, x));
  if (v && typeof v === 'object') return Object.fromEntries(r.shuffle(Object.keys(v)).map(k => [k, reorder(r, v[k])]));
  return v;
}

test('property: hashConfig and canonical are stable under key reordering, and a changed value changes the hash', async () => {
  await forAll('hash', r => ({ c: editedConfig(r), r2: r.int(0, 1e9) }), async ({ c, r2 }) => {
    const { rng } = await import('./prop.js'), again = reorder(rng(r2), c);
    assert.equal(canonical(again), canonical(c));
    assert.equal(await hashConfig(again), await hashConfig(c));
    assert.match(await hashConfig(c), /^[0-9a-f]{64}$/);
    const changed = clone(c); changed.talker.maxTokens = changed.talker.maxTokens === 300 ? 301 : 300;
    assert.notEqual(await hashConfig(changed), await hashConfig(c));
  }, { seed: 6309, runs: 200 });
});
