// Erasing a person also rewrites what OTHER people's stories say about them. Both sign-in addresses count, case does not matter,
// free text and every stored revision shape are covered, and a longer address or another tenant is left alone. Synthetic addresses only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library, sqlOf } from './hold.js';
import { memorySql } from './sqlite.js';
import { eraseMine } from '../src/subject-rights.js';

const TENANT = 'abcdefab-cdef-4abc-8def-0123456789ab';
const OTHER = 'bbbbbbbb-cccc-4ddd-8eee-ffff00001111';
const STAMP = '2026-11-21T00:00:00.000Z';
const person = (email, tenant = TENANT, mail = email) => ({ email, mail, role: 'user', tenant, tenantEnforced: true });
const fresh = () => new Library(memorySql(), { now: () => STAMP });
const story = (title, extra = {}) => ({
  title, consultant: { name: 'Kim Example', role: 'Lead' },
  answers: ['The queue was slow.', 'I owned the routing change.', 'We kept a manual fallback.', 'The board moved.', 'The dashboard export.', 'A similar desk.'], ...extra,
});
const SUBJ = 'ab'.repeat(16);

test('a mixed-case mention in free text and a mention of the second sign-in address are both erased', async () => {
  const lib = fresh();
  const saved = await lib.upsert(person('kim@example.test'), {
    localId: 'case',
    reference: story('Case', { answers: ['Mail Ada@Example.TEST and keep ada@example.test.au.', 'Also ada.alt@example.test owned it.', '', '', '', ''] }),
  });
  eraseMine(lib, person('ada@example.test', TENANT, 'ada.alt@example.test'), SUBJ);
  const live = JSON.stringify(lib.row(saved.id).data);
  assert.equal(live.includes('Ada@Example.TEST'), false);
  assert.equal(live.includes('ada.alt@example.test'), false);
  assert.equal(live.includes('ada@example.test.au'), true, 'a longer address is not the subject');
});

test('a sentence, sheet fields and a revision are scrubbed, another tenant is not', async () => {
  const lib = fresh();
  const sentence = 'Mail ada@example.test about the dashboard, and leave ada@example.test.au alone.';
  const saved = await lib.upsert(person('kim@example.test'), {
    localId: 'sheet',
    reference: story('Sheet', { answers: [sentence, '', '', '', '', ''], sheet: { exec: { contacts: 'ada@example.test' }, sections: { team: 'Lead ada@example.test' } } }),
  });
  sqlOf(lib).exec('INSERT INTO revisions (id, revision, data, author, at) VALUES (?, 2, ?, ?, ?)', saved.id, JSON.stringify({ note: 'see ada@example.test' }), 'kim@example.test', STAMP);
  const other = await lib.upsert(person('kim@example.test', OTHER), { localId: 'other-tenant', reference: story('Other', { answers: [sentence, '', '', '', '', ''] }) });
  eraseMine(lib, person('ada@example.test'), SUBJ);
  const live = JSON.stringify(lib.row(saved.id).data);
  assert.equal(live.includes('ada@example.test.au'), true);
  assert.equal(live.replaceAll('ada@example.test.au', '').includes('ada@example.test'), false);
  const revision = sqlOf(lib).exec('SELECT data FROM revisions WHERE id = ? AND revision = 2', saved.id).toArray()[0];
  assert.equal(String(revision.data).includes('ada@example.test'), false);
  assert.equal(JSON.stringify(lib.row(other.id).data).includes('ada@example.test'), true);
});

test('an address that only an earlier, non-object revision holds is erased', async () => {
  const lib = fresh();
  const saved = await lib.upsert(person('kim@example.test'), { localId: 'rev', reference: story('Revision') });
  const sql = sqlOf(lib);
  sql.exec('INSERT INTO revisions (id, revision, data, author, at) VALUES (?, 2, ?, ?, ?)', saved.id, JSON.stringify('mail ada@example.test please'), 'kim@example.test', STAMP);
  sql.exec('INSERT INTO revisions (id, revision, data, author, at) VALUES (?, 3, ?, ?, ?)', saved.id, JSON.stringify(['ada@example.test is here']), 'kim@example.test', STAMP);
  eraseMine(lib, person('ada@example.test'), SUBJ);
  const revisions = sql.exec('SELECT data FROM revisions WHERE id = ? ORDER BY revision', saved.id).toArray();
  assert.equal(revisions.some(row => String(row.data).includes('ada@example.test')), false);
});

test('an erasure with nothing to remove still returns erased', () => {
  assert.equal(eraseMine(fresh(), person('ada@example.test'), SUBJ).erased, true);
});

test('a character whose lower case is longer (Turkish dotted I) does not shift the match off the address', async () => {
  const lib = fresh();
  const saved = await lib.upsert(person('kim@example.test'), {
    localId: 'dotted',
    reference: story('Dotted', { answers: ['İİ ada@example.test owned it.', 'İ ADA@example.test too.', '', '', '', ''] }),
  });
  eraseMine(lib, person('ada@example.test'), SUBJ);
  const live = JSON.stringify(lib.row(saved.id).data).toLowerCase();
  assert.equal(live.includes('ada@example.test'), false);
  assert.equal(live.includes('a[') || live.includes(' a\\u'), false, 'no stray first letter is left');
});
