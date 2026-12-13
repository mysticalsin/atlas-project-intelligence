// Swarm session seeds: every counterexample the session swarm found (test/fixtures/swarm-seeds/session/*.json) replays through the
// real Session on the virtual clock of swarm-session-sim.js and must now keep every invariant (INVARIANTS there). A seed whose gap is
// recorded but deliberately not fixed in this branch carries "todo" with the reason: it still replays, and node:test reports it as todo.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runCase, INVARIANTS } from './swarm-session-sim.js';

const DIR = new URL('./fixtures/swarm-seeds/session/', import.meta.url);
const seeds = fs.readdirSync(DIR).filter(f => f.endsWith('.json') && !f.startsWith('lease-')).sort(); // lease-*: Interview and gate schedules (swarm-session-lease.test.js)

test('the seed directory is not empty and every seed names a known invariant', () => {
  assert.ok(seeds.length >= 1);
  for (const f of seeds) {
    const s = JSON.parse(fs.readFileSync(new URL(f, DIR), 'utf8'));
    assert.ok(Object.hasOwn(INVARIANTS, s.finding), f + ': unknown invariant ' + s.finding);
    assert.equal(typeof s.case, 'object', f);
  }
});

for (const f of seeds) {
  const seed = JSON.parse(fs.readFileSync(new URL(f, DIR), 'utf8'));
  test(`seed ${f}: ${seed.name}`, seed.todo ? { todo: seed.todo } : {}, async () => {
    const { findings } = await runCase(seed.case);
    assert.deepEqual(findings, [], 'invariants broken: ' + JSON.stringify(findings));
  });
}
