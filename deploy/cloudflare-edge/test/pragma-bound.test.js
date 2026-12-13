// pragma_table_info takes its table as a bound argument. A spliced name is the spelling the sql-bound guard did not see.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Library } from './hold.js';
import { memorySql } from './sqlite.js';
import { ensure as ensureProfile, quarantineReport } from '../src/profile.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '../src');
// Matches pragma_table_info('${x}'), pragma_table_info('" + x and pragma_table_info(' + x.
const SPLICE = /pragma_table_info\(\s*(?:'(?:\$\{|['"]\s*\+)|["'`]\s*\+|`\$\{)/;

test('no source file splices a table name into pragma_table_info', () => {
  const hits = [];
  for (const file of readdirSync(SRC).filter(name => name.endsWith('.js'))) {
    readFileSync(join(SRC, file), 'utf8').split('\n').forEach((line, i) => { if (SPLICE.test(line)) hits.push(`${file}:${i + 1}`); });
  }
  assert.deepEqual(hits, []);
});

test('the bound pragma still reads primary keys and tenant columns', () => {
  const lib = new Library(memorySql(), { now: () => '2026-11-21T00:00:00.000Z' });
  ensureProfile(lib);
  assert.equal(typeof quarantineReport(lib).blankProfiles, 'number');
  assert.deepEqual(lib.rows('SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk', 'directory').map(r => r.name), ['key', 'source', 'tenant']);
});
