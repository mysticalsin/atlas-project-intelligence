// ATL-23 step 1: the inbound_keys table (tenant scoped, one row per Idempotency-Key), its registration and its bounded retention.
// Rows hold a hash of the key, a hash of the body, a status and a time. Never a body, an address or a name.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library, sqlOf } from './hold.js';
import { memorySql } from './sqlite.js';
import * as outreach from '../src/outreach.js';
import * as inbound from '../src/inbound-keys.js';
import { PLAN, NOT_COPIED } from '../src/migration-plan.js';

const T = '11111111-1111-4111-8111-111111111111', H = c => c.repeat(64);
const DAY = 86400000;
const make = () => { const lib = new Library(memorySql(), { auditKey: 'synthetic-log-salt' }); return { lib, sql: sqlOf(lib) }; };
const seed = (lib, tenant, source, key, at, status = 'done') =>
  lib.recorded(() => lib.exec('INSERT INTO inbound_keys (tenant, source, key, body_hash, status, response_status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', tenant, source, key, H('a'), status, 201, at));
const count = lib => lib.rows('SELECT COUNT(*) AS n FROM inbound_keys')[0].n;

test('the table exists on a fresh library with exactly the planned columns, and one key is one row per tenant and source', () => {
  const { lib } = make();
  assert.deepEqual(lib.rows("SELECT name FROM pragma_table_info('inbound_keys') ORDER BY cid").map(r => r.name),
    ['tenant', 'source', 'key', 'body_hash', 'status', 'response_status', 'created_at']);
  seed(lib, T, 'trigger', H('1'), lib.now());
  assert.throws(() => seed(lib, T, 'trigger', H('1'), lib.now()), /UNIQUE/i, 'the same key twice in one tenant and source');
  seed(lib, T, 'directory', H('1'), lib.now()); // another source may reuse a key
  seed(lib, '22222222-2222-4222-8222-222222222222', 'trigger', H('1'), lib.now()); // another tenant may reuse a key
  assert.equal(count(lib), 3);
});

test('the migration plan decides the table: it is copied, with its tenant column as the scope', () => {
  const entry = PLAN.find(e => e.table === 'inbound_keys');
  assert.ok(entry, 'inbound_keys is in the plan');
  assert.equal(entry.kind, 'col'); assert.equal(entry.by, 'tenant');
  assert.equal(Object.hasOwn(NOT_COPIED, 'inbound_keys'), false);
});

test('prune: keys older than the retention go, in a bounded batch; younger keys stay', () => {
  const { lib } = make();
  const now = Date.parse('2026-12-15T06:00:00.000Z'), at = ms => new Date(now - ms).toISOString();
  for (let i = 0; i < 12; i++) seed(lib, T, 'trigger', H(i.toString(16)) .slice(0, 60) + String(i).padStart(4, '0'), at(inbound.RETENTION_MS + DAY + i));
  for (let i = 0; i < 3; i++) seed(lib, T, 'trigger', 'fresh' + String(i).padStart(59, '0'), at(DAY * i));
  assert.equal(inbound.RETENTION_MS, 7 * DAY);
  assert.equal(inbound.prune(lib, new Date(now).toISOString(), 5), 5, 'one batch');
  assert.equal(count(lib), 10);
  assert.equal(inbound.prune(lib, new Date(now).toISOString(), 5), 5);
  assert.equal(inbound.prune(lib, new Date(now).toISOString(), 5), 2);
  assert.equal(inbound.prune(lib, new Date(now).toISOString(), 5), 0);
  assert.equal(count(lib), 3);
  assert.ok(inbound.PRUNE_BATCH > 0 && inbound.PRUNE_BATCH <= 1000, 'the default batch is bounded');
});

test('the daily outreach job prunes old keys and reports the count only when there is one', () => {
  const { lib } = make();
  assert.deepEqual(outreach.daily(lib), {});
  seed(lib, T, 'trigger', H('b'), new Date(Date.parse(lib.now()) - inbound.RETENTION_MS - DAY).toISOString());
  seed(lib, T, 'trigger', H('c'), lib.now());
  assert.deepEqual(outreach.daily(lib), { inboundKeysPruned: 1 });
  assert.equal(count(lib), 1);
  assert.deepEqual(outreach.daily(lib), {});
});
