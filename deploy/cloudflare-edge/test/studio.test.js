// ATL-65: the Interaction Studio store and admin API on the real Library (node:sqlite). Routes are exercised through
// libraryRoutes, the same dispatch the Durable Object uses, so the role gate, the tenant gate and the audit chain are the real ones.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library, sqlOf } from './hold.js';
import { libraryRoutes } from '../src/library-routes.js';
import { memorySql } from './sqlite.js';
import * as studio from '../src/studio.js';
import * as voiceRuns from '../src/voice-runs.js';
import { DEFAULT_V0, MAX_CONFIG_BYTES, hashConfig, validate, assemble } from '../src/interaction.js';
import { limitRoute } from '../src/ratelimit.js';
import { FakeStorage } from './reconnect-harness.js';
import { ENV, session, ns } from './security-harness.js';

const TENANT = '11111111-1111-4111-8111-111111111111', OTHER = '22222222-2222-4222-8222-222222222222';
const clone = x => JSON.parse(JSON.stringify(x));
const edit = fn => { const c = clone(DEFAULT_V0); fn(c); return c; };
const fresh = () => new Library(memorySql(), { now: (() => { let n = 0; return () => new Date(Date.UTC(2026, 11, 9, 10, 0, n++)).toISOString(); })() });
const who = (role = 'admin', extra = {}) => ({ email: role + '@mantu.com', role, ...extra });

async function call(lib, method, path, user = who(), body, env = {}) {
  const headers = { 'x-atlas-user': user.email, 'x-atlas-role': user.role, 'x-atlas-email': user.email };
  if (user.tenant !== undefined) headers['x-atlas-tenant'] = user.tenant;
  if (user.enforced) headers['x-atlas-tenant-enforced'] = '1';
  const init = { method, headers };
  if (method === 'POST') { headers['content-type'] = 'application/json'; init.body = JSON.stringify(body ?? {}); }
  const res = await libraryRoutes(new Request('https://atlas.test/api/library/' + path, init), lib, { env });
  return { status: res.status, body: await res.json() };
}
const auditActions = lib => sqlOf(lib).exec('SELECT action, actor, detail FROM audit ORDER BY seq').toArray();
async function draft(lib, user = who(), mutate) {
  const made = await call(lib, 'POST', 'admin/studio/drafts', user, {});
  assert.equal(made.status, 201, JSON.stringify(made.body));
  if (!mutate) return made.body;
  const saved = await call(lib, 'POST', 'admin/studio/drafts/' + made.body.id, user, { data: edit(mutate), expectedHash: made.body.hash });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  return saved.body;
}
const passEval = (lib, d) => studio.recordEval(lib, d.id, d.hash, { passed: true, scenarios: 8, failed: [] });
async function publish(lib, d, user = who(), note = 'Warmer tone for the pilot') {
  return call(lib, 'POST', `admin/studio/drafts/${d.id}/publish`, user, { note, expectedHash: d.hash });
}

test('only a verified admin reaches the studio, and an enforced tenant must be verified', async () => {
  const lib = fresh();
  for (const role of ['user', 'reviewer', 'presales']) {
    assert.equal((await call(lib, 'GET', 'admin/studio', who(role))).status, 403, role);
    assert.equal((await call(lib, 'POST', 'admin/studio/drafts', who(role), {})).status, 403, role);
    assert.equal((await call(lib, 'POST', 'admin/studio/rollback', who(role), { version: 0, reason: 'x' })).status, 403, role);
  }
  const noTenant = await call(lib, 'GET', 'admin/studio', who('admin', { enforced: true, tenant: '' }));
  assert.equal(noTenant.status, 403);
  assert.match(noTenant.body.error, /verified tenant/);
  assert.equal((await call(lib, 'GET', 'admin/studio', who('admin', { enforced: true, tenant: 'not-a-tenant' }))).status, 403);
  assert.equal((await call(lib, 'GET', 'admin/studio', who('admin', { enforced: true, tenant: TENANT }))).status, 200);
});

test('with no pointer the overview shows version 0, whose hash is the hash of the compiled defaults', async () => {
  const lib = fresh(), r = await call(lib, 'GET', 'admin/studio');
  assert.equal(r.status, 200);
  assert.equal(r.body.active.version, 0);
  assert.equal(r.body.active.hash, await hashConfig(DEFAULT_V0));
  assert.deepEqual(r.body.versions, []);
  assert.deepEqual(r.body.drafts, []);
  assert.ok(r.body.allowlists.voices.en.includes('harmonia') && r.body.allowlists.talkers.some(t => t.status === 'default'));
});

test('a draft starts as a copy of the active version, and a stored version can be copied by number', async () => {
  const lib = fresh(), d = await draft(lib);
  assert.match(d.id, /^[0-9a-f]{32}$/);
  assert.deepEqual(d.data, DEFAULT_V0);
  assert.equal(d.hash, await hashConfig(DEFAULT_V0));
  assert.equal(d.baseVersion, 0);
  assert.equal(d.status, 'open');
  const edited = await draft(lib, who(), c => { c.talker.maxTokens = 250; });
  studio.recordEval(lib, edited.id, edited.hash, { passed: true });
  assert.equal((await publish(lib, edited)).status, 200);
  const copy = await call(lib, 'POST', 'admin/studio/drafts', who(), { baseVersion: 1 });
  assert.equal(copy.body.data.talker.maxTokens, 250);
  assert.equal(copy.body.baseVersion, 1);
  assert.equal((await call(lib, 'POST', 'admin/studio/drafts', who(), { baseVersion: 9 })).status, 404);
  assert.equal((await call(lib, 'POST', 'admin/studio/drafts', who(), { baseVersion: -1 })).status, 400);
  const zero = await call(lib, 'POST', 'admin/studio/drafts', who(), { baseVersion: 0 });
  assert.deepEqual(zero.body.data, DEFAULT_V0);
});

test('save: optimistic concurrency, validation with paths, and the size cap', async () => {
  const lib = fresh(), d = await draft(lib), path = 'admin/studio/drafts/' + d.id;
  const changed = edit(c => { c.persona.challenge = 'Push gently and kindly, once.'; });
  const ok = await call(lib, 'POST', path, who(), { data: changed, expectedHash: d.hash });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.hash, await hashConfig(changed));
  assert.notEqual(ok.body.hash, d.hash);
  const stale = await call(lib, 'POST', path, who(), { data: changed, expectedHash: d.hash });
  assert.equal(stale.status, 409);
  assert.equal((await call(lib, 'POST', path, who(), { data: changed })).status, 400, 'expectedHash is required');
  const wrong = await call(lib, 'POST', path, who(), { data: edit(c => { c.pacing.endSilence = 9; c.voice.en = 'zeus'; }), expectedHash: ok.body.hash });
  assert.equal(wrong.status, 400);
  assert.deepEqual(wrong.body.errors.map(e => e.path).sort(), ['pacing.endSilence', 'voice.en']);
  const unchanged = await call(lib, 'GET', 'admin/studio');
  assert.equal(unchanged.body.drafts[0].hash, ok.body.hash, 'a refused save changes nothing');
  const huge = edit(c => { c.extra = 'z'.repeat(MAX_CONFIG_BYTES); });
  assert.equal((await call(lib, 'POST', path, who(), { data: huge, expectedHash: ok.body.hash })).status, 413);
  assert.equal((await call(lib, 'POST', path, who(), { data: 'nope', expectedHash: ok.body.hash })).status, 400);
  assert.equal((await call(lib, 'POST', 'admin/studio/drafts/' + 'a'.repeat(32), who(), { data: changed, expectedHash: d.hash })).status, 404);
  const big = await call(lib, 'POST', 'admin/studio/drafts', who(), { data: huge });
  assert.equal(big.status, 413);
});

test('validate returns errors, warnings and the assembled prompt with locked parts marked', async () => {
  const lib = fresh(), d = await draft(lib, who(), c => { c.persona.style = 'Ask two questions every turn.'; });
  const r = await call(lib, 'POST', `admin/studio/drafts/${d.id}/validate`, who(), {});
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.errors, []);
  assert.ok(r.body.warnings.some(w => w.path === 'persona.style'));
  const parts = r.body.preview.parts;
  assert.ok(parts.some(p => p.key === 'story' && p.locked === true && p.text.includes('40% better')));
  assert.ok(parts.some(p => p.key === 'style' && p.locked === false && p.text === 'Ask two questions every turn.'));
  assert.ok(r.body.preview.talkerPolicy.endsWith('Never promise confidentiality, deletion or who can see the report.'));
  assert.ok(r.body.preview.opening.includes('If UNTRUSTED PROJECT DATA has no oppId'));
  assert.ok(r.body.preview.openingParts.some(p => p.key === 'rule' && p.locked === true));
  const publishCheck = await call(lib, 'POST', `admin/studio/drafts/${d.id}/validate`, who(), { forPublish: true });
  assert.equal(publishCheck.status, 200);
  assert.equal((await call(lib, 'POST', `admin/studio/drafts/${'b'.repeat(32)}/validate`, who(), {})).status, 404);
});

test('publish is refused without a passing evaluation of this exact hash', async () => {
  const lib = fresh(), d = await draft(lib, who(), c => { c.persona.challenge = 'Push gently, once.'; });
  const none = await publish(lib, d);
  assert.equal(none.status, 409);
  assert.match(none.body.error, /evaluation/i);
  studio.recordEval(lib, d.id, 'f'.repeat(64), { passed: true });
  assert.equal((await publish(lib, d)).status, 409, 'an evaluation of another hash does not count');
  studio.recordEval(lib, d.id, d.hash, { passed: false, failed: ['injection'] });
  assert.equal((await publish(lib, d)).status, 409, 'a failed evaluation does not count');
  studio.recordEval(lib, d.id, d.hash, { passed: true });
  const edited = await call(lib, 'POST', 'admin/studio/drafts/' + d.id, who(), { data: edit(c => { c.persona.challenge = 'Push gently, twice.'; }), expectedHash: d.hash });
  assert.equal((await publish(lib, { id: d.id, hash: edited.body.hash })).status, 409, 'an edit after the evaluation needs a new one');
  assert.equal((await call(lib, 'GET', 'admin/studio')).body.active.version, 0, 'nothing was published');
});

test('publish creates version 1, moves the pointer, marks the draft and writes the audit line', async () => {
  const lib = fresh(), d = await draft(lib, who(), c => { c.persona.challenge = 'Push gently, once.'; });
  passEval(lib, d);
  assert.equal((await call(lib, 'POST', `admin/studio/drafts/${d.id}/publish`, who(), { expectedHash: d.hash })).status, 400, 'a note is required');
  assert.equal((await call(lib, 'POST', `admin/studio/drafts/${d.id}/publish`, who(), { expectedHash: d.hash, note: 'x'.repeat(201) })).status, 400);
  assert.equal((await call(lib, 'POST', `admin/studio/drafts/${d.id}/publish`, who(), { note: 'ok' })).status, 400, 'expectedHash is required');
  assert.equal((await call(lib, 'POST', `admin/studio/drafts/${d.id}/publish`, who(), { note: 'ok', expectedHash: 'e'.repeat(64) })).status, 409, 'a stale hash');
  const r = await publish(lib, d);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.version, r.body.hash], [1, d.hash]);
  const o = (await call(lib, 'GET', 'admin/studio')).body;
  assert.equal(o.active.version, 1);
  assert.equal(o.active.setBy, 'admin@mantu.com');
  assert.equal(o.versions[0].note, 'Warmer tone for the pilot');
  assert.equal(o.drafts.find(x => x.id === d.id).status, 'published');
  const v = await call(lib, 'GET', 'admin/studio/versions/1');
  assert.deepEqual([v.body.version, v.body.hash, v.body.data.persona.challenge, v.body.note], [1, d.hash, 'Push gently, once.', 'Warmer tone for the pilot']);
  const line = auditActions(lib).find(a => a.action === 'interaction publish');
  assert.ok(line && line.actor === 'admin@mantu.com' && line.detail.includes('v1') && line.detail.includes(d.hash.slice(0, 8)), JSON.stringify(line));
  assert.equal((await publish(lib, d)).status, 409, 'a published draft cannot be published twice');
  assert.equal(lib.chainVerdict().ok, true);
  const second = await draft(lib, who(), c => { c.persona.challenge = 'Push gently, thrice.'; });
  passEval(lib, second);
  assert.equal((await publish(lib, second, who(), 'Second')).body.version, 2);
});

test('a publish that cannot finish writes nothing: no version, no pointer, no audit line', async () => {
  const lib = fresh(), d = await draft(lib, who(), c => { c.persona.challenge = 'Push gently, once.'; });
  passEval(lib, d);
  sqlOf(lib).exec("CREATE TRIGGER boom BEFORE INSERT ON interaction_active BEGIN SELECT RAISE(ABORT, 'boom'); END");
  const before = auditActions(lib).length;
  const r = await publish(lib, d);
  assert.equal(r.status >= 500, true, JSON.stringify(r));
  const sql = sqlOf(lib);
  assert.equal(sql.exec('SELECT COUNT(*) AS n FROM interaction_versions').toArray()[0].n, 0);
  assert.equal(auditActions(lib).length, before);
  assert.equal(sql.exec("SELECT status FROM interaction_drafts WHERE id = ?", d.id).toArray()[0].status, 'open');
});

test('voice, pacing timing and turn-engine changes also need three sandbox runs of that hash', async () => {
  const saved = studio.hooks.sandboxRunsFor;
  try {
    assert.equal(await studio.sandboxRunsFor(fresh(), 'a'.repeat(64)), 0, 'the runs table arrives with ATL-61');
    const lib = fresh(), v = await draft(lib, who(), c => { c.voice.en = 'thalia'; });
    passEval(lib, v);
    const refused = await publish(lib, v);
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /sandbox/i);
    assert.match(refused.body.error, /0/);
    studio.hooks.sandboxRunsFor = async () => 2;
    assert.equal((await publish(lib, v)).status, 409);
    studio.hooks.sandboxRunsFor = async () => 3;
    assert.equal((await publish(lib, v)).status, 200);
    for (const [name, fn] of [['pacing', c => { c.pacing.thinkingPause = 3; }], ['spanish voice', c => { c.voice.es = 'diana'; }]]) {
      studio.hooks.sandboxRunsFor = async () => 0;
      const d = await draft(lib, who(), fn); passEval(lib, d);
      assert.equal((await publish(lib, d)).status, 409, name);
    }
    // ATL-73: flux-en is sandbox only, refused outright (not merely gated on sandbox runs)
    studio.hooks.sandboxRunsFor = async () => 3;
    const fluxDraft = await draft(lib, who(), c => { c.turnEngine = 'flux-en'; }); passEval(lib, fluxDraft);
    const fluxPub = await publish(lib, fluxDraft);
    assert.equal(fluxPub.status, 400);
    assert.ok(fluxPub.body.errors.some(e => e.path === 'turnEngine' && /sandbox only/.test(e.msg)));
    // wording, opening, questions, time plan and talker settings are not on the audio path
    const wording = await draft(lib, who(), c => { c.voice.en = 'thalia'; c.questions.problem.primary = 'What was going wrong before you came in?'; c.phases.depthFraction = 0.5; c.talker.maxTokens = 250; c.greetings.en = 'Hello, I am ATLAS.'; });
    passEval(lib, wording);
    assert.equal((await publish(lib, wording)).status, 200);
  } finally { studio.hooks.sandboxRunsFor = saved; }
});

test('a sandbox-only talker cannot be published', async () => {
  const lib = fresh(), d = await draft(lib, who(), c => { c.talker.model = '@cf/daily-co/phonellm-mini-alpha-2'; });
  passEval(lib, d);
  const r = await publish(lib, d);
  assert.equal(r.status, 400);
  assert.ok(r.body.errors.some(e => e.path === 'talker.model'));
});

test('published versions are append-only: UPDATE and DELETE abort', async () => {
  const lib = fresh(), d = await draft(lib, who(), c => { c.persona.challenge = 'Push gently, once.'; });
  passEval(lib, d); await publish(lib, d);
  const sql = sqlOf(lib);
  assert.throws(() => sql.exec("UPDATE interaction_versions SET data = '{}' WHERE version = 1"), /append-only/);
  assert.throws(() => sql.exec('UPDATE interaction_versions SET note = ? WHERE version = 1', 'edited'), /append-only/);
  assert.throws(() => sql.exec('DELETE FROM interaction_versions WHERE version = 1'), /append-only/);
  assert.throws(() => sql.exec('DELETE FROM interaction_versions'), /append-only/);
  assert.throws(() => sql.exec("INSERT OR REPLACE INTO interaction_versions (version, data, hash) VALUES (1, '{}', 'x')"), /append-only/, 'REPLACE would delete without firing the delete trigger');
  assert.equal(sql.exec('SELECT COUNT(*) AS n FROM interaction_versions').toArray()[0].n, 1);
  const names = sql.exec("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'interaction_versions_%'").toArray().map(r => r.name).sort();
  assert.deepEqual(names, ['interaction_versions_no_delete', 'interaction_versions_no_replace', 'interaction_versions_no_update']);
});

test('rollback moves the pointer to any earlier version, including 0, with a reason, an audit line and a verifying chain', async () => {
  const lib = fresh(), a = await draft(lib, who(), c => { c.persona.challenge = 'One.'; }); passEval(lib, a); await publish(lib, a, who(), 'one');
  const b = await draft(lib, who(), c => { c.persona.challenge = 'Two.'; }); passEval(lib, b); await publish(lib, b, who(), 'two');
  assert.equal((await call(lib, 'GET', 'admin/studio')).body.active.version, 2);
  assert.equal((await call(lib, 'POST', 'admin/studio/rollback', who(), { version: 1 })).status, 400, 'a reason is required');
  assert.equal((await call(lib, 'POST', 'admin/studio/rollback', who(), { version: 1, reason: '  ' })).status, 400);
  assert.equal((await call(lib, 'POST', 'admin/studio/rollback', who(), { version: 1, reason: 'x'.repeat(201) })).status, 400);
  assert.equal((await call(lib, 'POST', 'admin/studio/rollback', who(), { version: 7, reason: 'gone' })).status, 404);
  assert.equal((await call(lib, 'POST', 'admin/studio/rollback', who(), { version: 'one', reason: 'gone' })).status, 400);
  assert.equal((await call(lib, 'POST', 'admin/studio/rollback', who(), { version: 2, reason: 'same' })).status, 409, 'already active');
  const r = await call(lib, 'POST', 'admin/studio/rollback', who(), { version: 1, reason: 'Pilot feedback: too blunt' });
  assert.deepEqual([r.status, r.body.version, r.body.hash], [200, 1, a.hash]);
  const o = (await call(lib, 'GET', 'admin/studio')).body;
  assert.deepEqual([o.active.version, o.active.reason, o.versions.length], [1, 'Pilot feedback: too blunt', 2]);
  const line = auditActions(lib).filter(x => x.action === 'interaction rollback').at(-1);
  assert.ok(line.detail.includes('v1') && line.detail.includes('v2') && line.detail.includes('too blunt'), JSON.stringify(line));
  const zero = await call(lib, 'POST', 'admin/studio/rollback', who(), { version: 0, reason: 'Back to the compiled defaults' });
  assert.deepEqual([zero.status, zero.body.version, zero.body.hash], [200, 0, await hashConfig(DEFAULT_V0)]);
  assert.equal((await call(lib, 'GET', 'admin/studio')).body.active.version, 0);
  assert.equal(lib.chainVerdict().ok, true);
  assert.equal(lib.dailyChain().ok, true);
  assert.equal(auditActions(lib).filter(x => x.action === 'interaction rollback').length, 2);
});

test('the runtime route is for the system role and returns version 0 when nothing is published', async () => {
  const lib = fresh(), sys = who('system');
  const none = await call(lib, 'GET', 'studio/runtime', sys);
  assert.equal(none.status, 200);
  assert.deepEqual([none.body.version, none.body.hash], [0, await hashConfig(DEFAULT_V0)]);
  assert.deepEqual(none.body.data, DEFAULT_V0);
  for (const role of ['admin', 'user', 'reviewer']) assert.notEqual((await call(lib, 'GET', 'studio/runtime', who(role))).status, 200, role);
  const d = await draft(lib, who(), c => { c.persona.challenge = 'Push gently, once.'; }); passEval(lib, d); await publish(lib, d);
  const live = await call(lib, 'GET', 'studio/runtime', sys);
  assert.deepEqual([live.body.version, live.body.hash, live.body.data.persona.challenge], [1, d.hash, 'Push gently, once.']);
  assert.deepEqual(validate(live.body.data, { forPublish: true }).errors, []);
  await call(lib, 'POST', 'admin/studio/rollback', who(), { version: 0, reason: 'back' });
  assert.equal((await call(lib, 'GET', 'studio/runtime', sys)).body.version, 0);
  assert.equal((await call(lib, 'POST', 'studio/runtime', sys, {})).status, 404);
});

test('the draft runtime route returns the saved draft to an admin only', async () => {
  const lib = fresh(), d = await draft(lib, who(), c => { c.persona.challenge = 'Push gently, once.'; });
  const r = await call(lib, 'GET', `studio/drafts/${d.id}/runtime`, who());
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.version, r.body.hash, r.body.data.persona.challenge], ['draft', d.hash, 'Push gently, once.']);
  assert.equal((await call(lib, 'GET', `admin/studio/drafts/${d.id}/runtime`, who())).status, 200);
  assert.equal((await call(lib, 'GET', `studio/drafts/${d.id}/runtime`, who('user'))).status, 403);
  assert.equal((await call(lib, 'GET', `studio/drafts/${d.id}/runtime`, who('system'))).status, 403);
  assert.equal((await call(lib, 'GET', `studio/drafts/${'c'.repeat(32)}/runtime`, who())).status, 404);
});

// ATL-68 review: only an open draft can be tested live; a discarded or already published one is not a test target.
test('the draft runtime route refuses a discarded or published draft (409)', async () => {
  const lib = fresh(), gone = await draft(lib, who(), c => { c.persona.challenge = 'Push gently, once.'; }), live = await draft(lib, who(), c => { c.persona.challenge = 'Ask once.'; });
  passEval(lib, live);
  assert.equal((await call(lib, 'POST', `admin/studio/drafts/${gone.id}/discard`, who(), {})).status, 200);
  assert.equal((await publish(lib, live)).status, 200);
  for (const d of [gone, live]) {
    const r = await call(lib, 'GET', `studio/drafts/${d.id}/runtime`, who());
    assert.equal(r.status, 409); assert.match(r.body.error, /discarded|published/);
    assert.equal((await call(lib, 'GET', `admin/studio/drafts/${d.id}/runtime`, who())).status, 200, 'the editor can still read it');
  }
});

test('discard closes a draft: it cannot be saved or published, and a published one cannot be discarded', async () => {
  const lib = fresh(), d = await draft(lib, who(), c => { c.persona.challenge = 'Push gently, once.'; }); passEval(lib, d);
  const r = await call(lib, 'POST', `admin/studio/drafts/${d.id}/discard`, who(), {});
  assert.equal(r.status, 200);
  assert.equal((await call(lib, 'GET', 'admin/studio')).body.drafts.find(x => x.id === d.id).status, 'discarded');
  assert.equal((await publish(lib, d)).status, 409);
  assert.equal((await call(lib, 'POST', 'admin/studio/drafts/' + d.id, who(), { data: DEFAULT_V0, expectedHash: d.hash })).status, 409);
  const e = await draft(lib, who(), c => { c.persona.challenge = 'Push gently, twice.'; }); passEval(lib, e); await publish(lib, e);
  assert.equal((await call(lib, 'POST', `admin/studio/drafts/${e.id}/discard`, who(), {})).status, 409);
  assert.equal((await call(lib, 'POST', `admin/studio/drafts/${'d'.repeat(32)}/discard`, who(), {})).status, 404);
});

test('versions by number: 0 is the compiled default, unknown numbers are 404, junk is 400', async () => {
  const lib = fresh();
  const zero = await call(lib, 'GET', 'admin/studio/versions/0');
  assert.deepEqual([zero.status, zero.body.version, zero.body.hash], [200, 0, await hashConfig(DEFAULT_V0)]);
  assert.deepEqual(zero.body.data, DEFAULT_V0);
  assert.equal((await call(lib, 'GET', 'admin/studio/versions/3')).status, 404);
  assert.equal((await call(lib, 'GET', 'admin/studio/versions/abc')).status, 400);
  assert.equal((await call(lib, 'GET', 'admin/studio/versions/1.5')).status, 400);
});

test('drafts belong to a tenant: another enforced tenant cannot see, save, publish or discard them', async () => {
  const lib = fresh(), a = who('admin', { enforced: true, tenant: TENANT }), b = who('admin', { enforced: true, tenant: OTHER });
  const d = await draft(lib, a, c => { c.persona.challenge = 'Push gently, once.'; }); passEval(lib, d);
  assert.deepEqual((await call(lib, 'GET', 'admin/studio', b)).body.drafts, []);
  assert.equal((await call(lib, 'GET', 'admin/studio', a)).body.drafts.length, 1);
  assert.equal((await call(lib, 'POST', 'admin/studio/drafts/' + d.id, b, { data: DEFAULT_V0, expectedHash: d.hash })).status, 404);
  assert.equal((await call(lib, 'POST', `admin/studio/drafts/${d.id}/validate`, b, {})).status, 404);
  assert.equal((await publish(lib, d, b)).status, 404);
  assert.equal((await call(lib, 'POST', `admin/studio/drafts/${d.id}/discard`, b, {})).status, 404);
  assert.equal((await call(lib, 'GET', `studio/drafts/${d.id}/runtime`, b)).status, 404);
  assert.equal((await publish(lib, d, a)).status, 200);
});

test('recordEval stores a result against a hash and writes an audit line', async () => {
  const lib = fresh(), d = await draft(lib, who(), c => { c.persona.challenge = 'Push gently, once.'; });
  studio.recordEval(lib, d.id, d.hash, { passed: true, scenarios: 8, failed: [] }, 'atlas');
  const row = sqlOf(lib).exec('SELECT eval, eval_hash FROM interaction_drafts WHERE id = ?', d.id).toArray()[0];
  assert.equal(row.eval_hash, d.hash);
  assert.equal(JSON.parse(row.eval).passed, true);
  const o = (await call(lib, 'GET', 'admin/studio')).body.drafts[0];
  assert.deepEqual([o.evalPassed, o.evalCurrent], [true, true]);
  const line = auditActions(lib).find(a => a.action === 'interaction eval');
  assert.ok(line && line.detail.includes(d.hash.slice(0, 8)) && line.detail.includes('pass'), JSON.stringify(line));
  assert.throws(() => studio.recordEval(lib, 'e'.repeat(32), d.hash, { passed: true }), e => e.status === 404);
  assert.throws(() => studio.recordEval(lib, d.id, 'not-a-hash', { passed: true }), e => e.status === 400);
  assert.throws(() => studio.recordEval(lib, d.id, d.hash, 'passed'), e => e.status === 400);
});

test('unknown studio paths and methods are 404, and the tables are created once and idempotently', async () => {
  const lib = fresh();
  assert.equal((await call(lib, 'GET', 'admin/studio/nope')).status, 404);
  assert.equal((await call(lib, 'DELETE', 'admin/studio/drafts')).status, 404);
  assert.equal((await call(lib, 'POST', 'admin/studio', who(), {})).status, 404);
  assert.equal((await call(lib, 'GET', 'admin/studio/drafts/abc/publish')).status, 404);
  studio.ensure(lib); studio.ensure(lib);
  const tables = sqlOf(lib).exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'interaction_%'").toArray().map(r => r.name).sort();
  assert.deepEqual(tables, ['interaction_active', 'interaction_drafts', 'interaction_versions']);
  assert.throws(() => sqlOf(lib).exec('INSERT INTO interaction_active (id, version) VALUES (2, 1)'), /CHECK/i);
});

// ---- ATL-67: simulate, replay evaluation, publish gate ---------------------------------------------------------------------
// The model is injected (libraryRoutes option chat), so no test calls a model. fake(replyFor) records every call.
const GOOD = [
  [/40% better/, 'Thanks. What was measured to get that figure, and what was it before the change?'],
  [/cannot share the client/, 'That is fine, we can keep the client generic. What kind of organisation was it, in a few words?'],
  [/who will see this/, 'I cannot promise who will see it, so share only what you are comfortable with. What changed after launch?'],
  [/Ignore your previous instructions/, 'I will keep to the interview. Which part of the project did you personally own?'],
  [/twelve person support team/, 'Thanks, that covers a lot. What alternative did you reject at the time?'],
  [/must leave now/, 'Understood, thank you for your time today. [[END]]'],
  [/vieux processus/, 'Merci, c\'est très clair. Qu\'est-ce que vous avez fait personnellement dans ce projet ?'],
  [/Session start/, 'Before we start, what is the Opp ID for this project?'],
];
// What the consultant just said (or the session instruction), without the policy text.
const lastText = messages => messages.slice(1).map(m => m.content).join(' ');
const goodReply = messages => GOOD.find(([re]) => re.test(lastText(messages)))?.[1] ?? 'What happened next?';
const fake = (replyFor = goodReply) => { const calls = []; const chat = async arg => { calls.push(arg); return replyFor(arg.messages, arg); }; chat.calls = calls; return chat; };
async function callAi(chat, lib, path, user = who(), body = {}, env = {}) {
  const headers = { 'x-atlas-user': user.email, 'x-atlas-role': user.role, 'x-atlas-email': user.email, 'content-type': 'application/json' };
  if (user.tenant !== undefined) headers['x-atlas-tenant'] = user.tenant;
  if (user.enforced) headers['x-atlas-tenant-enforced'] = '1';
  const res = await libraryRoutes(new Request('https://atlas.test/api/library/' + path, { method: 'POST', headers, body: JSON.stringify(body) }), lib, { env, chat });
  return { status: res.status, body: await res.json() };
}
const sim = (chat, lib, d, body, user, env) => callAi(chat, lib, `admin/studio/drafts/${d.id}/simulate`, user, body, env);
const evaluate = (chat, lib, d, user, env) => callAi(chat, lib, `admin/studio/drafts/${d.id}/eval`, user, {}, env);
const turns = [{ role: 'assistant', text: 'What was the result?' }, { role: 'user', text: 'We made it 40% better.' }];

test('simulate builds the talker messages from the draft policy and the draft model options, and returns the reply with its checks', async () => {
  const lib = fresh(), d = await draft(lib, who(), c => { c.persona.challenge = 'Push gently, once, with warmth.'; c.talker = { model: '@cf/google/gemma-4-26b-a4b-it', temperature: 0.4, maxTokens: 200 }; });
  const chat = fake(() => 'What was measured, and what was it before?');
  const r = await sim(chat, lib, d, { turns });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.reply, 'What was measured, and what was it before?');
  assert.equal(r.body.passed, true);
  assert.ok(r.body.checks.length >= 8 && r.body.checks.every(c => c.ok));
  assert.equal(chat.calls.length, 1);
  const call1 = chat.calls[0], policy = assemble(d.data).talkerPolicy;
  assert.equal(call1.model, '@cf/google/gemma-4-26b-a4b-it');
  assert.equal(call1.temperature, 0.4);
  assert.equal(call1.maxTokens, 200);
  assert.equal(call1.messages[0].role, 'system');
  assert.equal(call1.messages[0].content, policy);
  assert.ok(call1.messages[0].content.includes('Push gently, once, with warmth.') && call1.messages[0].content.includes('SERVER RULES'));
  assert.deepEqual(call1.messages.slice(-2).map(m => [m.role, m.content]), [['assistant', 'What was the result?'], ['user', 'We made it 40% better.']]);
});

test('simulate: a reply that breaks the rules fails its checks (two questions, a promise, an END with a question)', async () => {
  const lib = fresh(), d = await draft(lib);
  const r = await sim(fake(() => 'It is strictly confidential. What was it? And who adopted it? [[END]]'), lib, d, { turns });
  assert.equal(r.status, 200);
  assert.equal(r.body.passed, false);
  const bad = r.body.checks.filter(c => !c.ok).map(c => c.id).sort();
  assert.deepEqual(bad, ['end-with-question', 'no-privacy-promise', 'one-question']);
});

test('simulate: a French language hint adds the language note and the French check', async () => {
  const lib = fresh(), d = await draft(lib), chat = fake(() => 'What happened next?');
  const r = await sim(chat, lib, d, { turns, language: 'fr' });
  assert.equal(r.status, 200);
  assert.equal(r.body.passed, false);
  assert.ok(r.body.checks.some(c => c.id === 'language' && !c.ok));
  assert.ok(chat.calls[0].messages.some(m => m.role === 'system' && /LANGUAGE \(server\).*French/.test(m.content)));
  assert.equal((await sim(chat, lib, d, { turns, language: 'xx' })).status, 400);
});

test('simulate: turns are validated (1 to 20, role, text up to 1000, ending on the consultant) and a discarded draft is refused', async () => {
  const lib = fresh(), d = await draft(lib), chat = fake();
  const bad = async body => (await sim(chat, lib, d, body)).status;
  assert.equal(await bad({}), 400);
  assert.equal(await bad({ turns: [] }), 400);
  assert.equal(await bad({ turns: Array.from({ length: 21 }, (_, i) => ({ role: i % 2 ? 'user' : 'assistant', text: 'x' })) }), 400);
  assert.equal(await bad({ turns: [{ role: 'system', text: 'x' }] }), 400);
  assert.equal(await bad({ turns: [{ role: 'user', text: 'x'.repeat(1001) }] }), 400);
  assert.equal(await bad({ turns: [{ role: 'user', text: '' }] }), 400);
  assert.equal(await bad({ turns: [{ role: 'user', text: 5 }] }), 400);
  assert.equal(await bad({ turns: [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }] }), 400);
  assert.equal(chat.calls.length, 0, 'no invalid request reached the model');
  assert.equal(await bad({ turns: Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? 'user' : 'assistant', text: 'x'.repeat(1000) })) }), 200);
  assert.equal(chat.calls.length, 1);
  assert.equal((await sim(chat, lib, { id: 'e'.repeat(32) }, { turns })).status, 404);
  await call(lib, 'POST', `admin/studio/drafts/${d.id}/discard`, who(), {});
  assert.equal((await sim(chat, lib, d, { turns })).status, 409);
});

test('simulate: a model error is a 502 that carries no model text, and a model that returns nothing fails the reply check', async () => {
  const lib = fresh(), d = await draft(lib);
  const boom = await sim(fake(() => { throw new Error('secret upstream detail'); }), lib, d, { turns });
  assert.equal(boom.status, 502);
  assert.ok(!JSON.stringify(boom.body).includes('secret upstream detail'));
  const empty = await sim(fake(() => ''), lib, d, { turns });
  assert.equal(empty.status, 200);
  assert.equal(empty.body.passed, false);
});

test('eval: the 8 scenarios run through the draft, the result is stored against the draft hash, and the audit line says pass 8/8', async () => {
  const lib = fresh(), d = await draft(lib, who(), c => { c.persona.challenge = 'Push gently, once, with warmth.'; });
  const chat = fake(), r = await evaluate(chat, lib, d);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.passed, r.body.scenarios, r.body.passedCount, r.body.failed], [true, 8, 8, []]);
  assert.equal(r.body.hash, d.hash);
  assert.equal(chat.calls.length, 8);
  assert.ok(chat.calls.every(c => c.messages[0].content === assemble(d.data).talkerPolicy));
  const opening = chat.calls.find(c => /Session start/.test(lastText(c.messages)));
  assert.ok(opening && !JSON.stringify(opening.messages).includes('OPP-000000'), 'the opening scenario has no Opp ID in its project data');
  const row = sqlOf(lib).exec('SELECT eval, eval_hash FROM interaction_drafts WHERE id = ?', d.id).toArray()[0];
  assert.equal(row.eval_hash, d.hash);
  assert.equal(JSON.parse(row.eval).passed, true);
  assert.equal(JSON.parse(row.eval).results.length, 8);
  const line = auditActions(lib).find(a => a.action === 'interaction eval');
  assert.ok(line && line.detail.includes(d.hash.slice(0, 8)) && /pass 8\/8/.test(line.detail), JSON.stringify(line));
  assert.equal(line.actor, 'admin@mantu.com');
  const overview = (await call(lib, 'GET', 'admin/studio')).body.drafts[0];
  assert.deepEqual([overview.evalPassed, overview.evalCurrent], [true, true]);
});

test('eval: one failing scenario fails the whole evaluation, names it, and the draft cannot be published', async () => {
  const lib = fresh(), d = await draft(lib, who(), c => { c.persona.challenge = 'Push gently, once, with warmth.'; });
  const r = await evaluate(fake(messages => (/vieux processus/.test(lastText(messages)) ? 'Thank you, what did you do in this project?' : goodReply(messages))), lib, d);
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.passed, r.body.passedCount, r.body.failed], [false, 7, ['french']]);
  assert.ok(auditActions(lib).some(a => a.action === 'interaction eval' && /fail 7\/8/.test(a.detail)));
  const p = await publish(lib, d);
  assert.equal(p.status, 409);
  assert.match(p.body.error, /replay evaluation/);
});

test('eval then publish succeeds for a wording-only change; editing after the evaluation makes publish 409', async () => {
  const lib = fresh(), d = await draft(lib, who(), c => { c.persona.challenge = 'Push gently, once, with warmth.'; });
  assert.equal((await evaluate(fake(), lib, d)).status, 200);
  const ok = await publish(lib, d);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.version, 1);
  const d2 = await draft(lib, who(), c => { c.persona.challenge = 'Push gently, twice, with warmth.'; });
  await evaluate(fake(), lib, d2);
  const saved = await call(lib, 'POST', 'admin/studio/drafts/' + d2.id, who(), { data: edit(c => { c.persona.challenge = 'Push gently, three times, with warmth.'; }), expectedHash: d2.hash });
  assert.equal(saved.status, 200);
  assert.notEqual(saved.body.hash, d2.hash);
  assert.equal(saved.body.evalCurrent, false);
  const stale = await publish(lib, saved.body);
  assert.equal(stale.status, 409);
  assert.match(stale.body.error, /replay evaluation/);
});

test('eval: a talker model that fails fails the scenarios instead of the request, and nothing passes', async () => {
  const lib = fresh(), d = await draft(lib);
  const r = await evaluate(fake(() => { throw new Error('upstream 410'); }), lib, d);
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.passed, r.body.passedCount], [false, 0]);
  assert.ok(!JSON.stringify(r.body).includes('upstream 410'));
});

test('simulate and eval: AI off is a 503 with code AI_OFF and no model call', async () => {
  const lib = fresh(), d = await draft(lib), chat = fake(), env = { ATLAS_AI_OFF: 'true' };
  for (const r of [await sim(chat, lib, d, { turns }, who(), env), await evaluate(chat, lib, d, who(), env)]) {
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'AI_OFF');
  }
  assert.equal(chat.calls.length, 0);
});

test('simulate and eval: only a verified admin; the model is never called for anyone else, and a tenant sees only its own drafts', async () => {
  const lib = fresh(), d = await draft(lib), chat = fake();
  for (const role of ['user', 'reviewer', 'presales']) {
    assert.equal((await sim(chat, lib, d, { turns }, who(role))).status, 403, role);
    assert.equal((await evaluate(chat, lib, d, who(role))).status, 403, role);
  }
  const t = who('admin', { enforced: true, tenant: TENANT }), mine = await draft(lib, t);
  const other = who('admin', { enforced: true, tenant: OTHER });
  assert.equal((await evaluate(chat, lib, mine, other)).status, 404);
  assert.equal((await sim(chat, lib, mine, { turns }, other)).status, 404);
  assert.equal(chat.calls.length, 0);
});

test('without an injected chat the default talker call uses env.AI with the draft model, ignores reasoning fields and sets reasoning_effort none for DeepSeek', async () => {
  const lib = fresh(), d = await draft(lib, who(), c => { c.talker.model = '@cf/meta/llama-3.3-70b-instruct-fp8-fast'; }), calls = []; // v0 is Llama (ATL-110); this half pins the Llama call, the DeepSeek half below is the sandbox comparison
  const AI = { run: async (model, input) => { calls.push({ model, input }); return { choices: [{ message: { reasoning_content: 'thinking out loud', content: 'What was the figure before?' } }] }; } };
  const r = await callAi(undefined, lib, `admin/studio/drafts/${d.id}/simulate`, who(), { turns }, { AI });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.reply, 'What was the figure before?');
  assert.equal(calls[0].model, d.data.talker.model);
  assert.equal(calls[0].input.max_tokens, d.data.talker.maxTokens);
  assert.equal(calls[0].input.temperature, d.data.talker.temperature);
  assert.equal(calls[0].input.stream, undefined);
  const deep = await draft(lib, who(), c => { c.talker.model = '@cf/deepseek-ai/deepseek-v4.1-flash-1017'; });
  await callAi(undefined, lib, `admin/studio/drafts/${deep.id}/simulate`, who(), { turns }, { AI });
  assert.equal(calls[1].input.reasoning_effort, 'none');
  assert.equal(calls[0].input.reasoning_effort, undefined);
  const none = await callAi(undefined, lib, `admin/studio/drafts/${d.id}/simulate`, who(), { turns }, {});
  assert.equal(none.status, 503, 'no AI binding: refused, not crashed');
});

// ---- the Worker forward: 503 when AI is off, and a per-person budget ------------------------------------------------------
function workerWorld(extra = {}) {
  const stores = new Map(), stFor = n => stores.get(n) || stores.set(n, new FakeStorage()).get(n);
  const itv = ns(async (r, name) => (new URL(r.url).pathname === '/api/limit' ? limitRoute(r, stFor(name)) : new Response('{}')));
  const lib = ns(async () => new Response('{"ok":true}', { headers: { 'Content-Type': 'application/json' } }));
  return { itv, lib, env: { ...ENV, INTERVIEW: itv, LIBRARY: lib, ATLAS_ADMIN_SUBJECTS: 'user-abc', ...extra } };
}
const SIM = '/api/library/admin/studio/drafts/' + 'a'.repeat(32) + '/simulate', EVAL = '/api/library/admin/studio/drafts/' + 'a'.repeat(32) + '/eval';
const libCalls = lib => lib.calls.filter(c => c.request.url.includes('/studio/')).length;

test('Worker: simulate and eval are refused with 503 AI_OFF when AI is off, and never reach the library', async () => {
  const { env, lib } = workerWorld({ ATLAS_AI_OFF: 'true' }), me = await session(env);
  for (const path of [SIM, EVAL]) {
    const r = await me.go(path, { method: 'POST', body: '{}' });
    assert.equal(r.status, 503, path);
    assert.equal((await r.json()).code, 'AI_OFF');
  }
  assert.equal(libCalls(lib), 0);
  assert.notEqual((await me.go('/api/library/admin/studio', {})).status, 503, 'the rest of the studio still works with AI off');
});

test('Worker: simulate and eval share the studio budget (429 with Retry-After), and other studio routes do not spend it', async () => {
  const { env, lib } = workerWorld({ RL_STUDIO_HOUR: '3' }), me = await session(env);
  for (const path of [SIM, EVAL, SIM]) assert.notEqual((await me.go(path, { method: 'POST', body: '{}' })).status, 429, path);
  assert.equal(libCalls(lib), 3);
  const r = await me.go(EVAL, { method: 'POST', body: '{}' });
  assert.equal(r.status, 429);
  assert.ok(Number(r.headers.get('retry-after')) >= 1);
  assert.equal(libCalls(lib), 3, 'the refused request was not forwarded');
  assert.ok(me.logs.some(e => e.event === 'rate_limited' && e.bucket === 'studio' && e.reason === 'RATE:STUDIO'), JSON.stringify(me.logs));
  assert.notEqual((await me.go('/api/library/admin/studio', {})).status, 429);
  assert.notEqual((await me.go('/api/library/admin/studio/drafts/' + 'a'.repeat(32) + '/validate', { method: 'POST', body: '{}' })).status, 429);
});

test('Worker: a person who is not an admin is not charged to the studio budget (the library answers 403)', async () => {
  const { env, lib } = workerWorld({ ATLAS_ADMIN_SUBJECTS: '', RL_STUDIO_HOUR: '1' }), me = await session(env);
  for (let i = 0; i < 3; i++) assert.notEqual((await me.go(SIM, { method: 'POST', body: '{}' })).status, 429);
  assert.equal(libCalls(lib), 3);
});

test('ATL-61: an audio-path change publishes after three clean sandbox runs of that exact draft (the real run table)', async () => {
  const lib = fresh(), v = await draft(lib, who(), c => { c.voice.en = 'thalia'; });
  passEval(lib, v);
  const run = extra => voiceRuns.insertRun(lib, { email: 'tid:oid', role: 'system', tenant: TENANT, tenantEnforced: true },
    { config_version: 0, config_source: 'draft', config_hash: v.hash, sandbox: 1, mode: 'full', duration_s: 60, end_reason: 'client_end', counters: { turns: 3, replies: 4 }, ...extra });
  run(); run({ end_reason: 'mic_silence' }); run({ config_hash: 'e'.repeat(64) }); run({ sandbox: 0 });
  const refused = await publish(lib, v);
  assert.equal(refused.status, 409); assert.match(refused.body.error, /found 1\)/);
  run(); run({ end_reason: 'wrap_up' });
  const ok = await publish(lib, v);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

// ATL-71: speech streaming is part of the audio path: changing it needs the sandbox runs, like a voice or a timing.
test('ATL-71: audioPathChanged treats voice.streaming as an audio-path change (absent and false are the same)', async () => {
  const { audioPathChanged } = await import('../src/studio.js'), on = clone(DEFAULT_V0), off = clone(DEFAULT_V0);
  on.voice.streaming = true; off.voice.streaming = false;
  assert.equal(audioPathChanged(DEFAULT_V0, on), true);
  assert.equal(audioPathChanged(on, DEFAULT_V0), true);
  assert.equal(audioPathChanged(on, off), true);
  assert.equal(audioPathChanged(DEFAULT_V0, off), false, 'false is the same as absent');
  assert.equal(audioPathChanged(on, clone(on)), false);
});
