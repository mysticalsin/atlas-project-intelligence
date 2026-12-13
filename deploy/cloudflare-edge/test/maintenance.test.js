// ATL-105: periodic jobs in small resumable batches on the Durable Object alarm. Budgets count statements and rows, never milliseconds.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as maintenance from '../src/maintenance.js';
import { libraryRoutes } from '../src/library-routes.js';
import { build, reset, SYSTEM, T1 } from './maint-fixture.js';

const SMALL = { stories: 200, audit: 300, stale: 100 }, LARGE = { stories: 2000, audit: 3000, stale: 1000 };
const BUDGET = { rows: 50, ms: 200, gapMs: 1000 };
const fakeStorage = () => { const s = { alarm: null, sets: 0, getAlarm: async () => s.alarm, setAlarm: async t => { s.alarm = t; s.sets++; } }; return s; };
const route = (lib, path, storage, env = {}) => libraryRoutes(new Request('https://atlas.internal/api/library/' + path, { method: 'POST', body: '{}',
  headers: { 'x-atlas-user': 'atlas-cron', 'x-atlas-role': 'system', 'x-atlas-tenant': T1, 'x-atlas-tenant-enforced': '1' } }), lib, { env, storage });
const invitations = raw => raw.exec("SELECT reference_id AS r FROM invitations WHERE reason = 'six_month_update' ORDER BY reference_id").toArray().map(r => r.r);
const quiet = async fn => { const o = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = o; } };

test('ensureAlarm is idempotent: one pending alarm, set once, moved earlier only when a job is due sooner', async () => {
  const storage = fakeStorage();
  assert.equal(await maintenance.ensureAlarm(storage, { now: 1000 }), true);
  assert.equal(await maintenance.ensureAlarm(storage, { now: 1000 }), false);
  assert.equal(await maintenance.ensureAlarm(storage, { now: 5000 }), false, 'a pending alarm that is already sooner stays');
  assert.equal(storage.sets, 1);
  assert.equal(await maintenance.ensureAlarm(storage, { now: 1000, at: 1000 + 10 }), false, 'never sooner than the gap');
  storage.alarm = 10 ** 12;
  assert.equal(await maintenance.ensureAlarm(storage, { now: 1000 }), true, 'a far alarm is pulled in');
  assert.equal(await maintenance.ensureAlarm({}, { now: 1000 }), false, 'no alarm API: nothing to set');
});

// DC-6: runDue stops starting jobs once a wall-clock slice budget is spent, so on a busy machine one alarm may leave jobs for the next.
// The idempotency below must not depend on how fast the machine is: it runs with a frozen clock and with one that moves 500 ms a reading
// (the contention that left a job at runs=0), and alarms repeat until every job has run once.
test('ensureAll is idempotent: the cron calling it daily never duplicates or re-queues a job', async () => {
  const T0 = Date.parse('2026-12-09T00:00:00.000Z');
  for (const [label, clock] of [['frozen clock', () => 0], ['slow clock', (c => () => (c += 500))(0)]]) {
    const { lib } = await build({ stories: 20, audit: 20 });
    maintenance.ensureAll(lib, SYSTEM, { now: '2026-12-09T00:00:00.000Z' });
    const first = maintenance.status(lib);
    assert.deepEqual(first.map(j => j.name).sort(), [...maintenance.ORDER].sort());
    for (let i = 0; i <= maintenance.ORDER.length && maintenance.status(lib).some(j => j.runs < 1); i++) await maintenance.runDue(lib, { budget: BUDGET, now: T0, env: {}, clock });
    const mid = maintenance.status(lib);
    maintenance.ensureAll(lib, SYSTEM, { now: '2026-12-09T05:00:00.000Z' });
    assert.deepEqual(maintenance.status(lib), mid, label + ': an ensure after a run changes nothing');
    assert.ok(mid.every(j => j.runs >= 1 && Date.parse(j.nextAt) > T0), label + ': ' + JSON.stringify(mid.map(j => [j.name, j.runs])));
  }
});

test('route in alarm mode only enqueues: no work inline, one alarm, a second call changes nothing', async () => {
  const { lib, raw } = await build({ stories: 50, audit: 50, stale: 30 });
  const storage = fakeStorage();
  const before = raw.exec('SELECT COUNT(*) AS n FROM audit').toArray()[0].n;
  const r1 = await route(lib, 'scan-stale', storage);
  const body = await r1.json();
  assert.equal(r1.status, 200);
  assert.equal(body.queued, true);
  assert.equal(invitations(raw).length, 0, 'no invitation was made in the request');
  assert.equal(raw.exec('SELECT COUNT(*) AS n FROM audit').toArray()[0].n, before);
  assert.equal(storage.sets, 1);
  const status = maintenance.status(lib);
  await route(lib, 'scan-stale', storage);
  assert.equal(storage.sets, 1, 'the alarm is set once');
  assert.deepEqual(maintenance.status(lib), status);
  const v = await (await route(lib, 'verify-chain', storage)).json();
  assert.equal(v.queued, true);
});

test('the alarm runs every due job once, stores the cursor, and sets the alarm for the next due time', async () => {
  const { lib, raw } = await build({ stories: 120, audit: 60, stale: 80 });
  const storage = fakeStorage();
  await route(lib, 'scan-stale', storage);
  const t0 = Date.now();
  const res = await quiet(() => maintenance.alarm({ lib, storage, env: { ATLAS_MAINT_ROWS: '50' }, clock: () => t0 }));
  assert.ok(res.ran.length >= 1);
  const scan = maintenance.status(lib).find(j => j.name === 'scan-stale');
  assert.equal(scan.runs, 1);
  assert.equal(scan.running, true, '80 stale stories do not fit one slice of 50 units');
  assert.ok(invitations(raw).length > 0 && invitations(raw).length < 80);
  assert.ok(storage.alarm >= t0 + 1000 && storage.alarm < t0 + 60000, 'the unfinished job comes back after the gap, not tomorrow');
});

test('alarm in read-only mode runs only the chain verification', async () => {
  const { lib } = await build({ stories: 30, audit: 30, stale: 10 });
  maintenance.ensureAll(lib, SYSTEM);
  const res = await quiet(() => maintenance.runDue(lib, { env: { ATLAS_READ_ONLY: '1' }, budget: BUDGET, now: Date.now() }));
  assert.deepEqual(res.ran.map(r => r.name), ['chain-verify']);
});

test('a failing step stores an error code (never the message), keeps the cursor, and backs off', async () => {
  const { lib } = await build({ stories: 30, audit: 30, stale: 10 });
  maintenance.ensureJob(lib, 'scan-stale', SYSTEM);
  const real = lib.scanStaleSlice;
  lib.scanStaleSlice = () => { throw Object.assign(new Error('secret@client.example was here'), { code: 'BOOM' }); };
  const now = Date.now();
  const r = await maintenance.runDue(lib, { env: {}, budget: BUDGET, now });
  lib.scanStaleSlice = real;
  const job = maintenance.status(lib).find(j => j.name === 'scan-stale');
  assert.equal(r.ran[0].error, 'BOOM');
  assert.equal(job.lastError, 'BOOM');
  assert.doesNotMatch(JSON.stringify(maintenance.status(lib)), /secret|client\.example/);
  assert.ok(Date.parse(job.nextAt) > now);
  assert.equal(job.runs, 1);
});

// ---- budgets: the work of one slice does not grow with the data ----
async function slice(size, name, budget = BUDGET) {
  const { lib, meter } = await build(size);
  maintenance.ensureJob(lib, name, SYSTEM, '2026-12-09T00:00:00.000Z');
  reset(meter);
  const r = await quiet(() => maintenance.runDue(lib, { env: {}, budget, now: Date.parse('2026-12-09T00:00:00.000Z') + 1000 }));
  assert.ok(r.ran.some(x => x.name === name));
  return { statements: meter.statements, rows: meter.rows, auditRows: meter.auditRows };
}
for (const name of ['scan-stale', 'chain-verify']) {
  test(`budget: one ${name} slice costs the same at ${SMALL.stories} stories / ${SMALL.audit} audit rows as at ${LARGE.stories} / ${LARGE.audit}`, async () => {
    const small = await slice(SMALL, name), large = await slice(LARGE, name);
    // ten times the data: no more than a few statements of slack (a page that is not yet full at the small size)
    assert.ok(large.statements <= small.statements + 5, `statements ${small.statements} -> ${large.statements}`);
    assert.ok(large.rows <= small.rows + 150, `rows ${small.rows} -> ${large.rows}`);
    assert.ok(large.auditRows <= small.auditRows + 150, `audit rows ${small.auditRows} -> ${large.auditRows}`);
    assert.ok(large.statements <= 700, `ceiling: ${large.statements} statements in one slice`);
  });
}

// ---- resumability: a restart (a new Library over the same database) or a crash after a slice gives the one-shot result ----
test('scan-stale in slices, with a restart and a crash between cursor writes, invites exactly what one shot invites', async () => {
  const oneShot = await build({ stories: 300, audit: 100, stale: 250 });
  await oneShot.lib.scanStale(SYSTEM);
  const expected = invitations(oneShot.raw);
  assert.ok(expected.length > 100);

  const { lib, raw } = await build({ stories: 300, audit: 100, stale: 250 });
  maintenance.ensureJob(lib, 'scan-stale', SYSTEM);
  let t = Date.parse('2026-12-09T00:00:10.000Z'), crashed = 0, slices = 0;
  const housekeeping = lib.housekeeping.bind(lib);
  for (let i = 0; i < 500; i++) {
    t += 2000;
    if (slices === 2 && crashed === 0) {
      // the process dies after the slice's invitations commit and before the cursor write: the slice runs again
      lib.housekeeping = (reason, fn) => { if (reason === 'maintenance') { lib.housekeeping = housekeeping; crashed++; throw new Error('killed'); } return housekeeping(reason, fn); };
      await assert.rejects(maintenance.runDue(lib, { env: {}, budget: BUDGET, now: t }), /killed/);
      lib.housekeeping = housekeeping;
    }
    const r = await maintenance.runDue(lib, { env: {}, budget: BUDGET, now: t });
    slices++;
    const job = maintenance.status(lib).find(j => j.name === 'scan-stale');
    if (r.ran.some(x => x.name === 'scan-stale' && x.done)) { assert.equal(job.running, false); break; }
  }
  assert.equal(crashed, 1);
  assert.deepEqual(invitations(raw), expected, 'same invitations as one shot, none twice');
  assert.equal(new Set(invitations(raw)).size, invitations(raw).length);
});
