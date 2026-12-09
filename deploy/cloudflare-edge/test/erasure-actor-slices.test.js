// ATL-106 follow-up: the actor phase of an erasure is sliced too. A person who wrote tens of thousands of audit rows no longer costs one
// call: the erasure call does at most `auditInlineRows` rows, the rest continues as the 'erase-audit:<token>' job with a cursor on the
// index audit_actor_lc. Same end state as an unsliced erasure, chain verifies after every slice, crash-safe, safe to ask twice.
import test from 'node:test';
import assert from 'node:assert/strict';
import { eraseMine, exportMine } from '../src/subject-rights.js';
import { verifyChain } from '../src/audit-chain.js';
import { sqlOf } from './hold.js';
import { openScenario, seedScenario, dump, subjectUser, SUBJ_KEY, SUBJECT } from './bounded-scenario.js';
import * as maintenance from '../src/maintenance.js';

const ACTOR_ROWS = 6000, SLICE = 500, NOW = '2026-12-09T01:00:00.000Z';
const quiet = async f => { const w = console.warn, e = console.error; console.warn = console.error = () => {}; try { return await f(); } finally { console.warn = w; console.error = e; } };
const jobs = lib => maintenance.status(lib).filter(j => j.name.startsWith('erase-audit:'));
const count = (raw, q, ...p) => Number(raw.exec(q, ...p).toArray()[0].n);
const actorLeft = raw => count(raw, 'SELECT COUNT(*) AS n FROM audit WHERE lower(actor) = ?', SUBJECT);
const olga = raw => count(raw, "SELECT COUNT(*) AS n FROM audit WHERE actor = 'olga@mantu.com' AND detail LIKE 'olga %'");

async function heavy({ meter = null } = {}) {
  const s = openScenario({ meter });
  const ids = await seedScenario(s, { extraAudit: 300 });
  // the subject is a heavy actor on a story of the tenant; olga is someone else and stays untouched
  s.lib.recorded(() => { for (let i = 0; i < ACTOR_ROWS; i++) s.lib.log(ids.other, SUBJECT, 'edit', 'work ' + i); });
  s.lib.recorded(() => { for (let i = 0; i < 40; i++) s.lib.log(ids.other, 'olga@mantu.com', 'edit', 'olga ' + i); });
  return s;
}
// audit rows without the 'audit erasure' log lines, which count rewrite chunks and so depend on the slice size
const rowsOf = raw => dump(raw, { strip: true }).audit.filter(l => !l.includes('audit erasure'));
async function finish(s, { budget = { rows: SLICE, ms: 5000, gapMs: 1000 }, each = null, max = 200 } = {}) {
  let t = Date.parse('2026-12-09T05:00:00.000Z'), runs = 0;
  while (jobs(s.lib).length && runs < max) {
    t += 5000; runs++;
    await quiet(() => maintenance.runDue(s.lib, { env: {}, budget, now: t }));
    if (each) each(runs);
  }
  return runs;
}

test('the first erasure call does a bounded number of actor rows and says it is pending', async () => {
  const meter = { statements: 0, rows: 0, log: null };
  const s = await heavy({ meter });
  meter.statements = 0; meter.rows = 0;
  const out = eraseMine(s.lib, subjectUser, SUBJ_KEY, { now: NOW, auditInlineRows: SLICE });
  assert.equal(out.auditPending, true);
  assert.equal(jobs(s.lib).length, 1);
  assert.ok(meter.rows < SLICE * 4, 'rows read in the call: ' + meter.rows);
  assert.ok(meter.statements < SLICE * 6, 'statements in the call: ' + meter.statements);
  assert.ok(actorLeft(s.raw) >= ACTOR_ROWS - SLICE * 2, 'most of the actor rows are for the job: ' + actorLeft(s.raw));
  assert.equal(verifyChain(sqlOf(s.lib), 'maint-key', '').ok, true);
});

test('the job finishes the actor rows in slices; the end state equals an unsliced erasure; the chain verifies after every slice', async () => {
  const one = await heavy(), sl = await heavy();
  eraseMine(one.lib, subjectUser, SUBJ_KEY, { now: NOW, auditInlineRows: 1e9 });
  assert.equal(jobs(one.lib).length, 0);
  const out = eraseMine(sl.lib, subjectUser, SUBJ_KEY, { now: NOW, auditInlineRows: SLICE });
  assert.equal(out.auditPending, true);
  let checks = 0, prev = actorLeft(sl.raw);
  assert.ok(prev > ACTOR_ROWS - SLICE * 2, 'the erasure call left the actor rows for the job: ' + prev);
  const runs = await finish(sl, { each: () => { checks++; const left = actorLeft(sl.raw); assert.ok(prev - left <= SLICE, `slice ${checks} handled ${prev - left} actor rows`); prev = left; assert.equal(verifyChain(sqlOf(sl.lib), 'maint-key', '').ok, true, 'chain after slice ' + checks); } });
  assert.ok(runs >= ACTOR_ROWS / SLICE && runs < 200, 'slices: ' + runs);
  assert.equal(jobs(sl.lib).length, 0, 'the job row (and the addresses in it) is gone');
  assert.deepEqual(rowsOf(sl.raw), rowsOf(one.raw));
  assert.equal(actorLeft(sl.raw), 0);
  assert.equal(count(sl.raw, 'SELECT COUNT(*) AS n FROM audit WHERE detail LIKE ?', '%work %'), count(one.raw, 'SELECT COUNT(*) AS n FROM audit WHERE detail LIKE ?', '%work %'));
  assert.equal(verifyChain(sqlOf(sl.lib), 'maint-key', '').ok, true);
  // the DSAR after the erasure shows nothing of the subject in the trail
  const ex = exportMine(sl.lib, subjectUser, SUBJ_KEY);
  assert.deepEqual(ex.audit || [], []);
  assert.equal(olga(sl.raw), 40, 'other people keep their rows');
});

test('a crash in the middle of a slice (before or after its rewrite) resumes to the same result', async () => {
  const one = await heavy(), sl = await heavy();
  eraseMine(one.lib, subjectUser, SUBJ_KEY, { now: NOW, auditInlineRows: 1e9 });
  eraseMine(sl.lib, subjectUser, SUBJ_KEY, { now: NOW, auditInlineRows: SLICE });
  const real = sl.lib.rewriteAudit.bind(sl.lib);
  let n = 0;
  sl.lib.rewriteAudit = (token, seqs) => {
    n++;
    if (n === 2) throw Object.assign(new Error('crash before the rewrite'), { code: 'CRASH_BEFORE' });
    const r = real(token, seqs);
    if (n === 4) throw Object.assign(new Error('crash after the rewrite, before the cursor is saved'), { code: 'CRASH_AFTER' });
    return r;
  };
  const runs = await finish(sl);
  assert.ok(n >= 4 && runs < 200, `calls ${n}, runs ${runs}`);
  assert.equal(jobs(sl.lib).length, 0);
  assert.deepEqual(rowsOf(sl.raw), rowsOf(one.raw));
  assert.equal(actorLeft(sl.raw), 0);
  assert.equal(verifyChain(sqlOf(sl.lib), 'maint-key', '').ok, true);
});

test('a second erasure request while the first is pending is safe', async () => {
  const s = await heavy();
  eraseMine(s.lib, subjectUser, SUBJ_KEY, { now: NOW, auditInlineRows: SLICE });
  await finish(s, { max: 3 });
  assert.equal(jobs(s.lib).length, 1, 'still pending');
  const again = eraseMine(s.lib, subjectUser, SUBJ_KEY, { now: '2026-12-09T02:00:00.000Z', auditInlineRows: SLICE });
  assert.equal(again.erased, true);
  assert.equal(verifyChain(sqlOf(s.lib), 'maint-key', '').ok, true);
  await finish(s);
  assert.equal(jobs(s.lib).length, 0);
  assert.equal(actorLeft(s.raw), 0);
  assert.equal(olga(s.raw), 40);
  assert.equal(verifyChain(sqlOf(s.lib), 'maint-key', '').ok, true);
});
