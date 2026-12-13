// Empty, whitespace-only, bare-semicolon and comment-only SQL prepares no statement. node:sqlite then
// throws ERR_INVALID_STATE ("statement has been finalized") from sourceSQL. The door answers SQL_EMPTY
// and changes nothing; the native error never leaves sql-tail.js. Reworked from cursor #27.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library } from '../src/library.js';
import { sqliteRemainder } from '../src/sql-tail.js';
import { memorySql } from './sqlite.js';

const SEED = "INSERT INTO refs (id, owner, title, status, revision, data, state) VALUES ('r1', 'ada@example.test', 't', 'in_review', 1, '{}', '{}')";
const NOISE = ['', ' ', '  \n\t ', ';', ';;', ' ; ', '-- c', '-- c\n', '/* c */', '/* c */;', '/* a */ -- b\n ;'];

function seeded() {
  const raw = memorySql();
  const lib = new Library(raw, { auditKey: 'synthetic-log-salt', now: () => '2026-11-20T22:00:00.000Z' });
  lib.recorded(() => lib.exec(SEED));
  const state = () => JSON.stringify(raw.exec('SELECT (SELECT COUNT(*) FROM refs) AS r, (SELECT COUNT(*) FROM audit) AS a').toArray());
  return { lib, state };
}

test('empty and comment-only SQL is SQL_EMPTY on every door and changes no row', () => {
  const { lib, state } = seeded();
  const before = state();
  for (const sql of NOISE) {
    for (const run of [() => lib.exec(sql), () => lib.recorded(() => lib.exec(sql))]) {
      let err;
      try { run(); } catch (e) { err = e; }
      assert.ok(err, JSON.stringify(sql));
      assert.equal(err.code, 'SQL_EMPTY', JSON.stringify(sql) + ' ' + err.code + ' ' + err.message);
      assert.notEqual(err.code, 'ERR_INVALID_STATE');
    }
  }
  assert.equal(state(), before);
});

test('sqliteRemainder throws SQL_EMPTY, never the native error, and keeps real tails', () => {
  for (const sql of NOISE) assert.throws(() => sqliteRemainder(sql), { code: 'SQL_EMPTY' }, JSON.stringify(sql));
  assert.equal(sqliteRemainder('SELECT 1'), '');
  assert.equal(sqliteRemainder('/* c */ SELECT 1; -- x'), ' -- x');
});

test('a comment in front of a real verb is still that verb', () => {
  const { lib } = seeded();
  assert.equal(lib.exec('/* c */ SELECT 1 AS n').toArray()[0].n, 1);
  lib.recorded(() => lib.exec('-- note\nDELETE FROM refs'));
  assert.equal(Number(lib.exec('SELECT COUNT(*) AS n FROM refs').toArray()[0].n), 0);
});

// Cursor #27: preparing an empty or comment-only string leaves a finalized statement handle that segfaults
// node:sqlite at process exit (about 1 run in 3). No door may prepare one, including the test stand-in.
test('no empty or comment-only string is ever handed to node:sqlite prepare', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { preparesNoStatement } = await import('../src/sql-tail.js');
  const real = DatabaseSync.prototype.prepare, seen = [];
  DatabaseSync.prototype.prepare = function (text, ...rest) { if (preparesNoStatement(String(text))) seen.push(text); return real.call(this, text, ...rest); };
  try {
    const { lib } = seeded();
    for (const sql of NOISE) for (const run of [() => lib.exec(sql), () => lib.recorded(() => lib.exec(sql))]) { try { run(); } catch { /* SQL_EMPTY is asserted above */ } }
    for (const sql of NOISE) { try { sqliteRemainder(sql); } catch { /* SQL_EMPTY */ } }
  } finally { DatabaseSync.prototype.prepare = real; }
  assert.deepEqual(seen, []);
});

test('Cursor #27 SQL_EMPTY is a client error (400), not a server error', () => {
  for (const sql of NOISE) assert.throws(() => sqliteRemainder(sql), { code: 'SQL_EMPTY', status: 400 }, JSON.stringify(sql));
  const { lib } = seeded();
  assert.throws(() => lib.exec(' ; '), e => e.code === 'SQL_EMPTY' && e.status === 400);
});
