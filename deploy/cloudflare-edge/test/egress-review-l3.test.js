// ATL-15 review fix L3: breakerStore's fall back to memory is visible: one line, code only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { breakerStore } from '../src/egress.js';

test('a missing storage.kv logs one line with a code and nothing else, and still returns a working memory store', () => {
  const lines = [];
  const s = breakerStore({ sql: {} }, { log: l => lines.push(l) });
  assert.equal(s.persisted, false);
  assert.deepEqual(lines, [{ atlas_metric: 'egress', target: 'breaker-store', code: 'BREAKER_NOT_PERSISTED' }]);
  s.set('x', { phase: 'open', fails: 0, until: 5, authKey: null }, 0); assert.equal(s.get('x', 1).phase, 'open');
});

test('with a storage.kv there is no line', () => {
  const lines = [], m = new Map();
  breakerStore({ kv: { get: k => m.get(k), put: (k, v) => m.set(k, v) } }, { log: l => lines.push(l) });
  assert.deepEqual(lines, []);
});
