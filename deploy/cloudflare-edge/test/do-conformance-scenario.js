// One Library scenario, run twice: on node:sqlite (test/sqlite.js) and inside a real Durable Object in workerd
// (test/workerd-do-conformance.test.js). The two digests must be equal. It covers the SQL that the status log lists as
// "not verified on a real Durable Object": the ATL-103 index (json_each inside INSERT ... SELECT, FTS-style word rows,
// partial and expression indexes), keyset list pages, ATL-106 erasure (row-value DELETE) and its sliced audit job,
// the paged DSAR export and the sliced retention sweep. Synthetic data only. No network, no provider.
// The digest keeps counts, titles, flags and the schema; it leaves out ids and hashes that depend on random values.
import { Library } from '../src/library.js';
import * as chain from '../src/audit-chain.js';
import * as profile from '../src/profile.js';
import * as retention from '../src/retention.js';
import * as rights from '../src/subject-rights.js';
import * as maintenance from '../src/maintenance.js';

const KEY = 'conformance-key';
const T1 = '11111111-1111-4111-8111-111111111111', T2 = '22222222-2222-4222-8222-222222222222';
const COUNTRIES = ['France', 'Brazil', 'Canada', 'Vietnam', 'Colombia'];
const SECTORS = ['Insurance', 'Banking', 'Energy'];

const REF = (title, sector = 'Insurance', country = 'France') => ({
  title, stage: 'Production', sector, consultant: { name: 'Alex', role: 'Data engineer' },
  client: { name: 'Zebracorp', location: 'Lyon', contact: 'Head of Claims' },
  details: { projectId: 'PRJ-' + title.length, country, start: '2024-03', end: '2024-11', teamSize: 6, teamRoles: ['Data engineer'], technologies: ['Python', 'Kafka'], deliverables: ['Routing model'], serviceLines: ['Data & AI'], consultants: [], links: [] },
  answers: ['Zebracorp had claims bouncing between three teams, slowing payouts for customers across the region.', 'I designed and built the routing model and ran the pilot with two teams.',
    'We compared rules against a model, chose the model, and kept a manual fallback for edge cases.', 'Triage fell from 40 to 12 minutes per claim according to the operations dashboard.',
    'Operations dashboard export v3, before and after quarters.', 'Any insurer or service desk with manual routing and a measurable queue would benefit.'],
  validation: { manager: { name: 'Sam', email: 'manager@mantu.com' }, managerStaff: false },
});

const user = (email, role = 'user', tenant = T1) => ({ email, role, tenant, tenantEnforced: true });
const titles = page => page.items.map(i => i.title ?? i.reference?.title ?? '').sort();

export async function runScenario(sql, { stories = 60 } = {}) {
  let clock = 0;
  const now = () => new Date(Date.UTC(2026, 8, 27, 0, 0, clock++)).toISOString();
  let ids = 0;
  const lib = new Library(sql, { now, newId: () => 'id' + String(++ids).padStart(6, '0'), auditKey: KEY, transactionSync: sql.transactionSync });
  const rows = (q, ...p) => sql.exec(q, ...p).toArray().map(r => ({ ...r }));
  const out = {};

  // Seed: one story through the write path, then raw copies of it in two tenants (as dev/scale-bench.mjs does).
  const template = await lib.upsert(user('owner0@mantu.com'), { localId: 'seed', reference: REF('Claims triage') });
  const base = rows('SELECT * FROM refs WHERE id = ?', template.id)[0];
  const baseState = JSON.parse(base.state), baseData = JSON.parse(base.data);
  sql.transactionSync(() => {
    for (let i = 0; i < stories; i++) {
      const tenant = i % 4 === 3 ? T2 : T1, country = COUNTRIES[i % 5], sector = SECTORS[i % 3];
      const data = JSON.stringify({ ...baseData, title: 'Story ' + i + (i % 7 === 0 ? ' warehouse robotics' : ''), sector, details: { ...baseData.details, projectId: 'PRJ-' + i, country, technologies: i % 2 ? ['Python'] : ['Rust', 'Kafka'] } });
      sql.exec(`INSERT INTO refs (id, owner, local_id, title, status, revision, content_hash, practice, industry, country, manager_email, members, quality_score, created_at, updated_at, updated_by, next_review, merged_into, data, state, embedding, tenant)
        VALUES (?, ?, ?, ?, 'published', 1, ?, '', '', '', '', ',', 90, ?, ?, ?, ?, NULL, ?, ?, NULL, ?)`,
        'story' + String(i).padStart(3, '0'), `owner${i % 9}@mantu.com`, 'l' + i, 'Story ' + i, 'h' + i, '2026-01-01T00:00:00Z',
        `2026-0${1 + (i % 9)}-01T00:00:${String(i % 60).padStart(2, '0')}Z`, 'x', i < 5 ? '2026-01-01T00:00:00Z' : '2027-01-01T00:00:00Z',
        data, JSON.stringify({ ...baseState, tenant }), tenant);
    }
  });
  profile.ensure(lib);
  lib.recorded(() => {});
  sql.transactionSync(() => {
    for (let i = 0; i < 9; i++) sql.exec("INSERT INTO manager_trust (owner, email, source, tenant, at) VALUES (?, 'manager@mantu.com', 'directory', ?, ?)", `owner${i}@mantu.com`, T1, '2026-01-01T00:00:00Z');
  });
  out.reindexAll = lib.reindexAll();
  // The premise of test/sqlite.js: an unknown double-quoted name is the string literal on both engines.
  out.dqs = rows('SELECT "no_such_column" AS v FROM audit LIMIT 1').map(r => r.v);

  // Schema: every table, index (partial and expression ones included) and trigger the Library created, with its SQL.
  out.schema = rows("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type, name");
  out.indexRows = rows("SELECT (SELECT COUNT(*) FROM ref_terms) AS terms, (SELECT COUNT(*) FROM ref_tags) AS tags").map(r => ({ terms: Number(r.terms), tags: Number(r.tags) }));

  // Keyset list pages and search (ATL-103), as manager, admin and a plain user, and the second tenant.
  const ADMIN = user('admin@mantu.com', 'admin'), MANAGER = user('manager@mantu.com'), OWNER = user('owner3@mantu.com'), ADMIN2 = user('admin@mantu.com', 'admin', T2);
  const walk = (u, f = {}) => {
    const seen = [];
    let page = lib.list(u, { ...f, limit: 7 }), pages = 1;
    seen.push(...titles(page));
    while (page.nextCursor && pages < 50) { page = lib.list(u, { ...f, limit: 7, cursor: page.nextCursor }); pages++; seen.push(...titles(page)); }
    return { pages, n: seen.length, titles: seen.sort() };
  };
  out.list = {
    admin: walk(ADMIN), manager: walk(MANAGER), owner: walk(OWNER), admin2: walk(ADMIN2),
    searchWarehouse: walk(ADMIN, { q: 'warehouse' }), searchPrefix: walk(ADMIN, { q: 'robot' }), searchNone: walk(ADMIN, { q: 'zzzznothing' }),
  };
  const first = lib.list(ADMIN, { limit: 5 });
  out.facets = first.facets ?? null;
  out.total = first.total ?? null;
  out.analytics = lib.analytics(ADMIN).totals;

  // More writes through the write path (audit chain, checkpoint), then the chain check.
  const SUBJECT = user('person7@mantu.com');
  for (let i = 0; i < 4; i++) await lib.upsert(SUBJECT, { localId: 'subj' + i, reference: REF('Subject story ' + i, SECTORS[i % 3], COUNTRIES[i % 5]) });
  for (let i = 0; i < 3; i++) await lib.upsert(user('owner1@mantu.com'), { localId: 'w' + i, reference: REF('Written story ' + i) });
  out.chain = (() => { const r = chain.verifyChain(sql, KEY, ''); return { ok: r.ok, checked: r.checked }; })();
  out.scanStale = lib.scanStale({ email: 'atlas-cron', role: 'system', tenant: T1, tenantEnforced: true });

  // Paged DSAR export (ATL-106), small pages so the cursor is exercised.
  let page = rights.exportMine(lib, SUBJECT, 'b'.repeat(64), { pageSize: 3 }), pages = 1, refs = page.references?.length || 0, audit = page.audit?.length || 0;
  while (page.nextCursor && pages < 200) { page = rights.exportMine(lib, SUBJECT, 'b'.repeat(64), { cursor: page.nextCursor, pageSize: 3 }); pages++; refs += page.references?.length || 0; audit += page.audit?.length || 0; }
  out.dsar = { pages, refs, audit };

  // Erasure (row-value DELETE by index) and the sliced erase-audit job, then the chain again.
  const erased = rights.eraseMine(lib, SUBJECT, 'b'.repeat(64), { auditInlineRows: 1 });
  out.erase = { counts: erased.counts ?? null, auditPending: erased.auditPending === true };
  let t = Date.parse('2026-12-10T00:00:00Z'), slices = 0;
  const left = () => maintenance.status(lib).filter(j => j.name.startsWith('erase-audit:')).length;
  while (left() && slices < 500) { t += 5000; slices++; await maintenance.runDue(lib, { env: {}, budget: { rows: 3, ms: 1e9, gapMs: 1000 }, now: t, clock: () => t }); }
  out.eraseJob = { slices, subjectRowsLeft: Number(rows('SELECT COUNT(*) AS n FROM audit WHERE lower(actor) = ?', SUBJECT.email)[0].n) };
  out.chainAfterErase = (() => { const r = chain.verifyChain(sql, KEY, ''); return { ok: r.ok, checked: r.checked }; })();
  out.listAfterErase = walk(ADMIN).n;

  // Sliced retention sweep far in the future, so rows are due.
  const later = '2040-01-01T00:00:00.000Z';
  let r = retention.sweep(lib, { tenant: T1, consent: false, budget: 5, now: later }), rslices = 1;
  while (r && r.done === false && rslices < 1000) { r = retention.sweep(lib, { tenant: T1, consent: false, budget: 5, now: later, cursor: r.cursor }); rslices++; }
  out.retention = { slices: rslices, done: r?.done ?? null };
  out.counts = rows("SELECT (SELECT COUNT(*) FROM refs) AS refs, (SELECT COUNT(*) FROM audit) AS audit, (SELECT COUNT(*) FROM ref_terms) AS terms, (SELECT COUNT(*) FROM ref_tags) AS tags")
    .map(x => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, Number(v)])))[0];
  return out;
}
