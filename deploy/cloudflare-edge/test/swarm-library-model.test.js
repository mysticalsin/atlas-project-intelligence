// Swarm library hunt, model-based: random sequences of create, edit, rate, approve, request changes, admin publish (and
// test copy), withdraw, reinstate, merge, six-month expiry, erasure and the DPO's decision run against the real Library
// on node:sqlite. After every step the stored rows must match the reference model in swarm-library-harness.js: no
// duplicate story or revision, revisions never rewritten (except by an erasure removing the person), the status column
// equal to the documented derivation, every person seeing exactly what the model grants, a withdrawn story never offered
// for reuse, the audit chain verifying, and pages that neither skip nor repeat. At the end every live story must still
// reach published by legal steps (no softlock). Fixed seeds; a failure prints the seed, the case and the operations,
// and every counterexample found so far is replayed from fixtures/swarm-seeds/library/.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { forAll } from './prop.js';
import { genOps, runSequence } from './swarm-library-harness.js';

const SEEDS = new URL('./fixtures/swarm-seeds/library/', import.meta.url);

test('swarm library model: random operation sequences keep every invariant (seed 20261212)', async () => {
  const n = await forAll('library model', r => genOps(r), ops => runSequence(ops), { seed: 20261212, runs: 60 });
  assert.equal(n, 60);
});

test('swarm library model: longer sequences (seed 4242)', async () => {
  const n = await forAll('library model, long', r => genOps(r, { min: 40, max: 70 }), ops => runSequence(ops), { seed: 4242, runs: 15 });
  assert.equal(n, 15);
});

test('swarm library model: every saved counterexample replays clean', async () => {
  const files = readdirSync(SEEDS).filter(f => f.endsWith('.json')).sort();
  assert.ok(files.length >= 1, 'replay seeds exist');
  for (const f of files) {
    const seed = JSON.parse(readFileSync(new URL(f, SEEDS), 'utf8'));
    assert.ok(Array.isArray(seed.ops) && seed.ops.length, f + ' has operations');
    await runSequence(seed.ops);
  }
});
