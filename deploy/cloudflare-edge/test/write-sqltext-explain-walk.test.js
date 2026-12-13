// EXPLAIN QUERY PLAN is walked: the one statement it describes is not a second write,
// but a second verb, a nested write, or a trailing DROP after it is a write on both doors.
// Reworked from cursor #19. The VACUUM and REINDEX alias half of that PR is a policy change
// against write-v14-gap.test.js and is not applied here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library } from '../src/library.js';
import { hiddenWrite, isMutatingStatement, provenRead } from '../src/sql-text.js';
import { memorySql } from './sqlite.js';

const INSERT = "INSERT INTO refs (id, owner, title, status, revision, data, state) VALUES ('r2', 'ada@example.test', 'added', 'in_review', 1, '{}', '{}')";
const UPDATE = "UPDATE refs SET title = 'changed' WHERE id = 'r1'";
const DELETE = 'DELETE FROM refs';

// A second verb, a nested write, or a trailing verb after the explained statement: a hidden write.
const HIDDEN = [
  'EXPLAIN QUERY PLAN SELECT 1 DELETE FROM refs',
  'EXPLAIN QUERY PLAN SELECT 1 DROP TABLE refs',
  'EXPLAIN QUERY PLAN SELECT 1 ' + INSERT,
  'EXPLAIN QUERY PLAN SELECT 1 ' + UPDATE,
  'EXPLAIN QUERY PLAN DELETE FROM refs VACUUM',
  'EXPLAIN QUERY PLAN SELECT (DELETE FROM refs)',
  'EXPLAIN QUERY PLAN WITH x AS (DELETE FROM refs RETURNING id) SELECT 1',
  '/* x */ EXPLAIN QUERY PLAN DELETE FROM refs',
];
// One described statement only: a plan, never a second write.
const PLANS = [
  'EXPLAIN QUERY PLAN ' + DELETE,
  'EXPLAIN QUERY PLAN ' + INSERT,
  'EXPLAIN QUERY PLAN ' + UPDATE,
  'explain query plan delete from refs',
  'EXPLAIN QUERY PLAN /* c */ ' + UPDATE,
  'EXPLAIN QUERY PLAN SELECT 1',
  'EXPLAIN QUERY PLAN PRAGMA table_info(refs)',
];

test('EXPLAIN QUERY PLAN with a second or nested write verb is a hidden write', () => {
  const bad = [];
  for (const sql of HIDDEN) {
    if (hiddenWrite(sql) !== true) bad.push('hiddenWrite ' + sql);
    if (isMutatingStatement(sql) !== true) bad.push('mutating ' + sql);
    if (provenRead(sql) !== false) bad.push('provenRead ' + sql);
  }
  assert.deepEqual(bad, []);
});

test('EXPLAIN QUERY PLAN of one statement is not a hidden write', () => {
  const bad = [];
  for (const sql of PLANS) if (hiddenWrite(sql) !== false) bad.push('hiddenWrite ' + sql);
  assert.deepEqual(bad, []);
});

test('the primary door refuses a hidden write behind EXPLAIN QUERY PLAN and leaves the data alone', () => {
  const raw = memorySql();
  const lib = new Library(raw, { auditKey: 'synthetic-log-salt', now: () => '2026-11-17T05:00:00.000Z' });
  lib.recorded(() => lib.exec("INSERT INTO refs (id, owner, title, status, revision, data, state) VALUES ('r1', 'ada@example.test', 'kept', 'in_review', 1, '{}', '{}')"));
  const count = () => Number(raw.exec('SELECT COUNT(*) AS n FROM refs').toArray()[0].n);
  for (const sql of HIDDEN) {
    let code = 'ALLOW';
    try { lib.exec(sql); } catch (err) { code = err.code || 'ERR'; }
    assert.equal(code, 'SQL_DOOR', sql);
  }
  assert.equal(count(), 1);
});
