// Review of Cursor #96: the 400-character snippet cut never ends on half of an emoji.
import test from 'node:test';
import assert from 'node:assert/strict';
import { snippetsOf } from '../src/snippets.js';
import { Library } from './hold.js';
import { memorySql } from './sqlite.js';

const lib = () => new Library(memorySql(), { now: () => '2026-11-08T00:00:00.000Z' });
const lone = s => /[\uD800-\uDBFF]$/.test(s) || /^[\uDC00-\uDFFF]/.test(s);

test('a snippet cut does not end on a lone high surrogate', () => {
  const answers = ['a'.repeat(399) + '\u{1F600}' + ' tail words', 'b'.repeat(398) + '\u{1F600}\u{1F600} tail words'];
  const out = snippetsOf(lib(), { answers });
  const texts = out.filter(s => s.kind === 'consultant_words').map(s => s.text);
  assert.equal(texts.length, 2);
  for (const t of texts) { assert.ok(t.length <= 400); assert.equal(lone(t), false, JSON.stringify(t.slice(-3))); }
});

test('a source name cut does not end on a lone high surrogate either', () => {
  const out = snippetsOf(lib(), { answers: [], sources: [{ name: 'c'.repeat(399) + '\u{1F600}x', version: 'v1', excerpt: 'An excerpt long enough to keep.' }] });
  const src = out.find(s => s.kind !== 'consultant_words');
  assert.ok(src, 'an evidence snippet');
  assert.equal(lone(src.source?.name ?? ''), false);
});
