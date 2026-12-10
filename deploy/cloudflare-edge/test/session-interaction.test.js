// ATL-66 (record and pin) and ATL-64 (consume): how a Session uses the interaction config it was handed. The config is resolved once, by
// the Interview Durable Object (interaction-runtime.js), and pinned: the Session never asks again.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DEFAULT_V0, hashConfig } from '../src/interaction.js';
import { resolveInteraction } from '../src/interaction-runtime.js';

import { clone, PROJECT, START, frames, interaction, until, harness } from './interaction-harness.js';


test('ATL-66: the interaction metric is emitted once with version, hash8, source and ms, and every metric carries the version', async () => {
  const ix = await interaction(c => { c.persona.challenge = 'Push gently.'; });
  const h = harness({ session: { interaction: ix } });
  const m = h.metrics.filter(x => x.name === 'interaction');
  assert.equal(m.length, 1);
  assert.deepEqual([m[0].version, m[0].hash8, m[0].source, m[0].ms], [1, ix.hash.slice(0, 8), 'published', 7]);
  assert.deepEqual(Object.keys(m[0]).sort(), ['cv', 'hash8', 'ms', 'name', 'sid', 'source', 'version']);
  assert.equal(m[0].cv, 1);
  assert.ok(!JSON.stringify(m[0]).includes('tenant'));
  await h.s.onText(START());
  await until(() => h.calls.talker.length >= 1);
  assert.ok(h.metrics.filter(x => x.name !== 'interaction').every(x => x.cv === 1));
});

test('ATL-66: no config handed in keeps the pre-Studio recording: version 0, source default, no interaction metric', async () => {
  const h = harness();
  assert.equal(h.metrics.filter(x => x.name === 'interaction').length, 0);
  assert.deepEqual([h.s.configVersion, h.s.configSource, h.s.configHash], [0, 'default', '']);
});

test('ATL-66: the notes event and the run summary record config {version, hash}', async () => {
  const ix = await interaction(c => { c.persona.challenge = 'Push gently.'; });
  const h = harness({ session: { interaction: ix } });
  await h.s.onText(START());
  await until(() => h.calls.talker.length >= 1);
  await h.s.end(true, 'client_end');
  const notes = h.events.find(e => e.type === 'notes');
  assert.deepEqual(notes.config, { version: 1, hash: ix.hash });
  assert.equal(h.runs.length, 1);
  assert.deepEqual([h.runs[0].config_version, h.runs[0].config_source, h.runs[0].config_hash], [1, 'published', ix.hash]);
});

test('ATL-66: the notes event records the config when capture is off too', async () => {
  const ix = await interaction(null, { version: 2, source: 'last-known-good' });
  const h = harness({ session: { interaction: ix } });
  await h.s.onText(START({ capture: false }));
  await h.s.end(true, 'client_end');
  assert.deepEqual(h.events.find(e => e.type === 'notes').config, { version: 2, hash: ix.hash });
});

test('ATL-66: pinned for the whole session; a publish mid-session reaches the next interview only', async () => {
  const lib = { data: clone(DEFAULT_V0), version: 1 };
  lib.data.persona.challenge = 'First version challenge.';
  const serve = async () => new Response(JSON.stringify({ version: lib.version, hash: await hashConfig(lib.data), data: lib.data }));
  const env = { LIBRARY: { idFromName: n => n, get: () => ({ fetch: serve }) } };
  const resolveNow = () => resolveInteraction({ env, identity: { user: 'u', tenant: '' }, storage: null });
  const first = await resolveNow();
  const h = harness({ session: { interaction: first } });
  await h.s.onText(START());
  await until(() => h.calls.talker.length >= 1);
  lib.version = 2; lib.data = clone(DEFAULT_V0); lib.data.persona.challenge = 'Second version challenge.'; // published while the interview runs
  await until(() => !h.s.busy());
  await h.speak();
  await until(() => h.calls.talker.length >= 2);
  await h.s.end(true, 'client_end');
  assert.deepEqual([h.runs[0].config_version, h.runs[0].config_hash], [1, first.hash]);
  assert.deepEqual(h.events.find(e => e.type === 'notes').config, { version: 1, hash: first.hash });
  const next = await resolveNow();
  assert.deepEqual([next.version, next.data.persona.challenge], [2, 'Second version challenge.']);
});

test('ATL-66: the Interview Durable Object resolves before the socket is accepted and hands the Session the pinned result (source check; workerd is not available in the unit tests)', () => {
  const src = fs.readFileSync(new URL('../src/worker.js', import.meta.url), 'utf8');
  const at = (re) => src.search(re);
  assert.ok(at(/resolveInteraction\(/) > 0, 'worker.js calls resolveInteraction');
  assert.ok(at(/resolveInteraction\(/) < at(/new WebSocketPair\(\)/), 'resolution happens before the socket is accepted, so no client message can arrive before the listener exists');
  assert.match(src, /interaction,\s*\n?/);
  assert.match(src, /this\.ctx\.storage/);
});
