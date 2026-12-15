// ATL-68 step 4: end to end through the real Library. A draft is created and evaluated through the admin routes, sandbox interviews of that
// draft are resolved with resolveSandbox and run in real Sessions, their run summaries are posted with postRun, and the publish gate counts
// them: three clean sandbox runs of the exact draft hash unlock a voice change; two do not; runs of another hash or failed runs do not count.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library } from './hold.js';
import { libraryRoutes } from '../src/library-routes.js';
import { memorySql } from './sqlite.js';
import * as studio from '../src/studio.js';
import { DEFAULT_V0 } from '../src/interaction.js';
import { resolveSandbox } from '../src/interaction-runtime.js';
import { postRun, insertRun } from '../src/voice-runs.js';
import { START, until, harness } from './interaction-harness.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const clone = x => JSON.parse(JSON.stringify(x));
const edit = fn => { const c = clone(DEFAULT_V0); fn(c); return c; };
const lib = () => new Library(memorySql(), { now: (() => { let n = 0; return () => new Date(Date.UTC(2026, 11, 13, 10, 0, n++)).toISOString(); })() });
const ADMIN = { email: 'admin@mantu.com', role: 'admin', tenant: TENANT };
const identity = { user: 'sub-admin', role: 'admin', mail: ADMIN.email, tenant: TENANT, tenantEnforced: true };

async function call(l, method, path, body) {
  const headers = { 'x-atlas-user': ADMIN.email, 'x-atlas-role': ADMIN.role, 'x-atlas-email': ADMIN.email, 'x-atlas-tenant': TENANT, 'x-atlas-tenant-enforced': '1' };
  const init = { method, headers };
  if (method === 'POST') { headers['content-type'] = 'application/json'; init.body = JSON.stringify(body ?? {}); }
  const res = await libraryRoutes(new Request('https://atlas.test/api/library/' + path, init), l, { env: {} });
  return { status: res.status, body: await res.json() };
}
const envOf = l => ({ LIBRARY: { idFromName: n => n, get: () => ({ fetch: req => libraryRoutes(req, l, { env: {} }) }) } });
async function draft(l, mutate) {
  const made = await call(l, 'POST', 'admin/studio/drafts', {});
  const saved = await call(l, 'POST', 'admin/studio/drafts/' + made.body.id, { data: edit(mutate), expectedHash: made.body.hash });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  studio.recordEval(l, saved.body.id, saved.body.hash, { passed: true, scenarios: 8, failed: [] });
  return saved.body;
}
const noProject = () => { const s = JSON.parse(START()); delete s.project; return JSON.stringify(s); };
// One sandbox interview of a draft, the way the Interview object runs it: resolve as the admin, run a Session, post the summary. `ending` is how it ends.
// `talk` false is a tab opened and closed: the start message arrives and nothing is said. `start` false: no start message at all.
async function sandboxRun(l, d, ending = { type: 'end' }, { talk = true, start = true } = {}) {
  const env = envOf(l), found = await resolveSandbox({ env, identity, draft: d.id });
  assert.equal(found.ok, true, JSON.stringify(found));
  const posted = [];
  const h = harness({ session: { interaction: found, sandbox: true, admin: false, onRun: s => { posted.push(postRun(env, identity, s)); } } });
  if (start) {
    await h.s.onText(noProject()); await until(() => h.calls.talker.length >= 1 && !h.s.busy());
    if (talk) { await h.speak(); await until(() => h.s.turns >= 1 && h.calls.talker.length >= 2 && !h.s.busy()); }
  }
  if (ending) await h.s.onText(JSON.stringify(ending)); else await h.s.end(false, 'mic_silence');
  await until(() => h.s.finished);
  if (start) assert.deepEqual(await Promise.all(posted), [true]); else assert.deepEqual(posted, [], 'a sandbox session that never started posts no run');
  return h;
}
const publish = (l, d) => call(l, 'POST', `admin/studio/drafts/${d.id}/publish`, { note: 'Warmer voice', expectedHash: d.hash });
const runRows = l => l.rows('SELECT config_hash, config_source, sandbox, end_reason, config_version FROM voice_runs');

test('ATL-68: three clean sandbox runs of a draft hash unlock publishing a voice change; two do not', async () => {
  const l = lib(), d = await draft(l, c => { c.voice.en = 'thalia'; });
  const none = await publish(l, d);
  assert.equal(none.status, 409); assert.match(none.body.error, /found 0/);
  await sandboxRun(l, d); await sandboxRun(l, d);
  const two = await publish(l, d);
  assert.equal(two.status, 409); assert.match(two.body.error, /found 2/);
  await sandboxRun(l, d);
  const rows = runRows(l);
  assert.equal(rows.length, 3);
  for (const r of rows) assert.deepEqual([r.sandbox, r.config_hash, r.config_source, r.config_version, r.end_reason], [1, d.hash, 'draft', 0, 'client_end']);
  const ok = await publish(l, d);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

test('ATL-68: runs of another hash do not count, and neither do failed or non-sandbox runs', async () => {
  const l = lib(), a = await draft(l, c => { c.voice.en = 'thalia'; }), b = await draft(l, c => { c.voice.en = 'luna'; });
  await sandboxRun(l, b); await sandboxRun(l, b); await sandboxRun(l, b);
  await sandboxRun(l, a); await sandboxRun(l, a);
  await sandboxRun(l, a, null); // ended by a microphone silence failure: not clean
  const refused = await publish(l, a);
  assert.equal(refused.status, 409); assert.match(refused.body.error, /found 2/, 'only the two clean runs of a');
  assert.equal((await publish(l, b)).status, 200, 'b has its own three');
});

// ATL-68 review: a clean end reason alone is not a test. Three tab closes of an untested voice change must not unlock publishing.
test('ATL-68 review: zero-turn socket_close, client_discard and newest_window runs, and no-start sessions, do not count', async () => {
  const l = lib(), d = await draft(l, c => { c.voice.en = 'thalia'; });
  await sandboxRun(l, d, { type: 'discard' }, { talk: false });
  for (const reason of ['socket_close', 'newest_window']) {
    const found = await resolveSandbox({ env: envOf(l), identity, draft: d.id }), env = envOf(l), posted = [];
    const h = harness({ session: { interaction: found, sandbox: true, onRun: s => { posted.push(postRun(env, identity, s)); } } });
    await h.s.onText(noProject()); await until(() => h.calls.talker.length >= 1 && !h.s.busy());
    await h.s.end(false, reason); await Promise.all(posted);
  }
  await sandboxRun(l, d, { type: 'end' }, { start: false });
  const rows = runRows(l);
  assert.ok(rows.length >= 3, 'the zero-turn runs are recorded for observability: ' + rows.length);
  const refused = await publish(l, d);
  assert.equal(refused.status, 409); assert.match(refused.body.error, /found 0/);
});

test('ATL-68 review: a run with a turn and a spoken reply still counts, and a zero-second run does not', async () => {
  const l = lib(), d = await draft(l, c => { c.voice.en = 'thalia'; });
  await sandboxRun(l, d);
  const row = { config_source: 'draft', config_hash: d.hash, sandbox: 1, end_reason: 'client_end', counters: { turns: 2, replies: 2 } };
  insertRun(l, { role: 'system', tenant: TENANT, email: '' }, { ...row, duration_s: 0 });
  assert.equal((await publish(l, d)).status, 409, 'zero seconds does not count');
  insertRun(l, { role: 'system', tenant: TENANT, email: '' }, { ...row, duration_s: 40, counters: { turns: 0, replies: 1 } });
  insertRun(l, { role: 'system', tenant: TENANT, email: '' }, { ...row, duration_s: 40, counters: { turns: 2, replies: 0 } });
  const three = await publish(l, d);
  assert.equal(three.status, 409); assert.match(three.body.error, /found 1/, 'no turn or no reply does not count');
  insertRun(l, { role: 'system', tenant: TENANT, email: '' }, { ...row, duration_s: 40 });
  insertRun(l, { role: 'system', tenant: TENANT, email: '' }, { ...row, duration_s: 41 });
  assert.equal((await publish(l, d)).status, 200);
});

test('ATL-71: turning speech streaming on is an audio-path change: it needs three clean sandbox runs of the draft before it can be published', async () => {
  const l = lib(), d = await draft(l, c => { c.voice.streaming = true; });
  const none = await publish(l, d);
  assert.equal(none.status, 409); assert.match(none.body.error, /found 0/);
  await sandboxRun(l, d); await sandboxRun(l, d);
  assert.match((await publish(l, d)).body.error, /found 2/);
  await sandboxRun(l, d);
  assert.equal((await publish(l, d)).status, 200);
});
