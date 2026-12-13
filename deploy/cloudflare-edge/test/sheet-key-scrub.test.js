import test from 'node:test';
import assert from 'node:assert/strict';
import { draftMessages } from '../src/sheet.js';

test('Cursor #107 the client name is scrubbed from object keys of the material too', () => {
  const msgs = draftMessages({ client: { name: 'Acme Holdings' }, project: { 'Acme Holdings': 'x', nested: { 'Acme Holdings plc': 'y' } } });
  const text = msgs[1].content;
  assert.equal(/Acme/i.test(text), false, text);
});
