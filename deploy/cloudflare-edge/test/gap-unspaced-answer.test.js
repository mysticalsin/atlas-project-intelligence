// A gap answer in a script that does not space its words still counts.
// Synthetic phrases only. No provider, Entra, Hindsight, or Teams calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { gapGuidance, gapStatus } from '../src/gap-policy.js';

const ASKS = [{ id: 'G1', field: 'outcome', label: 'Observed outcome', ask: 'Proof the bid needs: a measured change' }];

function status(text, attempts = 0) {
  return gapStatus(ASKS, attempts ? { G1: attempts } : {}, { G1: [text] }, [])[0].status;
}

test('chinese, japanese and thai answers count letters', () => {
  const chinese = '\u5904\u7406\u65f6\u95f4\u4ece\u4e5d\u5929\u964d\u5230\u4e86\u56db\u5929';
  const japanese = '\u51e6\u7406\u6642\u9593\u3092\u4e5d\u65e5\u304b\u3089\u56db\u65e5\u306b\u77ed\u7e2e\u3057\u307e\u3057\u305f';
  const thai = '\u0e40\u0e27\u0e25\u0e32\u0e08\u0e31\u0e14\u0e01\u0e32\u0e23\u0e25\u0e14\u0e08\u0e32\u0e01\u0e40\u0e01\u0e49\u0e32\u0e27\u0e31\u0e19\u0e40\u0e1b\u0e47\u0e19\u0e2a\u0e35\u0e48\u0e27\u0e31\u0e19';
  for (const text of [chinese, japanese, thai]) {
    assert.equal(text.includes(' '), false);
    assert.equal(status(text), 'answered_unverified');
  }
  const rows = gapStatus(ASKS, {}, { G1: [japanese] }, []);
  const plan = gapGuidance(ASKS, rows);
  assert.equal(plan.action, 'reflect_and_confirm');
  assert.equal(plan.askId, null);
});

test('a short unspaced reply stays open', () => {
  assert.equal(status('\u306f\u3044'), 'open');
  assert.equal(status('\u7ed3\u679c\u662f\u4e5d\u65e5'), 'open');
  assert.equal(status('\u7ed3\u679c\u662f\u4e5d\u65e5\u4e86'), 'answered_unverified');
  assert.equal(status('\u306f\u3044', 2), 'deferred');
});

test('spaced languages keep the whitespace count', () => {
  assert.equal(status('one two three four five'), 'open');
  assert.equal(status('one two three four five six'), 'answered_unverified');
  assert.equal(status('\uac00 \ub098 \ub2e4 \ub77c \ub9c8'), 'open');
  assert.equal(status('\uac00 \ub098 \ub2e4 \ub77c \ub9c8 \ubc14'), 'answered_unverified');
});

test('an unknown phrase still beats a long unspaced answer', () => {
  const japanese = '\u51e6\u7406\u6642\u9593\u3092\u4e5d\u65e5\u304b\u3089\u56db\u65e5\u306b\u77ed\u7e2e\u3057\u307e\u3057\u305f';
  assert.equal(status(japanese + ' unknown'), 'unknown');
});

test('unspaced i-dont-know and no-data phrases are unknown', () => {
  const chinese = '\u6211\u4e0d\u77e5\u9053\uff0c\u6211\u4eec\u6ca1\u6709\u8fd9\u65b9\u9762\u7684\u6570\u636e';
  const traditional = '\u6211\u5011\u6c92\u6709\u9019\u65b9\u9762\u7684\u6578\u64da\uff0c\u5be6\u5728\u4e0d\u6e05\u695a';
  const japanese = '\u305d\u308c\u306b\u3064\u3044\u3066\u306f\u3088\u304f\u308f\u304b\u308a\u307e\u305b\u3093\u3001\u30c7\u30fc\u30bf\u3082\u3042\u308a\u307e\u305b\u3093';
  const thai = '\u0e1c\u0e21\u0e44\u0e21\u0e48\u0e23\u0e39\u0e49\u0e04\u0e23\u0e31\u0e1a \u0e40\u0e23\u0e32\u0e44\u0e21\u0e48\u0e21\u0e35\u0e02\u0e49\u0e2d\u0e21\u0e39\u0e25\u0e40\u0e23\u0e37\u0e48\u0e2d\u0e07\u0e19\u0e35\u0e49';
  for (const text of [chinese, traditional, japanese, thai]) assert.equal(status(text), 'unknown', text);
});

test('lao, khmer, myanmar and compatibility ideographs count letters', () => {
  const lao = '\u0ec0\u0ea7\u0ea5\u0eb2\u0e82\u0eb1\u0e9a\u0e81\u0eb2\u0e99\u0ea5\u0ebb\u0e94\u0ea5\u0ebb\u0e87\u0e88\u0eb2\u0e81\u0e81\u0ebb\u0e87';
  const khmer = '\u1796\u17c1\u179b\u179c\u17c1\u179b\u17b6\u178a\u17c6\u178e\u17be\u179a\u1780\u17b6\u179a\u1780\u17b6\u178f\u17cb\u1794\u1793\u17d2\u1790\u17c4\u1799';
  const myanmar = '\u1005\u102e\u1019\u1036\u1001\u1014\u1037\u103a\u1001\u103d\u1032\u1019\u103e\u102f\u1000\u102d\u102f\u1000\u103c\u102c\u1000\u103c\u102c\u1015\u103c\u102e';
  const compat = '\u{2f800}\u{2f801}\u{2f802}\u{2f803}\u{2f804}\u{2f805}\u{2f806}';
  for (const text of [lao, khmer, myanmar, compat]) assert.equal(status(text), 'answered_unverified', text);
});
