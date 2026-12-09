// ATL-114 problem B: the SQL text guard's verdict is cached per (door, statement). The cache must change nothing: same accept and
// same refusal (code and message) for every statement, a refused statement stays refused, and the cache is bounded.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Library } from './hold.js';
import { guardOf } from '../src/library.js';
import { memorySql } from './sqlite.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = dir => fs.readdirSync(dir).filter(f => /\.(js|mjs)$/.test(f)).map(f => fs.readFileSync(path.join(dir, f), 'utf8'));
const VERB = /^\s*(?:select|insert|update|delete|create|drop|alter|pragma|with|replace|explain|attach|detach|vacuum|reindex|analyze|begin|commit|rollback|savepoint|release)\b/i;
// Every string literal in the sources that looks like SQL (no interpolation), plus the statements the guard tests throw at it.
function literals(files) {
  const out = new Set();
  for (const text of files) {
    for (const m of text.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\$]|\\.|\$(?!\{))*)`/g)) {
      const body = (m[1] ?? m[2] ?? m[3]).replace(/\\n/g, '\n').replace(/\\'/g, "'").replace(/\\"/g, '"');
      if (VERB.test(body)) out.add(body);
    }
  }
  return [...out];
}
const SRC = literals(read(path.join(HERE, '..', 'src')));
const GUARD_TESTS = literals(fs.readdirSync(HERE).filter(f => /^write-.*\.test\.js$/.test(f)).map(f => fs.readFileSync(path.join(HERE, f), 'utf8')));
const ALL = [...new Set([...SRC, ...GUARD_TESTS])];
const DOORS = [
  { kind: undefined }, { kind: 'recorded' }, { kind: 'schema' }, { kind: 'registered', migration: 'CREATE INDEX IF NOT EXISTS a ON refs(id)' },
  { kind: 'housekeeping', reason: 'ref-index' }, { kind: 'housekeeping', reason: 'consent-retention' }, { kind: 'housekeeping', reason: 'vector-outbox' },
];
const make = () => { const raw = memorySql(); return { raw, lib: new Library(raw, { now: () => '2026-12-09T00:00:00.000Z', auditKey: 'k' }) }; };

test('the sources and the guard tests hold a real corpus of SQL strings', () => {
  assert.ok(SRC.length > 150, 'src statements: ' + SRC.length);
  assert.ok(GUARD_TESTS.length > 150, 'guard test statements: ' + GUARD_TESTS.length);
});

test('property: cached and uncached verdicts agree for every SQL string, in every door, on the first and the second call', () => {
  const { raw, lib } = make();
  let n = 0;
  for (const sql of ALL) for (const d of DOORS) {
    let expected, threw = null;
    try { expected = guardOf(sql, d.kind, d.reason, d.migration, raw); } catch (e) { threw = e; }
    for (let pass = 0; pass < 2; pass++) {
      if (threw) assert.throws(() => lib.guardVerdict(sql, d.kind, d.reason, d.migration), e => e.message === threw.message, JSON.stringify([sql, d]));
      else assert.deepEqual(lib.guardVerdict(sql, d.kind, d.reason, d.migration), expected, JSON.stringify([sql, d, pass]));
    }
    n++;
  }
  assert.ok(n > 1000, 'compared ' + n);
});

test('exec: a refused statement is refused with the same code on the second call and on the hundredth', () => {
  const { lib } = make();
  const BAD = ['PRAGMA writable_schema = 1', 'DELETE FROM audit', 'SELECT 1; DROP TABLE refs', 'UPDATE refs SET title = ? WHERE id = ?', 'ATTACH DATABASE \'x\' AS y', 'CREATE TRIGGER t AFTER INSERT ON refs BEGIN SELECT 1; END'];
  for (const sql of BAD) {
    const first = (() => { try { lib.exec(sql, 'a', 'b'); } catch (e) { return e; } return null; })();
    assert.ok(first, 'refused: ' + sql);
    for (let i = 0; i < 100; i++) {
      const again = (() => { try { lib.exec(sql, 'a', 'b'); } catch (e) { return e; } return null; })();
      assert.ok(again && again.code === first.code && again.message === first.message, 'still refused: ' + sql);
    }
  }
});

test('exec: the open-write check is read live, so a cached write verdict does not outlive the transaction it was first used in', () => {
  const { lib } = make();
  const q = "UPDATE refs SET title = 'x' WHERE id = ?";
  assert.throws(() => lib.exec(q, 'nope'), e => e.code === 'SQL_DOOR');
  lib.recorded(() => { lib.exec(q, 'nope'); });
  assert.throws(() => lib.exec(q, 'nope'), e => e.code === 'SQL_DOOR');
  // The same text under another door is judged on its own: housekeeping 'ref-index' does not list it.
  assert.throws(() => lib.housekeeping('ref-index', () => lib.exec(q, 'nope')), e => e.code === 'HOUSEKEEPING_SQL');
  lib.recorded(() => { lib.exec(q, 'nope'); });
});

test('the cache holds at most 2,000 verdicts and never changes an answer when it is cleared', () => {
  const { lib } = make();
  for (let i = 0; i < 5000; i++) lib.rows(`SELECT ${i} AS n FROM refs WHERE id = ?`, 'x');
  assert.ok(lib.guardCacheSize() <= 2000, 'size ' + lib.guardCacheSize());
  assert.throws(() => lib.exec('DELETE FROM audit'), e => e.code === 'SQL_DOOR');
  assert.deepEqual(lib.rows('SELECT 1 AS one'), [{ one: 1 }]);
});
