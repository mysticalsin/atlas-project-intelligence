// Swarm rats: economy sinks. Bots hammer the persistent per-person limiter (ratelimit.consume / enforce) with random bursts, many
// subjects, multi-bucket checks and sweeps, trying to get more than `max` calls into one window, to drain another person's budget,
// or to make a refused call cost budget. A small reference model counts what must have been allowed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { consume, enforce, LIBRARY_LIMITS, HOUR } from '../src/ratelimit.js';
import { forAll } from './prop.js';

function storage() {
  const m = new Map();
  return { m,
    get: async keys => new Map(keys.filter(k => m.has(k)).map(k => [k, structuredClone(m.get(k))])),
    put: async obj => { for (const [k, v] of Object.entries(obj)) m.set(k, structuredClone(v)); },
    list: async ({ prefix, limit }) => new Map([...m].filter(([k]) => k.startsWith(prefix)).slice(0, limit)),
    delete: async keys => { for (const k of keys) m.delete(k); return keys.length; } };
}

test('swarm property: 1,000 rat bursts never exceed max per subject, bucket and window; a refusal costs nothing; subjects are isolated', async () => {
  const BUCKETS = [{ bucket: 'ask', max: 5, windowMs: 6e4 }, { bucket: 'bid-match', max: 3, windowMs: 3e4 }, { bucket: 'review', max: 2, windowMs: 1e4 }];
  let calls = 0, refused = 0;
  await forAll('ratelimit rat bursts', r => {
    const subjects = r.array(rr => rr.pick(['alice', 'bob', 'mallory', 'a:1', 'a', '']), 1, 3);
    let t = 1.7e12 + r.int(0, 1e6);
    const ops = r.array(rr => { t += rr.weighted([[6, () => rr.int(0, 50)], [2, () => rr.int(500, 5000)], [1, () => rr.int(1e4, 7e4)]])();
      return { now: t, subj: rr.pick(subjects), checks: rr.shuffle(BUCKETS).slice(0, rr.int(1, 3)) }; }, 20, 120);
    return { ops };
  }, async ({ ops }) => {
    const s = storage(), granted = new Map();
    for (const op of ops) {
      const before = JSON.stringify([...s.m].filter(([k]) => !k.startsWith('x')).sort());
      // what the model allows: every check has room in its window
      const slot = c => `${op.subj}|${c.bucket}|${Math.floor(op.now / c.windowMs)}`;
      const room = op.checks.every(c => (granted.get(slot(c)) || 0) < c.max);
      const res = await consume(s, op.checks, { now: op.now, subj: op.subj });
      calls++;
      assert.equal(res.ok, room, 'limiter and model disagree');
      if (res.ok) for (const c of op.checks) granted.set(slot(c), (granted.get(slot(c)) || 0) + 1);
      else {
        refused++;
        assert.ok(res.retryAfter >= 1);
        // a refusal writes nothing (a sweep only runs after an accepted call)
        assert.equal(JSON.stringify([...s.m].sort()), before, 'a refused call changed stored counters');
      }
    }
    for (const [k, n] of granted) { const b = BUCKETS.find(x => x.bucket === k.split('|')[1]); assert.ok(n <= b.max, k + ' got ' + n); }
  }, { seed: 91000, runs: 1000 });
  console.log('# ratelimit rat bursts', JSON.stringify({ calls, refused }));
});

test('rat: draining one person\'s library budget never refuses another person; the shared inbound counter is shared by design', async () => {
  const s = storage(), now = 1.7e12;
  for (let i = 0; i < LIBRARY_LIMITS.ask.max; i++) assert.equal(await enforce(s, 'ask', 'mallory', { now }), null);
  assert.equal((await enforce(s, 'ask', 'mallory', { now })).status, 429);
  assert.equal(await enforce(s, 'ask', 'alice', { now }), null, 'mallory drained alice');
  assert.equal(await enforce(s, 'ask', 'mallory', { now: now + HOUR }), null, 'a new window opens');
});
