// Scale bench for handoff/SCALE_PLAN_100K.md (ATL-100). Dev tool: never deployed, no network. Same harness as library-bench.mjs.
// Run from deploy/cloudflare-edge. SQLITE_PATH=/some/file.db keeps the database on disk (test/sqlite.js), which 50k+ stories need.
// Env: S (stories), A (audit rows), P (profiles), DIM (embedding dims, 0 = none), REVS (revisions per story),
// SINGLE=1 (all stories in one tenant = Mantu case), OPS (comma list), DUE (stale stories for scanStale)
// VEC=1 (ATL-104): give the Library the in-memory fake Vectorize (needs DIM > 0), backfill it, then recommend/index use it. The fake is a
// JavaScript brute-force scan with no network: its time is reported as fakeMs and is NOT Vectorize latency. Read sql, rows and the other ms.
// ATL-106 ops: dsar (export of one person), erase (erasure of that person), retention (slice by slice when the code supports a budget:
// reports the slices, the worst slice and the total). Run dsar and erase before retention: retention deletes. RET_BUDGET sets the slice size.
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const imp = async name => import(pathToFileURL(path.join(SRC, name)).href);
const { memorySql } = await import(pathToFileURL(path.join(HERE, '..', 'test', 'sqlite.js')).href);
const { FakeVectorize } = await import(pathToFileURL(path.join(HERE, '..', 'test', 'fake-vectorize.js')).href);
const scrub = await imp('scrub.js');
const { Library } = await imp('library.js');
const chain = await imp('audit-chain.js');
const profile = await imp('profile.js');
const retention = await imp('retention.js');
const rights = await imp('subject-rights.js');
const N_S = Number(process.env.S || 2000), N_A = Number(process.env.A || 20000), N_P = Number(process.env.P || 1000);
const DIM = Number(process.env.DIM || 0), REVS = Number(process.env.REVS || 0), SINGLE = process.env.SINGLE === '1', DUE = Number(process.env.DUE || 5);
const OPS = (process.env.OPS || 'verify,upsert,get,list,listAdmin,analytics,recommend,index,scanStale,retention,size').split(',');
const RET_BUDGET = Number(process.env.RET_BUDGET || 2000);
// SUBJ_ROWS (ATL-106 follow-up): make the erase subject (person7@mantu.com) the actor of about this many audit rows (default A/80), i.e. a heavy actor.
// ERASE_BUDGET: rows per slice of the erase-audit job (the alarm budget, ATLAS_MAINT_ROWS).
const SUBJ_ROWS = Number(process.env.SUBJ_ROWS || 0), SUBJ_STEP = SUBJ_ROWS > 0 ? Math.max(1, Math.floor(N_A / SUBJ_ROWS)) : 0;
const ERASE_BUDGET = Number(process.env.ERASE_BUDGET || 2000);
const KEY = 'bench-key';
const T1 = '11111111-1111-4111-8111-111111111111', T2 = '22222222-2222-4222-8222-222222222222', T3 = '33333333-3333-4333-8333-333333333333';
const TENANTS = SINGLE ? [T1] : [T1, T1, T2, T3];
const raw = memorySql();
let statements = 0, rowsRead = 0;
const sql = { exec: (...a) => { statements++; const c = raw.exec(...a); return { toArray: () => { const r = c.toArray(); rowsRead += r.length; return r; } }; }, transactionSync: fn => raw.transactionSync(fn), statementTail: raw.statementTail };
let clock = 0;
const now = () => new Date(Date.UTC(2026, 8, 27, 0, 0, clock++)).toISOString();
const REVIEW = JSON.stringify({ score: 90, client_value_clear: true, issues: [], recommendations: [], summary: 'Strong.' });
let rnd = 7; const rand = () => (rnd = (rnd * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const vec = () => { const v = new Array(DIM); for (let i = 0; i < DIM; i++) v[i] = Math.fround(rand() * 0.2 - 0.1); return v; };
const VEC = process.env.VEC === '1' && DIM > 0, fake = VEC ? new FakeVectorize({ dimensions: DIM }) : null;
const lib = new Library(sql, { now, auditKey: KEY, complete: async () => REVIEW, embed: DIM ? async () => vec() : null, vectors: fake, vectorDimensions: DIM || 1024 });
const REF = (title = 'Claims triage') => ({ title, stage: 'Production', sector: 'Insurance', consultant: { name: 'Alex', role: 'Data engineer' },
  client: { name: 'Zebracorp', location: 'Lyon', contact: 'Head of Claims' },
  details: { projectId: 'PRJ-1', country: 'France', start: '2024-03', end: '2024-11', teamSize: 6, teamRoles: ['Data engineer'], technologies: ['Python'], deliverables: ['Routing model'], serviceLines: ['Data & AI'], consultants: [], links: [] },
  answers: ['Zebracorp had claims bouncing between three teams, slowing payouts for customers across the region.', 'I designed and built the routing model and ran the pilot with two teams.',
    'We compared rules against a model, chose the model, and kept a manual fallback for edge cases.', 'Triage fell from 40 to 12 minutes per claim according to the operations dashboard.',
    'Operations dashboard export v3, before and after quarters.', 'Any insurer or service desk with manual routing and a measurable queue would benefit.'],
  validation: { manager: { name: 'Sam', email: 'manager@mantu.com' }, managerStaff: false } });
const user = (email, role = 'user') => ({ email, role, tenant: T1, tenantEnforced: true });
const MANAGER = user('manager@mantu.com'), ADMIN = user('admin@mantu.com', 'admin');
const t0 = performance.now();
const template = await lib.upsert(user('owner0@mantu.com'), { localId: 'seed', reference: REF() });
const base = raw.exec('SELECT * FROM refs WHERE id = ?', template.id).toArray()[0];
const baseState = JSON.parse(base.state), baseData = JSON.parse(base.data);
const CH = 5000;
for (let c = 0; c < N_S; c += CH) raw.transactionSync(() => {
  for (let i = c; i < Math.min(N_S, c + CH); i++) {
    const tenant = TENANTS[i % TENANTS.length];
    const state = JSON.stringify({ ...baseState, tenant });
    const data = JSON.stringify({ ...baseData, title: 'Story ' + i, details: { ...baseData.details, projectId: 'PRJ-' + i, country: ['France', 'Brazil', 'Canada', 'Vietnam', 'Colombia'][i % 5] } });
    const due = i < DUE ? '2026-01-01T00:00:00Z' : '2027-01-01T00:00:00Z';
    raw.exec(`INSERT INTO refs (id, owner, local_id, title, status, revision, content_hash, practice, industry, country, manager_email, members, quality_score, created_at, updated_at, updated_by, next_review, merged_into, data, state, embedding, tenant)
      VALUES (?, ?, ?, ?, 'published', 1, ?, '', '', '', '', ',', 90, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      'story' + i, `owner${i % 100000}@mantu.com`, 'l' + i, 'Story ' + i, 'h' + i, '2026-01-01T00:00:00Z', `2026-0${1 + (i % 9)}-01T00:00:${String(i % 60).padStart(2, '0')}Z`, 'x',
      due, data, state, DIM ? JSON.stringify(vec()) : null, tenant);
    for (let r = 1; r <= REVS; r++) raw.exec('INSERT INTO revisions (id, revision, data, author, at) VALUES (?, ?, ?, ?, ?)', 'story' + i, r + 1, data, 'x', '2026-01-01T00:00:00Z');
  }
});
profile.ensure(lib);
lib.recorded(() => {});
for (let c = 0; c < N_P; c += CH) raw.transactionSync(() => {
  for (let i = c; i < Math.min(N_P, c + CH); i++)
    raw.exec('INSERT INTO profiles (subject, tenant, email, edits, signin, consents, created_at, updated_at, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      `owner${i}@mantu.com`, SINGLE ? T1 : TENANTS[i % TENANTS.length], `alias${i}@mantu.com`, '{}', '{}', '{}', '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z', '2026-02-01T00:00:00Z');
});
raw.transactionSync(() => { for (let i = 0; i < 20; i++) raw.exec("INSERT INTO manager_trust (owner, email, source, tenant, at) VALUES (?, 'manager@mantu.com', 'directory', ?, ?)", `owner${i}@mantu.com`, T1, '2026-01-01T00:00:00Z'); });
const tIndex = performance.now();
if (typeof lib.reindexAll === 'function') lib.reindexAll(); // ATL-103: rows above were written with raw SQL; build the search terms and tag counts
const indexMs = performance.now() - tIndex;
let vectorBackfillMs = 0, vectorSlices = 0;
if (VEC) { const tv = performance.now(); while (!lib.vectorStatus().tenants.every(t => t.ready) && vectorSlices < 2000) { await lib.vectorSlice({ limit: 500 }); vectorSlices++; } vectorBackfillMs = performance.now() - tv; }
const seedRefsMs = performance.now() - t0;
const head = raw.exec('SELECT seq, hash FROM audit WHERE hash IS NOT NULL ORDER BY seq DESC LIMIT 1').toArray()[0];
let prev = head.hash, seq = Number(head.seq);
const withTenant = raw.exec("SELECT name FROM pragma_table_info('audit')").toArray().some(r => r.name === 'tenant');
const t1 = performance.now();
for (let c = 0; c < N_A; c += CH) raw.transactionSync(() => {
  for (let i = c; i < Math.min(N_A, c + CH); i++) {
    seq++;
    const id = i % 3 === 0 ? 'library' : 'story' + (i % N_S), at = i % 2 ? '2019-01-01T00:00:00Z' : '2026-06-01T00:00:00Z';
    const row = { seq, id, actor: SUBJ_STEP && i % SUBJ_STEP === 1 ? 'person7@mantu.com' : i % 2 ? 'person' + (i % 40) + '@mantu.com' : 'atlas', action: 'edit', at, detail: 'd' + i, tenant: TENANTS[i % TENANTS.length], prev_hash: prev };
    const commit = chain.contentCommit(KEY, row, withTenant);
    const hash = chain.rowHash(prev, { id, action: 'edit', at, commit });
    if (withTenant) raw.exec('INSERT INTO audit (seq, id, actor, action, at, detail, tenant, prev_hash, hash, "commit", tombstone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', seq, id, row.actor, 'edit', at, row.detail, row.tenant, prev, hash, commit, '');
    else raw.exec('INSERT INTO audit (seq, id, actor, action, at, detail, prev_hash, hash, "commit", tombstone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', seq, id, row.actor, 'edit', at, row.detail, prev, hash, commit, '');
    prev = hash;
  }
});
try { raw.exec('DELETE FROM audit_checkpoint'); await lib.upsert(user('owner0@mantu.com'), { localId: 'warm-up', reference: REF('Warm up') }); } catch { /* a store from before ATL-101 has no checkpoint */ } // raw audit rows: re-anchor the checkpoint with one write
const seedAuditMs = performance.now() - t1;
// Raw seeding appended audit rows behind the write path (ATL-101): drop the checkpoint and let one warm-up write re-anchor it, as test/scale-budget.test.js does.
// A NEW story on purpose: repeating the earlier 'warm-up' write changes nothing, writes no audit row and would leave no checkpoint.
raw.exec('DELETE FROM audit_checkpoint');
await lib.upsert(user('owner0@mantu.com'), { localId: 'warm-up-anchor', reference: REF('Warm up anchor') });
if (!raw.exec('SELECT seq FROM audit_checkpoint').toArray().length) throw new Error('scale-bench: the warm-up write left no audit checkpoint');
const out = { stories: N_S, audit: N_A, profiles: N_P, dim: DIM, revs: REVS, single: SINGLE, seedRefsMs: Math.round(seedRefsMs), indexMs: Math.round(indexMs), vec: VEC, vectorBackfillMs: Math.round(vectorBackfillMs), vectorSlices, seedAuditMs: Math.round(seedAuditMs), results: {} };
const log = () => console.log(JSON.stringify(out));
async function m(name, fn) {
  const before = statements, rowsBefore = rowsRead, fakeBefore = fake?.queryMs || 0, ts = performance.now();
  let r; try { r = await fn(); } catch (e) { r = 'ERR ' + e.message; }
  out.results[name] = { ms: Math.round((performance.now() - ts) * 10) / 10, ...(VEC ? { fakeMs: Math.round(((fake.queryMs || 0) - fakeBefore) * 10) / 10 } : {}), sql: statements - before, rows: rowsRead - rowsBefore, ...(typeof r === 'object' && r && 'n' in r ? r : {}), ...(typeof r === 'string' ? { r } : {}) };
  console.error(name, JSON.stringify(out.results[name]));
}
if (OPS.includes('verify')) await m('verifyChain', () => { const r = chain.verifyChain(raw, KEY, ''); return { n: r.checked }; });
if (OPS.includes('upsert')) await m('upsert', () => lib.upsert(user('owner1@mantu.com'), { localId: 'bench-1', reference: REF('Bench 1') }).then(() => ({})));
if (OPS.includes('get')) await m('get', () => { const r = lib.get(MANAGER, 'story0'); return { n: r.audit.length }; });
if (OPS.includes('list')) await m('listManager', () => { const r = lib.list(MANAGER); return { n: r.total ?? r.items.length }; });
if (OPS.includes('listAdmin')) await m('listAdmin', () => { const r = lib.list(ADMIN); return { n: r.total ?? r.items.length }; });
if (OPS.includes('analytics')) await m('analytics', () => { const r = lib.analytics(ADMIN); return { n: r.totals.visible }; });
// The query masking (scrub.js) reads every story's client name once per change of the refs table. 'cold' pays it, 'warm' is the steady state.
if (OPS.includes('recommend')) await m('recommendCold', () => lib.recommend(ADMIN, { query: 'An insurer with slow claims triage across teams' }).then(r => ({ n: r.results.length })));
if (OPS.includes('recommend')) await m('recommendWarm', () => lib.recommend(ADMIN, { query: 'An insurer with slow claims triage across teams' }).then(r => ({ n: r.results.length })));
// ATL-114: a story write, then the first recommend / duplicate check after it (the matcher used to be rebuilt from every story here).
if (OPS.includes('afterWrite')) {
  await lib.upsert(user('owner2@mantu.com'), { localId: 'bench-2', reference: REF('Bench 2') });
  await m('recommendAfterWrite', () => lib.recommend(ADMIN, { query: 'An insurer with slow claims triage across teams' }).then(r => ({ n: r.results.length })));
  await lib.upsert(user('owner2@mantu.com'), { localId: 'bench-3', reference: REF('Bench 3') });
  await m('indexAfterWrite', () => lib.index('story1').then(() => ({})));
}
if (OPS.includes('index')) { scrub.libraryNames(lib); await m('indexDedupeWarm', () => lib.index('story1').then(() => ({}))); }
if (OPS.includes('insights')) await m('insights', () => lib.insights(ADMIN).then(r => ({ n: r.basedOn ?? 0 })));
if (OPS.includes('scanStale')) await m('scanStale', () => ({ n: lib.scanStale({ email: 'atlas-cron', role: 'system', tenant: T1, tenantEnforced: true }) }));
// ATL-106: one person who owns three stories, is the actor of about A/80 audit rows and is named in some (the data subject of the next two ops).
const SUBJECT = user('person7@mantu.com');
if (OPS.includes('dsar') || OPS.includes('erase')) for (let i = 0; i < 3; i++) await lib.upsert(SUBJECT, { localId: 'subj' + i, reference: REF('Subject story ' + i) });
if (OPS.includes('dsar')) await m('dsar', () => { const r = rights.exportMine(lib, SUBJECT, 'b'.repeat(64)); return { n: r.references.length + r.audit.length, pages: r.nextCursor ? 'more' : 'one' }; });
if (OPS.includes('dsar') && typeof rights.exportMine === 'function' && rights.exportMine.length >= 0) await m('dsarPages', () => {
  let r = rights.exportMine(lib, SUBJECT, 'b'.repeat(64), { pageSize: 2000 }), pages = 1, worst = 0, rows = (r.references?.length || 0) + (r.audit?.length || 0);
  while (r.nextCursor && pages < 400) { const t = performance.now(); r = rights.exportMine(lib, SUBJECT, 'b'.repeat(64), { cursor: r.nextCursor, pageSize: 2000 }); worst = Math.max(worst, performance.now() - t); pages++; rows += (r.references?.length || 0) + (r.audit?.length || 0); }
  return { n: rows, r: undefined, pages, worstPageMs: Math.round(worst) };
});
if (OPS.includes('erase')) await m('erase', () => { const r = rights.eraseMine(lib, SUBJECT, 'b'.repeat(64)); return { n: r.counts?.auditRows ?? 0, pending: r.auditPending === true }; });
// the rest of the erasure: the erase-audit job, one slice per alarm, until it is gone (reports the slices and the worst one)
if (OPS.includes('erase')) await m('eraseJob', async () => {
  const maintenance = await imp('maintenance.js');
  const left = () => maintenance.status(lib).filter(j => j.name.startsWith('erase-audit:')).length;
  let t = Date.parse('2026-12-10T00:00:00Z'), slices = 0, worst = 0, worstSql = 0;
  const budget = { rows: ERASE_BUDGET, ms: 1e9, gapMs: 1000 };
  while (left() && slices < 100000) {
    t += 5000; slices++;
    const s0 = statements, t0 = performance.now();
    await maintenance.runDue(lib, { env: {}, budget, now: t });
    worst = Math.max(worst, performance.now() - t0); worstSql = Math.max(worstSql, statements - s0);
  }
  const subjectRowsLeft = raw.exec('SELECT COUNT(*) AS n FROM audit WHERE lower(actor) = ?', SUBJECT.email).toArray()[0].n;
  return { n: slices, slices, worstSliceMs: Math.round(worst), worstSliceSql: worstSql, subjectRowsLeft: Number(subjectRowsLeft) };
});
if (OPS.includes('retention')) await m('retention', () => {
  let r = retention.sweep(lib, { tenant: T1, consent: false, budget: RET_BUDGET }), slices = 1, worst = 0;
  if (r && typeof r.done === 'boolean') {
    let t = performance.now();
    for (let guard = 0; !r.done && guard < 100000; guard++) { t = performance.now(); r = retention.sweep(lib, { tenant: T1, consent: false, budget: RET_BUDGET, cursor: r.cursor }); worst = Math.max(worst, performance.now() - t); slices++; }
    return { n: slices, worstSliceMs: Math.round(worst), sliced: true };
  }
  return { n: 1, sliced: false };
});
if (OPS.includes('size')) {
  const pc = raw.exec('PRAGMA page_count').toArray()[0].page_count, ps = raw.exec('PRAGMA page_size').toArray()[0].page_size;
  out.dbBytes = pc * ps;
  try { out.tables = raw.exec('SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY bytes DESC LIMIT 12').toArray(); } catch (e) { out.tables = 'dbstat unavailable'; }
}
log();
