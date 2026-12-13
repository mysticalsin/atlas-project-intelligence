// Swarm library hunt: the two keyset walks of the story library never skip or repeat a row, with many equal sort keys.
// 1. list(): newest first by (updated_at, id), on the indexed path (verified tenant) and on the scan path (the tenantless
//    sandbox), for every page size: the pages are exactly the visible stories in order.
// 2. scanStaleSlice(): oldest next_review first by (next_review, id), in slices cut by a random work budget: every stale story
//    is examined exactly once and every stale live story that is not withdrawn gets exactly one open update invitation.
// Rows are cloned from one real story with raw SQL, so equal keys are common. Fixed seeds through forAll (test/prop.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library, sqlOf } from './hold.js';
import { memorySql } from './sqlite.js';
import { forAll } from './prop.js';
import { REF, T } from './swarm-library-harness.js';

const STAMPS = ['2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z', '2026-02-01T00:00:00.000Z'];
const OWNERS = ['ada@example.test', 'bo@example.test', 'cy@example.test'];

async function world(r, { tenant = T } = {}) {
  const lib = new Library(memorySql(), { now: () => '2026-12-12T00:00:00.000Z', auditKey: 'swarm-paging' });
  const base = await lib.upsert({ email: OWNERS[0], role: 'user', tenant, tenantEnforced: !!tenant }, { localId: 'seed', reference: REF('Seed', 0) });
  const raw = sqlOf(lib);
  const row0 = raw.exec('SELECT * FROM refs WHERE id = ?', base.id).toArray()[0];
  raw.exec('DELETE FROM refs WHERE id = ?', base.id);
  const n = r.int(0, 40), rows = [];
  for (let i = 0; i < n; i++) {
    const status = r.pick(['published', 'published', 'in_review', 'withdrawn', 'awaiting_validation']);
    const state = { ...JSON.parse(row0.state), withdrawn: status === 'withdrawn' };
    const id = r.pick(['a', 'b', 'c', 'd']) + String(i).padStart(3, '0'); // ids interleave with the keys
    const row = { id, owner: r.pick(OWNERS), status, updated_at: r.pick(STAMPS), next_review: r.pick(['2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z', '2027-06-01T00:00:00.000Z', '']),
      merged: r.bool(0.1) ? 'someone' : null };
    raw.exec(`INSERT INTO refs (id, owner, local_id, title, status, revision, content_hash, practice, industry, country, manager_email, members, quality_score, created_at, updated_at, updated_by, next_review, merged_into, data, state, embedding, tenant)
      VALUES (?, ?, ?, ?, ?, 1, ?, '', 'Insurance', 'France', '', ',', NULL, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    row.id, row.owner, 'l' + i, 'Story ' + i, row.status, 'h' + i, row.updated_at, row.updated_at, row.owner, row.next_review, row.merged, row0.data, JSON.stringify({ ...state, version: 1 }), tenant);
    rows.push(row);
  }
  lib.reindexAll();
  return { lib, rows };
}
const newestFirst = (a, b) => (a.updated_at === b.updated_at ? (a.id < b.id ? 1 : -1) : (a.updated_at < b.updated_at ? 1 : -1));

test('list pages never skip or repeat a story, indexed and scan paths, any page size (seeded)', async () => {
  await forAll('list keyset', r => ({ seed: r.int(1, 1e9), limit: r.int(1, 9), enforced: r.bool(), reader: r.pick(['owner', 'reader', 'reviewer']) }), async ({ seed, limit, enforced, reader }) => {
    const { rng } = await import('./prop.js');
    const { lib } = await world(rng(seed), { tenant: enforced ? T : '' });
    const user = { email: reader === 'owner' ? OWNERS[1] : reader + '@example.test', role: reader === 'reviewer' ? 'reviewer' : 'user', tenant: enforced ? T : '', tenantEnforced: enforced };
    const want = lib.visibleRows(user).map(([row, level]) => ({ ...row, level })).sort(newestFirst).map(x => x.id + ':' + x.level);
    const got = [];
    let cursor = '';
    for (let i = 0; ; i++) {
      const page = lib.list(user, { cursor, limit });
      got.push(...page.items.map(x => x.id + ':' + x.access));
      if (!page.nextCursor) { if (!i) assert.equal(page.total, page.items.length); break; }
      cursor = page.nextCursor;
      assert.ok(i < 200);
    }
    assert.deepEqual(got, want);
  }, { seed: 20261212, runs: 120 });
});

test('the six-month scan examines every stale story once and invites each live one once, whatever the budget (seeded)', async () => {
  await forAll('stale keyset', r => ({ seed: r.int(1, 1e9), units: r.int(1, 25) }), async ({ seed, units }) => {
    const { rng } = await import('./prop.js');
    const { lib, rows } = await world(rng(seed));
    const user = { role: 'system', tenant: T, tenantEnforced: true };
    const stale = rows.filter(x => !x.merged && x.next_review < '2026-12-12T00:00:00.000Z');
    let after = null, examined = 0, invited = 0;
    const seen = [];
    for (let i = 0; ; i++) {
      const slice = lib.scanStaleSlice(user, { after, units });
      examined += slice.examined; invited += slice.invited;
      if (slice.last) seen.push(slice.last.id);
      if (slice.done) break;
      assert.ok(slice.examined > 0, 'a slice that is not done makes progress');
      after = slice.last;
      assert.ok(i < 500, 'the scan ends');
    }
    assert.equal(examined, stale.length, 'every stale story examined exactly once');
    const due = stale.filter(x => x.status !== 'withdrawn');
    assert.equal(invited, due.length, 'one invitation per stale live story');
    const open = sqlOf(lib).exec("SELECT reference_id, COUNT(*) AS n FROM invitations WHERE status IN ('open', 'scheduled') GROUP BY reference_id").toArray();
    assert.deepEqual(open.map(o => o.reference_id).sort(), due.map(x => x.id).sort());
    assert.ok(open.every(o => Number(o.n) === 1));
    // A second full scan adds nothing: the open invitation is found again, not duplicated.
    assert.equal(lib.scanStale(user), due.length, 'the scan re-finds the open invitations');
    assert.equal(Number(sqlOf(lib).exec("SELECT COUNT(*) AS n FROM invitations WHERE status IN ('open', 'scheduled')").toArray()[0].n), due.length);
    void seen;
  }, { seed: 4242, runs: 120 });
});
