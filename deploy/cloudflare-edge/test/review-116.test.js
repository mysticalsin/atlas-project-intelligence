// Review of Cursor #116: the sentence hash that decides a duplicate grant is read in the same order as the latest
// receipt (rowid), not by `at`, which can step back when the object moves machines.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as privacy from '../src/privacy.js';
import { Library } from './hold.js';
import { memorySql } from './sqlite.js';

test('a voice grant after a text grant recorded with an earlier clock still gets its receipt', () => {
  const lib = new Library(memorySql(), { now: () => '2026-11-26T00:00:00.000Z' });
  const subject = 'ab'.repeat(16), purpose = privacy.RECEIPT_PURPOSES.find(p => privacy.textHash(p, 'text') !== privacy.textHash(p, 'voice'));
  const grant = (mode, now) => privacy.recordReceipts(lib, subject, [{ purpose, granted: true, mode }], { now }).recorded.length;
  assert.equal(grant('voice', '2026-11-25T10:00:00.000Z'), 1);
  assert.equal(grant('text', '2026-11-24T10:00:00.000Z'), 1);
  assert.equal(grant('voice', '2026-11-26T10:00:00.000Z'), 1, 'the latest receipt is the text one, so a voice grant is new');
  assert.equal(privacy.receiptsOf(lib, subject).length, 3);
});
