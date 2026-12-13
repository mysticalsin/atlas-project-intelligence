'use strict';
// A second save of the same candidate note must not append the paragraph again.
// appendSections is read out of src/app.js, which is not a module.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('fs'), path = require('path');
const src = fs.readFileSync(path.join(__dirname, '../src/app.js'), 'utf8');
const start = src.indexOf('function appendSections(');
const end = src.indexOf('\n return updated;}', start);
assert.ok(start >= 0 && end > start, 'appendSections is in app.js');
const appendSections = new Function(src.slice(start, end + '\n return updated;}'.length) + '\nreturn appendSections;')();
const NOTE = 'I owned the routing design.';
test('the same note saved twice is kept once, and a later note still appends', () => {
  const blank = ['', '', '', '', '', ''];
  const once = appendSections(blank, [NOTE, null, null, null, null, null]);
  const twice = appendSections(once, [NOTE, null, null, null, null, null]);
  assert.equal(twice[0], NOTE);
  const added = appendSections(twice, ['A later addition.', null, null, null, null, null]);
  assert.equal(added[0], NOTE + '\n\nA later addition.');
});
test('a note that is only part of an answer is not mistaken for a copy', () => {
  const out = appendSections(['I owned the routing design and the rollout.', '', '', '', '', ''], [NOTE, null, null, null, null, null]);
  assert.equal(out[0], 'I owned the routing design and the rollout.\n\n' + NOTE);
});
