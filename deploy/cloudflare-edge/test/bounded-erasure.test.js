// ATL-106: bounded erasure, DSAR and retention. Same data left behind as the old one-shot paths (golden from the baseline code, commit 1a4a777),
// no full-table scan in an erasure (EXPLAIN QUERY PLAN), derived search tables cleaned, slices bounded and resumable.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { eraseMine } from '../src/subject-rights.js';
import { sweep } from '../src/retention.js';
import { verifyChain } from '../src/audit-chain.js';
import { sqlOf } from './hold.js';
import { openScenario, seedScenario, dump, normalize, subjectUser, SUBJ_KEY, SUBJECT } from './bounded-scenario.js';
import { T1, build, reset, user, REF } from './maint-fixture.js';
import * as maintenance from '../src/maintenance.js';
import { exportMine } from '../src/subject-rights.js';
import { sweepConsent } from '../src/retention.js';
import * as privacy from '../src/privacy.js';

const GOLDEN = fileURLToPath(new URL('./bounded-golden.json', import.meta.url));
const golden = process.env.WRITE_GOLDEN ? {} : JSON.parse(readFileSync(GOLDEN, 'utf8'));
const finish = () => { if (process.env.WRITE_GOLDEN) writeFileSync(GOLDEN, JSON.stringify(golden, null, 1) + '\n'); };
const NOW = '2030-01-01T00:00:00.000Z';

test('erasure leaves the same data behind as the old one-shot path (golden)', async () => {
  const s = openScenario();
  await seedScenario(s);
  const out = eraseMine(s.lib, subjectUser, SUBJ_KEY, { now: '2026-12-09T01:00:00.000Z' });
  assert.equal(verifyChain(sqlOf(s.lib), 'maint-key', '').ok, true, 'the audit chain verifies after erasure');
  const got = { counts: normalize(out.counts), pending: normalize(out.pendingReview), refused: out.auditRefused || null, headMoved: out.auditHead === out.auditPreviousHead, dump: dump(s.raw) };
  if (process.env.WRITE_GOLDEN) golden.erase = got;
  else assert.deepEqual(got, golden.erase);
});

test('the retention sweep leaves the same data behind as the old one-shot path (golden)', async () => {
  const s = openScenario();
  await seedScenario(s);
  const out = sweep(s.lib, { tenant: T1, now: NOW });
  assert.equal(verifyChain(sqlOf(s.lib), 'maint-key', '').ok, true);
  const got = { out: normalize({ ...out, auditHead: undefined, auditPreviousHead: undefined }), dump: dump(s.raw) };
  if (process.env.WRITE_GOLDEN) golden.retention = got;
  else assert.deepEqual(got, golden.retention);
});

const quiet = async fn => { const o = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = o; } };
const SMALL = { stories: 200, audit: 300 }, LARGE = { stories: 2000, audit: 3000 };
const admin = user('admin@mantu.com', 'admin');
const count = (raw, sql, ...p) => Number(raw.exec(sql, ...p).toArray()[0].n);
const names = r => (r.items || r.rows || r.references || r);

// The subject owns the same three stories at every size, so the cost of erasing them must not grow with the data.
async function withSubject(size) {
  const b = await build(size);
  for (let i = 0; i < 3; i++) await b.lib.upsert(subjectUser, { localId: 'mine' + i, reference: REF('Subject story ' + i) });
  b.lib.recorded(() => { for (let i = 0; i < 4; i++) b.lib.log('library', 'olga@mantu.com', 'note', 'shared with ' + SUBJECT + ' ' + i); });
  return b;
}

// ---- no full-table scan in an erasure ----
const ALLOW_SCAN = [/sqlite_master/, /CONSTANT ROW/, /json_each/, /pragma_table_info/];
test('an erasure of one subject has no full-table scan: every statement is a SEARCH by an index (EXPLAIN QUERY PLAN)', async () => {
  const { lib, raw, meter } = await withSubject(LARGE);
  reset(meter); meter.log = [];
  eraseMine(lib, subjectUser, SUBJ_KEY, { auditInlineRows: 200 });
  const seen = new Set(), scans = [];
  for (const [q, p] of meter.log) {
    if (!/^\s*(SELECT|UPDATE|DELETE)/i.test(q)) continue;
    const key = q.replace(/\s+/g, ' ');
    if (seen.has(key)) continue; seen.add(key);
    let plan;
    try { plan = raw.exec('EXPLAIN QUERY PLAN ' + q, ...p).toArray().map(r => r.detail); } catch { continue; }
    // the audit tip lookup (ORDER BY seq DESC LIMIT 1) stops at its first row
    for (const d of plan) if (/^SCAN /.test(d) && !ALLOW_SCAN.some(re => re.test(d)) && !/ORDER BY seq DESC LIMIT 1|LIMIT 0$/i.test(key)) scans.push(d + '  <=  ' + key.slice(0, 140));
  }
  assert.deepEqual(scans, []);
});

test('budget: erasing the same subject costs the same at 200 stories / 300 audit rows as at 2000 / 3000', async () => {
  const run = async size => { const { lib, meter } = await withSubject(size); reset(meter); eraseMine(lib, subjectUser, SUBJ_KEY, { auditInlineRows: 200 }); return { statements: meter.statements, rows: meter.rows, auditRows: meter.auditRows }; };
  const small = await run(SMALL), large = await run(LARGE);
  assert.ok(large.statements <= small.statements + 10, `statements ${small.statements} -> ${large.statements}`);
  assert.ok(large.rows <= small.rows + 400, `rows ${small.rows} -> ${large.rows}`);
  assert.ok(large.auditRows <= small.auditRows + 400, `audit rows ${small.auditRows} -> ${large.auditRows}`);
});

// ---- the derived search tables ----
test('erasure removes the subject from ref_index, ref_terms, ref_tags and ref_people: a search for the name finds nothing', async () => {
  const s = openScenario();
  const olga = user('olga@mantu.com');
  await s.lib.upsert(subjectUser, { localId: 'z1', reference: { ...REF('Zorblax claims project'), consultant: { name: 'Zorblax Quimby', role: 'Lead' } } });
  await s.lib.upsert(olga, { localId: 'z2', reference: REF('Olga project with a listed colleague', { consultants: [{ name: 'Zorblax Quimby', email: SUBJECT, role: 'Dev' }] }) });
  const find = () => names(s.lib.list(admin, { q: 'zorblax' })).length;
  assert.ok(find() >= 1, 'the name is searchable before erasure');
  assert.ok(count(s.raw, 'SELECT COUNT(*) AS n FROM ref_people WHERE email = ?', SUBJECT) >= 1);
  eraseMine(s.lib, subjectUser, SUBJ_KEY);
  assert.equal(find(), 0, 'a search for the name returns nothing');
  assert.equal(count(s.raw, "SELECT COUNT(*) AS n FROM ref_terms WHERE term LIKE 'zorblax%' OR term LIKE 'quimby%'"), 0);
  assert.equal(count(s.raw, "SELECT COUNT(*) AS n FROM ref_index WHERE terms LIKE '%zorblax%' OR terms LIKE '%quimby%'"), 0);
  assert.equal(count(s.raw, "SELECT COUNT(*) AS n FROM ref_tags WHERE lower(value) LIKE '%zorblax%' OR lower(value) LIKE '%quimby%'"), 0);
  assert.equal(count(s.raw, 'SELECT COUNT(*) AS n FROM ref_people WHERE email = ?', SUBJECT), 0);
});

test('an index that is not complete yet makes erasure read the stories the old way, with the same result', async () => {
  const a = openScenario(), b = openScenario();
  await seedScenario(a); await seedScenario(b);
  b.raw.exec("INSERT OR REPLACE INTO ref_index_state (name, value) VALUES ('people', '0')");
  b.raw.exec('DELETE FROM ref_people');
  const lib = openScenario({ raw: b.raw }).lib; // a new Library re-reads the index flags
  assert.equal(lib.peopleReady(), false);
  const opt = { now: '2026-12-09T01:00:00.000Z' };
  const ra = eraseMine(a.lib, subjectUser, SUBJ_KEY, opt), rb = eraseMine(lib, subjectUser, SUBJ_KEY, opt);
  assert.deepEqual(normalize(rb.counts), normalize(ra.counts));
  assert.deepEqual(dump(b.raw), dump(a.raw));
});
test('backfillPeople fills ref_people in chunks and then switches erasure to the index', async () => {
  const s = openScenario();
  await seedScenario(s);
  s.raw.exec("INSERT OR REPLACE INTO ref_index_state (name, value) VALUES ('people', '0')");
  s.raw.exec('DELETE FROM ref_people');
  const lib = openScenario({ raw: s.raw }).lib;
  assert.equal(lib.peopleReady(), false);
  let slices = 0;
  for (; slices < 50;) { slices++; if (lib.backfillPeople(3).complete) break; }
  assert.ok(slices >= 2 && lib.peopleReady(), 'slices ' + slices);
  assert.ok(count(s.raw, 'SELECT COUNT(*) AS n FROM ref_people') > 0);
});

// ---- the audit part of an erasure continues as a job ----
test('an erasure whose audit search does not fit inline continues as a resumable job with the same result as one pass', async () => {
  const one = openScenario(), sliced = openScenario();
  for (const s of [one, sliced]) await seedScenario(s, { extraAudit: 600 });
  const opt = { now: '2026-12-09T01:00:00.000Z' };
  eraseMine(one.lib, subjectUser, SUBJ_KEY, opt);
  const out = eraseMine(sliced.lib, subjectUser, SUBJ_KEY, { ...opt, auditInlineRows: 100 });
  assert.equal(out.auditPending, true);
  const job = lib => maintenance.status(lib).filter(j => j.name.startsWith('erase-audit:'));
  assert.equal(job(sliced.lib).length, 1);
  const again = openScenario({ raw: sliced.raw }); // a restart: a new Library over the same database
  let t = Date.parse('2026-12-09T05:00:00.000Z'), runs = 0, lib = sliced.lib;
  while (job(lib).length && runs < 40) {
    t += 5000; runs++;
    await quiet(() => maintenance.runDue(lib, { env: {}, budget: { rows: 100, ms: 200, gapMs: 1000 }, now: t }));
    lib = again.lib;
  }
  assert.ok(runs >= 2 && runs < 40, 'it took more than one slice: ' + runs);
  assert.equal(job(again.lib).length, 0, 'the job row (and the addresses in it) is gone');
  assert.deepEqual(dump(sliced.raw).audit, dump(one.raw).audit, 'the same audit rows are tombstoned as in one pass');
  // what still holds the address is the same as after one pass: a longer address that merely contains it, and another tenant's row
  const left = r => count(r.raw, 'SELECT COUNT(*) AS n FROM audit WHERE detail LIKE ?', '%' + SUBJECT + '%');
  assert.equal(left(sliced), left(one));
  assert.equal(verifyChain(sqlOf(again.lib), 'maint-key', '').ok, true);
});

// ---- retention in slices ----
test('budget: one retention slice costs the same at 200 stories / 300 audit rows as at 2000 / 3000', async () => {
  const run = async size => {
    const { lib, meter } = await build({ ...size, drafts: 40 });
    reset(meter);
    const r = sweep(lib, { tenant: T1, now: NOW, consent: false, budget: 120 });
    return { statements: meter.statements, rows: meter.rows, auditRows: meter.auditRows, done: r.done };
  };
  const small = await run(SMALL), large = await run(LARGE);
  assert.ok(large.statements <= small.statements + 10, `statements ${small.statements} -> ${large.statements}`);
  assert.ok(large.rows <= small.rows + 300, `rows ${small.rows} -> ${large.rows}`);
  assert.ok(large.rows <= 1500, `ceiling: ${large.rows} rows`);
});
test('retention in slices, with a restart between them, leaves the same data as one pass and moves the audit watermark', async () => {
  const one = openScenario(), sl = openScenario();
  for (const s of [one, sl]) await seedScenario(s, { extraStories: 40, extraAudit: 300 });
  const total = sweep(one.lib, { tenant: T1, now: NOW });
  let cursor = {}, lib = sl.lib, slices = 0;
  const sum = {};
  for (; slices < 100;) {
    const r = sweep(lib, { tenant: T1, now: NOW, consent: false, budget: 60, cursor });
    slices++;
    for (const [k, v] of Object.entries(r.counts)) if (typeof v === 'number') sum[k] = (sum[k] || 0) + v;
    if (r.done) break;
    cursor = JSON.parse(JSON.stringify(r.cursor));
    if (slices === 2) lib = openScenario({ raw: sl.raw }).lib;
  }
  assert.ok(slices >= 4 && slices < 100, 'several slices: ' + slices);
  // each slice draws its own erasure token, so tokens are blanked before comparing
  assert.deepEqual(dump(sl.raw, { strip: true }), dump(one.raw, { strip: true }));
  for (const k of ['draftReferences', 'withdrawnReferences', 'auditRows']) assert.equal(sum[k] || 0, total[k] || 0, k);
  assert.equal(verifyChain(sqlOf(lib), 'maint-key', '').ok, true);
  const w = Number(sl.raw.exec('SELECT value FROM ref_index_state WHERE name = ?', 'audit_swept|' + T1).toArray()[0]?.value || 0);
  assert.ok(w > 0, 'the watermark moved: ' + w);
});
test('the retention job on the alarm finishes in slices and records its runs', async () => {
  const s = openScenario();
  await seedScenario(s, { extraStories: 40, extraAudit: 300 });
  maintenance.ensureJob(s.lib, 'retention', { email: 'atlas-cron', role: 'system', tenant: T1, tenantEnforced: true }, '2026-12-09T00:00:00.000Z');
  let t = Date.parse('2026-12-09T05:00:00.000Z'), j;
  for (let n = 0; n < 80; n++) {
    t += 2000;
    await quiet(() => maintenance.runDue(s.lib, { env: {}, budget: { rows: 60, ms: 200, gapMs: 1000 }, now: t }));
    j = maintenance.status(s.lib).find(x => x.name === 'retention');
    if (!j.running && j.runs > 0) break;
  }
  assert.ok(j.runs >= 3 && !j.running, JSON.stringify(j));
  assert.equal(count(s.raw, "SELECT COUNT(*) AS n FROM refs WHERE id IN ('old-draft', 'old-withdrawn') AND merged_into = 'erased'"), 2);
});

// ---- consent receipts in slices ----
test('consent retention in slices deletes what the one-shot sweep deletes, a page of subjects at a time', async () => {
  const mk = () => { const s = openScenario(); privacy.ensure(s.lib); return s; };
  const a = mk(), b = mk();
  for (const s of [a, b]) for (let i = 0; i < 25; i++) s.lib.recorded(() => s.raw.exec("INSERT INTO consent_receipts (id, subject, purpose, granted, notice_version, text_sha256, at, channel) VALUES (?, ?, 'memory', 1, 'v', 'h', ?, 'api')",
    'r' + i, 'subject' + String(i).padStart(2, '0'), i % 2 ? '2018-01-01T00:00:00.000Z' : '2026-12-01T00:00:00.000Z'));
  const full = sweepConsent(a.lib, { tenant: '' });
  const counts = {};
  for (let cursor = {}, i = 0; i < 20; i++) {
    const r = sweepConsent(b.lib, { tenant: '', budget: 5, cursor });
    for (const [k, v] of Object.entries(r.counts)) counts[k] = (counts[k] || 0) + v;
    if (r.done) break;
    cursor = r.cursor;
  }
  assert.ok(full.consentReceipts > 0);
  assert.equal(counts.consentReceipts, full.consentReceipts);
  assert.deepEqual(b.raw.exec('SELECT subject FROM consent_receipts ORDER BY subject').toArray(), a.raw.exec('SELECT subject FROM consent_receipts ORDER BY subject').toArray());
});

// ---- DSAR export pages ----
async function manyOwned(n, audit = 0) {
  const s = openScenario();
  const base = await s.lib.upsert(subjectUser, { localId: 'base', reference: REF('Base') });
  const row = s.raw.exec('SELECT data, state FROM refs WHERE id = ?', base.id).toArray()[0];
  s.raw.transactionSync(() => { for (let i = 0; i < n; i++) s.raw.exec(`INSERT INTO refs (id, owner, local_id, title, status, revision, content_hash, practice, industry, country, manager_email, members, quality_score, created_at, updated_at, updated_by, next_review, merged_into, data, state, embedding, tenant)
    VALUES (?, ?, ?, ?, 'in_review', 1, 'h', '', '', '', '', ',', 1, ?, ?, 'x', '2027-01-01', NULL, ?, ?, NULL, ?)`, 'own' + String(i).padStart(5, '0'), SUBJECT, 'o' + i, 'Own ' + i, '2026-01-01T00:00:' + String(i % 60).padStart(2, '0') + 'Z', '2026-01-01', row.data, row.state, T1); });
  for (let i = 0; i < audit; i++) s.lib.recorded(() => s.lib.log('own00000', SUBJECT, 'edit', 'd' + i));
  return s;
}
test('DSAR export: a small result has the old shape (no cursor); a large one pages and the pages add up to everything', async () => {
  const small = await manyOwned(5, 3);
  const one = exportMine(small.lib, subjectUser, SUBJ_KEY);
  assert.equal('nextCursor' in one, false);
  assert.equal(one.references.length, 6);
  const big = await manyOwned(130, 40);
  const first = exportMine(big.lib, subjectUser, SUBJ_KEY, { pageSize: 50 });
  assert.equal(first.references.length, 50);
  assert.ok(first.nextCursor, 'there is a next page');
  assert.equal(first.schema, 'atlas.subject-export.v1');
  const all = exportMine(big.lib, subjectUser, SUBJ_KEY);
  const refs = [...first.references], audit = [...first.audit];
  let pages = 1, cur = first.nextCursor;
  while (cur && pages < 20) {
    const p = exportMine(big.lib, subjectUser, SUBJ_KEY, { cursor: cur, pageSize: 50 });
    assert.equal(p.continued, true);
    assert.equal('consentReceipts' in p, false, 'a continuation carries only the sections that had rows left');
    refs.push(...(p.references || [])); audit.push(...(p.audit || [])); pages++; cur = p.nextCursor;
  }
  assert.equal(pages, 3);
  assert.deepEqual(refs.map(r => r.id), all.references.map(r => r.id), 'every story once, in order');
  assert.equal(new Set(refs.map(r => r.id)).size, 131);
  assert.deepEqual(audit, all.audit);
  assert.ok(all.audit.length >= 40);
  assert.throws(() => exportMine(big.lib, subjectUser, SUBJ_KEY, { cursor: '%%%' }), err => err.status === 400);
});
test('budget: a page of the export reads a bounded number of rows however large the tables are', async () => {
  const run = async n => {
    const s = await manyOwned(n, 10), meter = { rows: 0 }, orig = s.lib.rows.bind(s.lib);
    s.lib.rows = (q, ...p) => { const r = orig(q, ...p); meter.rows += r.length; return r; };
    exportMine(s.lib, subjectUser, SUBJ_KEY, { pageSize: 50, auditScanRows: 1000 });
    return meter.rows;
  };
  const small = await run(60), large = await run(600);
  assert.ok(large <= small + 100, `rows ${small} -> ${large}`);
});

test('the ref-people job on the alarm backfills ref_people in slices and sets the flag', async () => {
  const s = openScenario();
  await seedScenario(s);
  s.raw.exec("INSERT OR REPLACE INTO ref_index_state (name, value) VALUES ('people', '0')");
  s.raw.exec('DELETE FROM ref_people');
  const lib = openScenario({ raw: s.raw }).lib;
  maintenance.ensureJob(lib, 'ref-people', { email: 'atlas-cron', role: 'system', tenant: T1, tenantEnforced: true }, '2026-12-09T00:00:00.000Z');
  let t = Date.parse('2026-12-09T05:00:00.000Z'), j;
  for (let n = 0; n < 20; n++) {
    t += 2000;
    await quiet(() => maintenance.runDue(lib, { env: {}, budget: { rows: 3, ms: 200, gapMs: 1000 }, now: t }));
    j = maintenance.status(lib).find(x => x.name === 'ref-people');
    if (!j.running && j.runs > 0) break;
  }
  assert.ok(j.runs >= 2 && !j.running, JSON.stringify(j));
  assert.equal(lib.peopleReady(), true);
  assert.ok(count(s.raw, 'SELECT COUNT(*) AS n FROM ref_people') > 0);
});
