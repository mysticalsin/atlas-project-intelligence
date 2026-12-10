// Durable Object SQLite reads an unknown double-quoted name as a string literal (test/sqlite.js matches it).
// A dropped "commit" column must still read as TAMPERED at the write-time tail check, not as a commit mismatch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { memorySql } from './sqlite.js';
import { Library } from '../src/library.js';
import { verifyTail, verifyChain } from '../src/audit-chain.js';

const KEY = 'dqs-key';
const user = { email: 'ada@mantu.com', role: 'user', tenant: '11111111-1111-4111-8111-111111111111', tenantEnforced: true };
const REF = { title: 'Claims triage', stage: 'Production', sector: 'Insurance', answers: ['One.', 'Two.', 'Three.', 'Four.', 'Five.', 'Six.'] };

test('the test SQLite reads an unknown double-quoted name as a string, like a Durable Object', () => {
  const sql = memorySql();
  sql.exec('CREATE TABLE t (a INTEGER)');
  sql.exec('INSERT INTO t (a) VALUES (1)');
  assert.deepEqual(sql.exec('SELECT "missing" AS v FROM t').toArray(), [{ v: 'missing' }]);
});

test('a fresh store seals its chain on the first write, and a dropped commit column is TAMPERED at the tail check', async () => {
  const sql = memorySql();
  let n = 0;
  const lib = new Library(sql, { now: () => new Date(Date.UTC(2026, 11, 10, 0, 0, n++)).toISOString(), auditKey: KEY });
  await lib.upsert(user, { localId: 'one', reference: REF });
  const cols = sql.exec("SELECT name FROM pragma_table_info('audit')").toArray().map(r => r.name);
  for (const c of ['commit', 'prev_hash', 'hash']) assert.ok(cols.includes(c), c);
  assert.equal(verifyChain(sql, KEY, '').ok, true);
  assert.equal(verifyTail(sql, KEY, '').ok, true);
  sql.exec('DROP INDEX IF EXISTS audit_one_chain_start');
  sql.exec('ALTER TABLE audit DROP COLUMN "commit"');
  const tail = verifyTail(sql, KEY, '');
  assert.equal(tail.ok, false);
  assert.equal(tail.reason, 'TAMPERED');
});
