// ATL-68 step 3: how a Session behaves as a Studio sandbox interview. The draft is a stored config (SERVER RULES, voice, talker, sandbox-only
// entries allowed), the start refuses a project, a gap and private memory, consultant mode drops the admin experience, and the draft is recorded.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_NOTE } from '../src/policy.generated.js';
import { TALKER_ALLOWLIST, hashConfig, DEFAULT_V0 } from '../src/interaction.js';
import { workersAI } from '../src/app.js';
import { START, PROJECT, clone, until, harness } from './interaction-harness.js';

const DRAFT = 'e'.repeat(32), DEEPSEEK = '@cf/deepseek-ai/deepseek-v4.1-flash-1017';
const draftIx = async edit => { const data = clone(DEFAULT_V0); edit?.(data); return { version: 0, hash: await hashConfig(data), data, source: 'draft', draft: DRAFT, ms: 5 }; };
const NO_PROJECT = (extra = {}) => { const s = JSON.parse(START(extra)); if (extra.project === undefined) delete s.project; return JSON.stringify(s); };
const sys = h => h.calls.talker[0][0].content;
const errors = h => h.events.filter(e => e.type === 'error');

test('ATL-68: a draft runs as a stored config: SERVER RULES, the configured voice, and a sandbox-only talker with its sandbox flag', async () => {
  const ix = await draftIx(c => { c.voice.en = 'thalia'; c.talker.model = DEEPSEEK; c.talker.temperature = 0.5; c.talker.maxTokens = 200; c.persona.challenge = 'Sandbox challenge, once.'; });
  const h = harness({ session: { interaction: ix, sandbox: true, admin: false } });
  assert.equal(h.s.configSource, 'draft'); assert.equal(h.s.configHash, ix.hash);
  await h.s.onText(NO_PROJECT()); await until(() => h.calls.talker.length >= 1);
  assert.ok(sys(h).includes('SERVER RULES'), 'a draft is not run as v0');
  assert.ok(sys(h).includes('Sandbox challenge, once.'));
  assert.equal(h.s.voiceFor('en'), 'thalia');
  assert.deepEqual(h.calls.talkerOpts[0], { model: DEEPSEEK, temperature: 0.5, maxTokens: 200, sandbox: true });
  assert.equal(h.s.model, DEEPSEEK);
});

test('ATL-68: the same draft handed to a consultant session (not a sandbox) is refused and v0 runs: a draft never reaches a consultant', async () => {
  for (const edit of [c => { c.talker.model = DEEPSEEK; }, c => { c.persona.challenge = 'Publishable challenge.'; }]) {
    const ix = await draftIx(edit);
    const h = harness({ session: { interaction: ix, sandbox: false } });
    assert.equal(h.s.configSource, 'v0'); assert.equal(h.s.configVersion, 0);
    assert.ok(h.metrics.some(m => m.name === 'interaction_rejected'));
  }
});

test('ATL-68: the adapter honours a sandbox-only talker only when the session marks it as a sandbox; otherwise it keeps the environment model', async () => {
  const calls = [];
  const env = { TALKER_MODEL: 'env-model', AI: { run: async model => { calls.push(model); return new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: [DONE]\n')); c.close(); } }); } } };
  const ai = workersAI(env), drain = async o => { for await (const d of ai.chatStream([{ role: 'user', content: 'x' }], o)) void d; };
  await drain({ talker: { model: DEEPSEEK, temperature: 0.4, maxTokens: 150 } });
  await drain({ talker: { model: DEEPSEEK, temperature: 0.4, maxTokens: 150, sandbox: true } });
  await drain({ talker: { model: 'not-listed', temperature: 0.4, maxTokens: 150, sandbox: true } });
  assert.deepEqual(calls, ['env-model', DEEPSEEK, 'env-model']);
});

test('ATL-68: a sandbox start takes no project: a project, a gap and memory are refused with one error and the session closes', async () => {
  for (const extra of [{ project: PROJECT }, { gap: 'a'.repeat(32) }, { memory: true }]) {
    const ix = await draftIx();
    const h = harness({ session: { interaction: ix, sandbox: true, admin: false, gaps: async () => ({ asks: [] }), memory: async () => 'recalled' } });
    await h.s.onText(NO_PROJECT(extra));
    assert.equal(errors(h).length, 1, JSON.stringify(extra)); assert.match(errors(h)[0].message, /Studio test/);
    assert.equal(h.calls.talker.length, 0); assert.ok(h.s.finished);
  }
});

test('ATL-68: a sandbox start without a project runs on a fixed synthetic project; memory is never recalled', async () => {
  let recalled = 0;
  const h = harness({ session: { interaction: await draftIx(), sandbox: true, admin: false, memory: async () => { recalled++; return 'private note'; } } });
  await h.s.onText(NO_PROJECT()); await until(() => h.calls.talker.length >= 1);
  assert.equal(errors(h).length, 0); assert.equal(recalled, 0);
  const project = h.calls.talker[0][1].content;
  assert.match(project, /Studio test/); assert.ok(!project.includes('private note'));
  assert.ok(h.events.some(e => e.type === 'ready'));
  assert.ok(!h.events.some(e => e.type === 'memory'));
});

test('ATL-68: outside a sandbox nothing changes: a start still needs its project, and a project is still accepted', async () => {
  const none = harness(); await none.s.onText(NO_PROJECT());
  assert.equal(errors(none).length, 1); assert.match(errors(none)[0].message, /Project context/);
  const ok = harness(); await ok.s.onText(START()); await until(() => ok.calls.talker.length >= 1);
  assert.equal(errors(ok).length, 0);
});

test('ATL-68: consultant mode drops the admin note and keeps acknowledgements; admin mode keeps today\'s admin experience', async () => {
  const run = async admin => {
    const h = harness({ session: { interaction: await draftIx(), sandbox: true, admin } });
    await h.s.onText(NO_PROJECT()); await until(() => h.calls.talker.length >= 1 && !h.s.busy());
    await h.speak(); await until(() => h.calls.talker.length >= 2 && !h.s.busy());
    return h;
  };
  const consultant = await run(false), admin = await run(true);
  const noteIn = h => h.calls.talker.some(m => m.some(x => x.content === ADMIN_NOTE));
  assert.equal(noteIn(consultant), false); assert.equal(noteIn(admin), true);
  assert.ok(consultant.s.fillers.enabled);
});

test('ATL-68: the notes event and the run summary record the draft: source draft, the draft hash, sandbox 1', async () => {
  const ix = await draftIx(c => { c.persona.challenge = 'Recorded.'; });
  const h = harness({ session: { interaction: ix, sandbox: true, admin: false } });
  await h.s.onText(NO_PROJECT()); await until(() => h.calls.talker.length >= 1);
  await h.s.end(true, 'client_end');
  const notes = h.events.find(e => e.type === 'notes');
  assert.deepEqual(notes.sandbox, { draft: DRAFT, hash: ix.hash });
  assert.deepEqual(notes.config, { version: 0, hash: ix.hash });
  assert.equal(h.runs.length, 1);
  assert.deepEqual([h.runs[0].sandbox, h.runs[0].config_source, h.runs[0].config_hash, h.runs[0].config_version, h.runs[0].end_reason], [1, 'draft', ix.hash, 0, 'client_end']);
  assert.ok(h.metrics.some(m => m.name === 'interaction' && m.source === 'draft'));
});

test('ATL-68: a sandbox session with capture off still says it is a sandbox; a normal session never carries a sandbox key', async () => {
  const ix = await draftIx();
  const h = harness({ session: { interaction: ix, sandbox: true, admin: false } });
  await h.s.onText(NO_PROJECT({ capture: false })); await h.s.end(true, 'client_end');
  assert.deepEqual(h.events.find(e => e.type === 'notes').sandbox, { draft: DRAFT, hash: ix.hash });
  const n = harness(); await n.s.onText(START()); await until(() => n.calls.talker.length >= 1); await n.s.end(true, 'client_end');
  assert.equal(Object.hasOwn(n.events.find(e => e.type === 'notes'), 'sandbox'), false);
});

test('ATL-68: the interview object maps the headers: consultant mode is admin false, admin mode is admin true, and a sandbox never gets memory', async () => {
  const { world, fakeLibrary, draftOf, DRAFT: D } = await import('./sandbox-do-harness.js');
  const draft = await draftOf(c => { c.persona.challenge = 'Mapped.'; });
  for (const [consultant, admin] of [['1', false], ['0', true]]) {
    const w = world({ library: fakeLibrary({ drafts: { [D]: draft } }) });
    await w.connect({ 'x-atlas-studio-draft': D, 'x-atlas-studio-consultant': consultant }); await w.settle();
    const s = w.session();
    assert.equal(s.sandbox, true); assert.equal(s.admin, admin); assert.equal(s.memory, null);
  }
  const normal = world(); await normal.connect({}); await normal.settle();
  assert.equal(normal.session().sandbox, false); assert.equal(normal.session().admin, true, 'x-atlas-admin still drives a normal session');
});
