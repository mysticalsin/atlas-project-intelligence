// ATL-20: the approval outbox (exactly-once delivery mechanics). Fakes only: a fake target, an in-memory SQLite, no network.
// Delivery is at-least-once with an idempotency key; the receiver dedupes. Spotlight itself is ATL-21.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library } from './hold.js';
import { memorySql } from './sqlite.js';

const KEY = 'outbox-test-key';
const T0 = Date.UTC(2026, 11, 15, 9, 0, 0);

function world(options = {}) {
  const clock = { ms: T0 };
  const raw = options.raw || memorySql();
  const make = () => new Library(raw, { now: () => new Date(clock.ms).toISOString(), auditKey: KEY, ...options.lib });
  return { lib: make(), raw, clock, make };
}
const columns = raw => raw.exec("SELECT name FROM pragma_table_info('outbox') ORDER BY cid").toArray().map(r => r.name);

// ---- step 1: schema and migration ----
test('step 1: a new store has the outbox table with the planned columns and indexes', () => {
  const { raw } = world();
  assert.deepEqual(columns(raw), ['id', 'tenant', 'record_id', 'revision', 'target', 'op', 'payload_hash', 'idempotency_key', 'status', 'attempts', 'next_at', 'last_error', 'created_at', 'delivered_at']);
  const idx = raw.exec("SELECT name FROM pragma_index_list('outbox')").toArray().map(r => r.name);
  assert.ok(idx.includes('outbox_due'), 'the drain reads due rows by index');
});
test('step 1: an existing store without the table gets it on the next open', () => {
  const w = world();
  w.raw.exec('DROP TABLE outbox');
  assert.deepEqual(columns(w.raw), []);
  w.make();
  assert.equal(columns(w.raw).length, 14);
  const again = w.make();
  assert.ok(again, 'a second open is harmless');
});
test('step 1: the idempotency key is unique', () => {
  const { raw } = world();
  const put = () => raw.exec("INSERT INTO outbox (tenant, record_id, revision, target, op, payload_hash, idempotency_key, status, attempts, next_at, created_at) VALUES ('t', 'r', 1, 'fake', 'publish', 'h', 'fake:r:1:publish', 'pending', 0, 'x', 'x')");
  put();
  assert.throws(put, /UNIQUE/i);
});
