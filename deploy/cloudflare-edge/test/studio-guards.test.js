// ATL-76: publish guards. The evaluation and the base version are re-read inside the publish transaction, and an evaluation is recorded
// only against an open draft.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library, sqlOf } from './hold.js';
import { libraryRoutes } from '../src/library-routes.js';
import { memorySql } from './sqlite.js';
import * as studio from '../src/studio.js';
import { DEFAULT_V0 } from '../src/interaction.js';

const clone = x => JSON.parse(JSON.stringify(x));
const edit = fn => { const c = clone(DEFAULT_V0); fn(c); return c; };
const fresh = () => new Library(memorySql(), { now: (() => { let n = 0; return () => new Date(Date.UTC(2026, 11, 9, 10, 0, n++)).toISOString(); })() });
const admin = { email: 'admin@mantu.com', role: 'admin' };
async function call(lib, method, path, body) {
  const headers = { 'x-atlas-user': admin.email, 'x-atlas-role': admin.role, 'x-atlas-email': admin.email };
  const init = { method, headers };
  if (method === 'POST') { headers['content-type'] = 'application/json'; init.body = JSON.stringify(body ?? {}); }
  const res = await libraryRoutes(new Request('https://atlas.test/api/library/' + path, init), lib, { env: {} });
  return { status: res.status, body: await res.json() };
}
async function draft(lib, mutate) {
  const made = await call(lib, 'POST', 'admin/studio/drafts', {});
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const saved = await call(lib, 'POST', 'admin/studio/drafts/' + made.body.id, { data: edit(mutate), expectedHash: made.body.hash });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  return saved.body;
}
const publish = (lib, d, note = 'A note') => call(lib, 'POST', `admin/studio/drafts/${d.id}/publish`, { note, expectedHash: d.hash });
const row = (lib, id) => sqlOf(lib).exec('SELECT * FROM interaction_drafts WHERE id = ?', id).toArray()[0];

test('an evaluation replaced while the publish waits (a failing one) stops the publish: no version, no pointer', async () => {
  const lib = fresh(), d = await draft(lib, c => { c.voice.en = 'thalia'; }); // a voice change awaits the sandbox-run count
  studio.recordEval(lib, d.id, d.hash, { passed: true, scenarios: 8, failed: [] });
  const saved = studio.hooks.sandboxRunsFor;
  studio.hooks.sandboxRunsFor = async () => { studio.recordEval(lib, d.id, d.hash, { passed: false, scenarios: 8, failed: ['injection'] }); return 3; };
  try {
    const r = await publish(lib, d);
    assert.equal(r.status, 409, JSON.stringify(r.body)); assert.match(r.body.error, /evaluation/i);
  } finally { studio.hooks.sandboxRunsFor = saved; }
  assert.equal((await call(lib, 'GET', 'admin/studio')).body.active.version, 0);
  assert.equal(sqlOf(lib).exec('SELECT COUNT(*) AS n FROM interaction_versions').toArray()[0].n, 0);
});

test('the version stores the evaluation re-read in the transaction, not the stale row', async () => {
  const lib = fresh(), d = await draft(lib, c => { c.voice.en = 'thalia'; });
  studio.recordEval(lib, d.id, d.hash, { passed: true, scenarios: 8, failed: [], note: 'first' });
  const saved = studio.hooks.sandboxRunsFor;
  studio.hooks.sandboxRunsFor = async () => { studio.recordEval(lib, d.id, d.hash, { passed: true, scenarios: 8, failed: [], note: 'second' }); return 3; };
  try { assert.equal((await publish(lib, d)).status, 200); } finally { studio.hooks.sandboxRunsFor = saved; }
  const v = sqlOf(lib).exec('SELECT eval FROM interaction_versions WHERE version = 1').toArray()[0];
  assert.equal(JSON.parse(v.eval).note, 'second');
});

test('a draft made from an older version cannot be published after a newer one was', async () => {
  const lib = fresh();
  const a = await draft(lib, c => { c.persona.challenge = 'Push gently, once.'; });
  const b = await draft(lib, c => { c.persona.challenge = 'Push gently, twice.'; }); // both from version 0
  studio.recordEval(lib, a.id, a.hash, { passed: true }); studio.recordEval(lib, b.id, b.hash, { passed: true });
  assert.equal((await publish(lib, a)).status, 200);
  const r = await publish(lib, b);
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.error, 'A newer version was published since this draft was made; start a new draft from it.');
  assert.equal((await call(lib, 'GET', 'admin/studio')).body.active.version, 1);
  assert.equal(row(lib, b.id).status, 'open', 'the refused draft stays open');
});

test('an evaluation is not recorded against a draft that is no longer open', async () => {
  const lib = fresh(), d = await draft(lib, c => { c.persona.challenge = 'Push gently, once.'; });
  studio.recordEval(lib, d.id, d.hash, { passed: true });
  assert.equal((await publish(lib, d)).status, 200);
  const before = row(lib, d.id).eval;
  assert.throws(() => studio.recordEval(lib, d.id, d.hash, { passed: false, failed: ['x'] }), e => e.status === 409);
  assert.equal(row(lib, d.id).eval, before, 'the stored evaluation of a published draft is unchanged');
  const e = await draft(lib, c => { c.persona.challenge = 'Push gently, thrice.'; });
  assert.equal((await call(lib, 'POST', `admin/studio/drafts/${e.id}/discard`, {})).status, 200);
  assert.throws(() => studio.recordEval(lib, e.id, e.hash, { passed: true }), err => err.status === 409);
});
