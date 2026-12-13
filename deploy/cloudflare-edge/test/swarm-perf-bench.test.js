// Swarm perf hunter: the 50k-story scale bench must measure the steady-state audited write, not a checkpoint bootstrap.
// Counterexample on main 5974738 (dev/scale-bench.mjs): the second "warm-up" upsert repeated the first one's localId and content, so
// it wrote no audit row and left audit_checkpoint empty (the bench had just deleted it). The measured `upsert` then paid the one-off
// full-chain walk: 300,043 rows and 3,116 ms at S=50000 A=300000, reported as the cost of one write. The budget test
// (test/scale-budget.test.js) pins O(1) audit rows for a steady-state write; the bench now measures that same thing.
// Replay seed: test/fixtures/swarm-seeds/perf/bench-upsert-warmup.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const DIR = new URL('..', import.meta.url);
const seed = JSON.parse(fs.readFileSync(new URL('test/fixtures/swarm-seeds/perf/bench-upsert-warmup.json', DIR), 'utf8'));

test('scale bench: the measured upsert reads O(1) audit rows after the warm-up (replay seed)', () => {
  const out = execFileSync(process.execPath, ['--no-warnings', 'dev/scale-bench.mjs'], { cwd: DIR, env: { ...process.env, ...seed.input.env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const r = JSON.parse(out.trim().split('\n').at(-1)).results.upsert;
  assert.ok(!r.r, `upsert failed: ${r.r}`);
  assert.ok(r.rows <= seed.expect.maxRows, `upsert read ${r.rows} rows with A=${seed.input.env.A} audit rows`);
});
