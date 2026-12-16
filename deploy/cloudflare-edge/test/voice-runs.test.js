// ATL-61: voice_runs (one numbers-only summary per session), its system-only write, retention, erasure, the admin aggregate and the sandbox publish gate.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library, sqlOf } from './hold.js';
import { libraryRoutes } from '../src/library-routes.js';
import { memorySql } from './sqlite.js';
import * as studio from '../src/studio.js';
import * as runs from '../src/voice-runs.js';
import { personaKeySync, recordUsage } from '../src/telemetry.js';
import { DEFAULT_V0, hashConfig } from '../src/interaction.js';

const TENANT = '11111111-1111-4111-8111-111111111111', OTHER = '22222222-2222-4222-8222-222222222222';
const fresh = (start = Date.UTC(2026, 11, 9, 10, 0, 0)) => new Library(memorySql(), { now: (() => { let n = 0; return () => new Date(start + 1000 * n++).toISOString(); })() });
const system = (tenant = TENANT, email = 'tid:oid-1') => ({ email, role: 'system', tenant, tenantEnforced: true });
const summary = (extra = {}) => ({ config_version: 0, config_source: 'default', config_hash: '', sandbox: 0, mode: 'full', stt_model: '@cf/deepgram/nova-3', tts_voice: 'asteria', talker_model: 'talker-x',
  duration_s: 300, end_reason: 'client_end', stop_code: '', p50_gap_ms: 900, p95_gap_ms: 2000, p50_first_audio_ms: 700, counters: { turns: 5, replies: 6, barge_ins: 1, stalls: {} }, ...extra });
async function call(lib, method, path, { role = 'admin', email = 'admin@mantu.com', tenant = TENANT, body } = {}) {
  const headers = { 'x-atlas-user': email, 'x-atlas-role': role, 'x-atlas-email': role === 'system' ? '' : email, 'x-atlas-tenant': tenant, 'x-atlas-tenant-enforced': '1' };
  const init = { method, headers };
  if (method === 'POST') { headers['content-type'] = 'application/json'; init.body = JSON.stringify(body ?? {}); }
  const res = await libraryRoutes(new Request('https://atlas.test/api/library/' + path, init), lib, { env: {} });
  return { status: res.status, body: await res.json() };
}
const count = lib => { runs.ensure(lib); return lib.rows('SELECT COUNT(*) AS n FROM voice_runs')[0].n; };

test('insert is for the system role only, through the function and the route', async () => {
  const lib = fresh();
  for (const role of ['admin', 'user', 'reviewer', 'external']) assert.throws(() => runs.insertRun(lib, { ...system(), role }, summary()), /interview service/, role);
  assert.equal(count(lib), 0);
  for (const role of ['admin', 'user']) assert.equal((await call(lib, 'POST', 'voice-runs', { role, body: summary() })).status, 403, role);
  assert.equal(count(lib), 0);
  const ok = await call(lib, 'POST', 'voice-runs', { role: 'system', body: summary() });
  assert.equal(ok.status, 201, JSON.stringify(ok.body)); assert.equal(count(lib), 1);
});

test('insert clamps and validates every field: numbers, enums, hex, bounded JSON', () => {
  const lib = fresh();
  runs.insertRun(lib, system(), summary({ config_version: -5, config_source: 'hacker', sandbox: 'yes', mode: 'x', stt_model: 'bad model <script>', tts_voice: 'a'.repeat(500), talker_model: 'ok-model',
    duration_s: 1e12, end_reason: 'Alex said SECRET', stop_code: 'free text here', p50_gap_ms: 'NaN', p95_gap_ms: -3, p50_first_audio_ms: 12.7, config_hash: 'not-hex',
    counters: { turns: 'many', replies: 1e12, barge_ins: -4, stalls: { synthesizing: 2, 'Alex SECRET': 9 }, secret_text: 'SECRET', echo_ignored: 2 } }));
  const r = lib.rows('SELECT * FROM voice_runs')[0];
  assert.equal(r.config_version, 0); assert.equal(r.config_source, 'default'); assert.equal(r.sandbox, 0); assert.equal(r.mode, 'full');
  assert.equal(r.stt_model, ''); assert.equal(r.tts_voice, ''); assert.equal(r.talker_model, 'ok-model');
  assert.ok(r.duration_s <= 172800); assert.equal(r.end_reason, 'other'); assert.equal(r.stop_code, '');
  assert.equal(r.p50_gap_ms, null); assert.equal(r.p95_gap_ms, 0); assert.equal(r.p50_first_audio_ms, 13); assert.equal(r.config_hash, '');
  const c = JSON.parse(r.counters);
  assert.equal(c.turns, 0); assert.ok(c.replies <= 1e9); assert.equal(c.barge_ins, 0); assert.equal(c.echo_ignored, 2);
  assert.deepEqual(c.stalls, { synthesizing: 2 }); assert.ok(!('secret_text' in c));
  assert.ok(!JSON.stringify(lib.rows('SELECT * FROM voice_runs')).includes('SECRET'));
  assert.ok(r.counters.length <= 4096);
});

test('the persona is the telemetry pseudonym, never the raw identity; the tenant comes from the identity', () => {
  const lib = fresh(); runs.insertRun(lib, system(TENANT, 'Ada@Example.test'), summary());
  const r = lib.rows('SELECT * FROM voice_runs')[0];
  assert.equal(r.persona, personaKeySync({ tenant: TENANT, email: 'Ada@Example.test' })); assert.equal(r.tenant, TENANT);
  assert.ok(!JSON.stringify(r).toLowerCase().includes('ada@example'));
});

test('privacy delete removes that persona\'s voice runs and only theirs', async () => {
  const lib = fresh();
  const me = { email: 'ada@example.test', role: 'user', tenant: TENANT, tenantEnforced: true };
  runs.insertRun(lib, system(TENANT, me.email), summary()); runs.insertRun(lib, system(TENANT, me.email), summary());
  runs.insertRun(lib, system(TENANT, 'bob@example.test'), summary()); runs.insertRun(lib, system(OTHER, me.email), summary());
  const res = await libraryRoutes(new Request('https://atlas.test/api/library/privacy/delete', { method: 'POST', body: '{}',
    headers: { 'x-atlas-user': me.email, 'x-atlas-role': 'user', 'x-atlas-email': me.email, 'x-atlas-tenant': TENANT, 'x-atlas-tenant-enforced': '1' } }), lib,
    { env: { DATA_MODE: 'production', ORIGIN: 'https://atlas.test', CSRF_SECRET: 's' } });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.outcomes.find(o => o.store === 'voice-runs').removed, 2);
  assert.equal(count(lib), 2);
  assert.deepEqual(lib.rows('SELECT DISTINCT persona FROM voice_runs ORDER BY persona').map(x => x.persona).sort(),
    [personaKeySync({ tenant: TENANT, email: 'bob@example.test' }), personaKeySync({ tenant: OTHER, email: me.email })].sort());
});

test('subject erasure through eraseTelemetryFor also removes the persona\'s voice runs', async () => {
  const { eraseTelemetryFor } = await import('../src/operate.js');
  const lib = fresh(); const me = { email: 'ada@example.test', tenant: TENANT };
  await recordUsage(lib, me, { kind: 'usage' }); runs.insertRun(lib, system(TENANT, me.email), summary());
  assert.equal(lib.recorded(() => eraseTelemetryFor(lib, me)), 1); assert.equal(count(lib), 0);
});

test('retention: the telemetry purge route also purges voice runs older than the same days, for that tenant only', async () => {
  const lib = fresh(Date.UTC(2026, 11, 9, 10, 0, 0));
  runs.insertRun(lib, system(TENANT), summary()); runs.insertRun(lib, system(TENANT), summary()); runs.insertRun(lib, system(OTHER), summary());
  sqlOf(lib).exec("UPDATE voice_runs SET at = '2020-01-01T00:00:00.000Z' WHERE id IN (SELECT id FROM voice_runs WHERE tenant = ? LIMIT 1)", TENANT);
  sqlOf(lib).exec("UPDATE voice_runs SET at = '2020-01-01T00:00:00.000Z' WHERE tenant = ?", OTHER);
  assert.throws(() => runs.purgeVoiceRuns(lib, 180, { role: 'admin', tenant: '', tenantEnforced: true }), /verified tenant/);
  const r = await call(lib, 'POST', 'privacy/purge-telemetry');
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.voiceRuns, 1);
  assert.equal(count(lib), 2, 'the recent run and the other tenant\'s old run stay');
});

test('admin runs aggregate: 403 for a non-admin, per config version p50/p95, completion, stalls and end reasons', async () => {
  const lib = fresh();
  for (const role of ['user', 'reviewer']) assert.equal((await call(lib, 'GET', 'admin/studio/runs', { role })).status, 403, role);
  assert.notEqual((await call(lib, 'GET', 'admin/studio/runs', { role: 'system' })).status, 200, 'the interview service cannot read the admin aggregate');
  const add = (v, extra) => runs.insertRun(lib, system(), summary({ config_version: v, ...extra }));
  add(1, { p50_gap_ms: 800, p95_gap_ms: 1500, counters: { turns: 1, stalls: { synthesizing: 1 } } });
  add(1, { p50_gap_ms: 1000, p95_gap_ms: 2500, end_reason: 'mic_silence', counters: { turns: 1, stalls: { synthesizing: 2, waiting_floor: 1 } } });
  add(1, { p50_gap_ms: 1200, p95_gap_ms: 3500, end_reason: 'wrap_up' });
  add(1, { p50_gap_ms: null, p95_gap_ms: null, end_reason: 'wrap_up' });
  add(2, { p50_gap_ms: 500, p95_gap_ms: 900 });
  add(2, { sandbox: 1, end_reason: 'mic_silence' });
  const r = await call(lib, 'GET', 'admin/studio/runs');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const v1 = r.body.versions.find(x => x.configVersion === 1), v2 = r.body.versions.find(x => x.configVersion === 2);
  assert.equal(v1.runs, 4); assert.equal(v1.completedPct, 75);
  assert.equal(v1.p50GapMs, 1000); assert.equal(v1.p95GapMs, 3500);
  assert.deepEqual(v1.stalls, { synthesizing: 3, waiting_floor: 1 });
  assert.deepEqual(v1.topEndReasons[0], { reason: 'wrap_up', count: 2 });
  assert.equal(v2.runs, 1, 'sandbox runs are excluded by default'); assert.equal(v2.completedPct, 100);
  const sb = await call(lib, 'GET', 'admin/studio/runs?sandbox=1');
  assert.deepEqual(sb.body.versions.map(x => [x.configVersion, x.runs, x.completedPct]), [[2, 1, 0]]);
  const none = await call(lib, 'GET', 'admin/studio/runs?from=2030-01-01T00:00:00.000Z');
  assert.deepEqual(none.body.versions, []);
  assert.ok(!JSON.stringify(r.body).includes('@'), 'numbers and labels only');
});

test('sandboxRunsFor counts only clean sandbox runs of that exact draft hash', async () => {
  const lib = fresh(), h = await hashConfig(DEFAULT_V0), other = 'b'.repeat(64);
  assert.equal(await studio.sandboxRunsFor(lib, h), 0);
  const add = extra => runs.insertRun(lib, system(), summary({ sandbox: 1, config_hash: h, ...extra }));
  add({}); add({ end_reason: 'wrap_up' });
  add({ end_reason: 'mic_silence' }); add({ end_reason: 'error_voice-unavailable' }); add({ end_reason: 'voice_unavailable' }); add({ end_reason: 'bogus' });
  add({ config_hash: other }); add({ sandbox: 0 });
  assert.equal(await studio.sandboxRunsFor(lib, h), 2);
  assert.equal(await studio.sandboxRunsFor(lib, other), 1);
  assert.equal(await studio.sandboxRunsFor(lib, 'c'.repeat(64)), 0);
});

test('postRun posts the summary as the system role, never throws, and the stored row holds only the pseudonym', async () => {
  const lib = fresh(); const seen = [];
  const env = { LIBRARY: { idFromName: n => n, get: () => ({ fetch: async req => { seen.push(req); return libraryRoutes(req, lib, { env: {} }); } }) } };
  const identity = { user: 'tid:oid-9', role: 'user', mail: 'ada@example.test', tenant: TENANT, tenantEnforced: true };
  assert.equal(await runs.postRun(env, identity, summary()), true);
  assert.equal(seen[0].headers.get('x-atlas-role'), 'system'); assert.equal(seen[0].headers.get('x-atlas-email'), '');
  assert.equal(count(lib), 1);
  assert.ok(!JSON.stringify(lib.rows('SELECT * FROM voice_runs')).includes('ada@example'));
  assert.equal(await runs.postRun({ LIBRARY: { idFromName: n => n, get: () => ({ fetch: async () => { throw new Error('down'); } }) } }, identity, summary()), false);
  assert.equal(await runs.postRun({}, identity, summary()), false);
});

test('voice_runs holds the config_hash column (a documented deviation from the decision table)', () => {
  const lib = fresh(); runs.ensure(lib);
  assert.ok(lib.rows("SELECT name FROM pragma_table_info('voice_runs')").some(c => c.name === 'config_hash'));
  void sqlOf;
});

test('ATL-66: the sources the resolver reports (published, last-known-good, v0) are recorded as sent; anything else is default', () => {
  const lib = fresh();
  for (const src of ['published', 'last-known-good', 'v0', 'draft', 'hacker']) runs.insertRun(lib, system(), summary({ config_source: src }));
  assert.deepEqual(lib.rows('SELECT config_source FROM voice_runs ORDER BY rowid').map(r => r.config_source), ['published', 'last-known-good', 'v0', 'draft', 'default']);
});

test('ATL-71: counters.streamed is stored as 0 or 1 (did the run stream its speech), so Voice health can compare first-audio times', () => {
  const lib = fresh();
  for (const streamed of [1, 0, 7, 'yes', undefined]) runs.insertRun(lib, system(), summary({ counters: { turns: 1, replies: 1, ...(streamed === undefined ? {} : { streamed }) } }));
  assert.deepEqual(lib.rows('SELECT counters FROM voice_runs ORDER BY rowid').map(r => JSON.parse(r.counters).streamed), [1, 0, 0, 0, 0]);
});

test('ATL-73: turn_engine and counters.flux_turns are stored only for a run that wanted Flux; a plain classic run keeps its counters exactly as before', () => {
  const lib = fresh();
  for (const [turn_engine, flux_turns] of [['flux-en', 4], ['flux-en>classic', 0], ['classic', 0], ['hacker', 9], [undefined, undefined]]) runs.insertRun(lib, system(), summary({ turn_engine, counters: { turns: 1, replies: 1, ...(flux_turns === undefined ? {} : { flux_turns }) } }));
  const rows = lib.rows('SELECT counters FROM voice_runs ORDER BY rowid').map(r => JSON.parse(r.counters));
  assert.deepEqual(rows.map(r => r.turn_engine), ['flux-en', 'flux-en>classic', undefined, undefined, undefined]);
  assert.deepEqual(rows.map(r => r.flux_turns), [4, 0, undefined, undefined, undefined]);
  assert.deepEqual(Object.keys(rows[2]).sort(), Object.keys(JSON.parse(lib.rows('SELECT counters FROM voice_runs ORDER BY rowid')[4].counters)).sort(), 'a classic row has the same keys as a row with no engine at all');
});
