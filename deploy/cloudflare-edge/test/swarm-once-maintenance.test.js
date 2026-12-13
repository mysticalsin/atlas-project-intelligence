// swarm/once: the nightly maintenance batches (ATL-105/106, src/maintenance.js) resumed after crashes.
// Invariant M1: whatever the crash points, the nightly pass ends in the state one uninterrupted pass reaches: no invitation, outreach row or
// erasure twice, none skipped. Two crash kinds, injected at random points of a pass that runs in small slices from the alarm:
//   save  the object dies after a slice's writes committed and before its cursor write (the next alarm repeats the slice)
//   mid   the object dies inside a slice, before its k-th write transaction commits (the earlier transactions of the slice stay; the job is
//         back after its error backoff from the old cursor)
// The data: stale stories (six-month scan), staffing rows whose end date is due (outreach daily), old drafts (retention), old consent
// receipts (kept: see below), a staged directory import older than a day (profile daily). The clock stays inside one day, so every job
// runs exactly one nightly pass.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import * as maintenance from '../src/maintenance.js';
import * as outreach from '../src/outreach.js';
import * as privacy from '../src/privacy.js';
import * as profile from '../src/profile.js';
import { build, SYSTEM, T1 } from './maint-fixture.js';
import { forAll } from './prop.js';

const START = Date.parse('2026-12-09T01:00:00.000Z'), BUDGET = { rows: 60, ms: 200, gapMs: 1000 };
const quiet = async fn => { const o = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = o; } };

async function seeded() {
  const f = await build({ stories: 90, audit: 60, stale: 45, drafts: 12 });
  const { lib, raw } = f;
  outreach.ensure(lib); privacy.ensure(lib); profile.ensure(lib);
  raw.transactionSync(() => {
    // The old drafts are not due for review, so the scan and the retention never touch the same story: the outcome of the pass does not
    // depend on how the alarm interleaves the jobs (a stale draft is invited or erased first depending on that order; see the notes).
    raw.exec("UPDATE refs SET next_review = '2027-06-01T00:00:00Z' WHERE status = 'in_review'");
    for (let i = 0; i < 6; i++) raw.exec("INSERT INTO staffing (project_id, consultant_email, manager_email, manager_name, project_title, end_date, source, updated_at, tenant) VALUES (?, ?, 'boss@mantu.com', 'Boss', 'Rollout', '2026-12-05', 'staffing', '2026-12-01T00:00:00Z', ?)",
      'STAFF-' + i, `staff${i}@mantu.com`, T1);
    for (let i = 0; i < 8; i++) raw.exec("INSERT INTO consent_receipts (id, subject, purpose, granted, notice_version, text_sha256, at, channel) VALUES (?, ?, 'scoring', 1, 'v1', 'h', '2012-01-01T00:00:00.000Z', 'api')",
      'old-receipt-' + i, 'subject-' + (i % 3));
    raw.exec("INSERT INTO consent_receipts (id, subject, purpose, granted, notice_version, text_sha256, at, channel) VALUES ('new-receipt', 'subject-9', 'scoring', 1, 'v1', 'h', '2026-12-01T00:00:00.000Z', 'api')");
    raw.exec("INSERT INTO directory_imports (batch, tenant, source, by, started_at, finished_at, rows, rejected, state) VALUES (?, ?, 'dna', 'dna-push', '2026-12-01T00:00:00Z', '', 1, 0, 'staged')", 'c'.repeat(32), T1);
    raw.exec("INSERT INTO directory (key, source, name, given_name, title, manager_name, manager_email, batch, fetched_at, tenant) VALUES ('old@example.com', ?, 'Old', '', '', '', '', ?, '2026-12-01T00:00:00Z', ?)", 'staged:' + 'c'.repeat(32), 'c'.repeat(32), T1);
  });
  // A later audited write re-anchors the checkpoint over the raw rows (the consent sweep verifies the chain before it deletes).
  lib.invite('atlas', { email: 'anchor@mantu.com', reason: 'manual', projectId: 'ANCHOR', tenant: T1 }, SYSTEM);
  return f;
}
// The business state a pass leaves (ids and times are not compared: invitation ids are random and the fixture clock moves on every read).
function state(raw) {
  const q = sql => raw.exec(sql).toArray();
  const local = new Map(q('SELECT id, local_id FROM refs').map(r => [r.id, r.local_id])); // random story ids (the two upserts) by their local id
  const inv = q("SELECT id, lower(email) AS e, reason, COALESCE(reference_id, '') AS r, lower(COALESCE(project_id, '')) AS p, status FROM invitations").map(i => ({ ...i, r: local.get(i.r) ?? i.r }));
  const key = new Map(inv.map(i => [i.id, [i.e, i.reason, i.r, i.p].join('|')]));
  const has = t => q(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '${t}'`).length > 0;
  return {
    invitations: inv.map(i => [key.get(i.id), i.status].join('|')).sort(),
    outreach: has('outreach') ? q('SELECT kind, subject_id AS s, channel, status FROM outreach').map(o => [o.kind, key.get(o.s) ?? o.s, o.channel, o.status].join('|')).sort() : [],
    refs: q("SELECT local_id AS l, status, CASE WHEN merged_into = 'erased' THEN 'erased' ELSE COALESCE(merged_into, '') END AS m FROM refs ORDER BY local_id").map(r => `${r.l}|${r.status}|${r.m}`),
    receipts: q('SELECT id FROM consent_receipts ORDER BY id').map(r => r.id),
    imports: q('SELECT batch, state FROM directory_imports ORDER BY batch').map(r => `${r.batch}|${r.state}`),
    directory: q('SELECT key, source FROM directory ORDER BY key, source').map(r => `${r.key}|${r.source}`),
  };
}
let reference = null;
async function oneShot() {
  if (reference) return reference;
  const { lib, raw } = await seeded();
  await quiet(() => maintenance.drain(lib, SYSTEM, { env: {} }));
  reference = state(raw);
  assert.ok(reference.invitations.filter(x => /\|six_month_update\|.*\|open$/.test(x)).length >= 30, 'the scan invited');
  assert.ok(reference.invitations.some(x => /^staff0@mantu\.com\|project_end\|/.test(x)), 'the outreach daily invited');
  assert.deepEqual(reference.imports, ['c'.repeat(32) + '|refused'], 'the profile daily purged the day-old staged import');
  assert.ok(reference.refs.some(r => /\|erased$/.test(r)), 'the retention erased old drafts');
  // (Consent receipts have no tenant column: under a verified tenant the consent sweep is a no-op by design, ATL-107-108 decision F6. They
  // stay in the compared state, so a crash cannot remove or duplicate one either.)
  return reference;
}

// plan.crashes: ascending write-transaction numbers (counted over the whole pass) at which the object dies; each one is a `save` or a `mid` crash.
export async function crashedPass(plan) {
  const { lib, raw } = await seeded();
  maintenance.ensureAll(lib, SYSTEM, { now: new Date(START).toISOString() });
  const realRecorded = lib.recorded, realTx = lib.transactionSync, realHk = lib.housekeeping.bind(lib);
  let writes = 0, crashes = [...plan.crashes];
  const die = kind => { const c = crashes[0]; if (c && c.at === writes && c.kind === kind) { crashes.shift(); throw Object.assign(new Error('the object died'), { code: 'KILLED' }); } };
  lib.recorded = fn => { writes++; die('mid'); return realRecorded(fn); };
  lib.transactionSync = fn => { writes++; die('mid'); return realTx(fn); };
  lib.housekeeping = (reason, fn) => { if (reason === 'maintenance') die('save'); else { writes++; die('mid'); } return realHk(reason, fn); };
  let t = START, passes = 0;
  await quiet(async () => {
    for (; passes < 4000; passes++) {
      const jobs = maintenance.status(lib);
      if (jobs.every(j => !j.running && Date.parse(j.nextAt) > START + 12 * 3600000)) break;
      t += 1000;
      try { await maintenance.runDue(lib, { env: {}, budget: BUDGET, now: t, clock: () => t }); }
      catch (e) { if (e.code !== 'KILLED') throw e; }
      // a job that failed waits its error backoff: move the clock to the next due time (still inside the day)
      const next = Math.min(...maintenance.status(lib).map(j => Date.parse(j.nextAt)));
      if (next > t && next < START + 12 * 3600000) t = next - 1000;
    }
  });
  assert.ok(passes < 4000, 'the pass finished');
  lib.recorded = realRecorded; lib.transactionSync = realTx; delete lib.housekeeping;
  return { state: state(raw), left: crashes.length };
}

test('M1: the uninterrupted pass in slices equals the one-shot drain', async () => {
  assert.deepEqual((await crashedPass({ crashes: [] })).state, await oneShot());
});

test('property M1: crashes after a slice (before its cursor write) and inside a slice, anywhere in the nightly pass, change nothing in the outcome', async () => {
  const expected = await oneShot();
  await forAll('maintenance resume', r => {
    const n = r.int(1, 6), at = new Set();
    while (at.size < n) at.add(r.int(1, 220));
    return { crashes: [...at].sort((a, b) => a - b).map(k => ({ at: k, kind: r.pick(['save', 'mid']) })) };
  }, async plan => {
    const got = await crashedPass(plan);
    assert.deepEqual(got.state, expected);
  }, { seed: 0x3a1, runs: 25 });
});

// Replay every saved counterexample of this area (fixtures/swarm-seeds/once/maintenance-*.json), if any.
test('replay seeds: every saved maintenance counterexample holds', async () => {
  const dir = new URL('./fixtures/swarm-seeds/once/', import.meta.url);
  for (const f of readdirSync(dir).filter(x => /^maintenance-.*\.json$/.test(x))) assert.deepEqual((await crashedPass(JSON.parse(readFileSync(new URL(f, dir), 'utf8')).input)).state, await oneShot());
});
