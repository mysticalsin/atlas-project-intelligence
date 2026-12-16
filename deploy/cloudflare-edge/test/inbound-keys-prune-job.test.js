// ATL-23 review fix M1: retention has its own maintenance job that works a backlog off in bounded slices on the same day.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library } from './hold.js';
import { memorySql } from './sqlite.js';
import * as maintenance from '../src/maintenance.js';
import * as outreach from '../src/outreach.js';
import * as inbound from '../src/inbound-keys.js';

const T = '11111111-1111-4111-8111-111111111111', DAY = 86400000;
const user = { email: 'atlas-cron', role: 'system', tenant: T, tenantEnforced: true };
const seedMany = (lib, n, at, tag) => lib.recorded(() => { for (let i = 0; i < n; i++) lib.exec('INSERT INTO inbound_keys (tenant, source, key, body_hash, status, response_status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', T, 'trigger', tag + String(i).padStart(8, '0'), 'a'.repeat(64), 'done', 201, at); });
const count = lib => lib.rows('SELECT COUNT(*) AS n FROM inbound_keys')[0].n;

test('inbound-keys-prune is a daily job; a slice deletes at most one batch and says not done while a full batch went', async () => {
  assert.ok(Object.hasOwn(maintenance.JOBS, 'inbound-keys-prune'));
  assert.ok(maintenance.ORDER.includes('inbound-keys-prune'));
  assert.equal(maintenance.JOBS['inbound-keys-prune'].every, DAY);
  const lib = new Library(memorySql(), { auditKey: 'synthetic-log-salt' });
  const old = new Date(Date.parse(lib.now()) - inbound.RETENTION_MS - DAY).toISOString();
  const total = inbound.PRUNE_BATCH * 2 + 300;
  seedMany(lib, total, old, 'old'); seedMany(lib, 5, lib.now(), 'new');
  const step = () => maintenance.JOBS['inbound-keys-prune'].step({ lib, env: {}, user, budget: { rows: 2000, ms: 200, gapMs: 1000 }, cursor: {}, now: lib.now() });
  const seen = [];
  for (let i = 0; i < 10; i++) { const before = count(lib), r = await step(); seen.push([before - count(lib), r.done]); if (r.done) break; }
  assert.deepEqual(seen, [[inbound.PRUNE_BATCH, false], [inbound.PRUNE_BATCH, false], [300, true]]);
  assert.equal(count(lib), 5, 'only the fresh keys remain');
});

test('drained as a job (as the alarm does), more than a day of expired keys is gone the same day, and the daily outreach job no longer prunes', async () => {
  const lib = new Library(memorySql(), { auditKey: 'synthetic-log-salt' });
  const old = new Date(Date.parse(lib.now()) - inbound.RETENTION_MS - DAY).toISOString();
  seedMany(lib, 1200, old, 'old'); seedMany(lib, 3, lib.now(), 'new');
  assert.deepEqual(outreach.daily(lib), {}, 'outreach.daily leaves keys to their own job');
  assert.equal(count(lib), 1203);
  const { errors } = await maintenance.drain(lib, user, { names: ['inbound-keys-prune'] });
  assert.deepEqual(errors, []);
  assert.equal(count(lib), 3);
});
