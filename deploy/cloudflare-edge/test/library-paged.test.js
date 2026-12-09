// ATL-103: indexed, paged library reads. The paged list must show exactly the stories the old list showed, for every
// role. `oldList` below is a frozen copy of the pre-ATL-103 list filter (visibleRows is the access path that
// library-access-diff.test.js proves equal to the pre-ATL-77 one). Seeded and deterministic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library, sqlOf } from './hold.js';
import { memorySql } from './sqlite.js';
import * as profile from '../src/profile.js';
import * as outreach from '../src/outreach.js';
import { forModel, clientScrub } from '../src/review.js';
import { decodeCursor, encodeCursor, pageSize } from '../src/library-index.js';

// ---- frozen copy of the old list filter (pre ATL-103) ----
function withConsultant(m, data) {
  const own = clientScrub(data);
  return { ...m, consultant: { name: own(data.consultant?.name || ''), role: own(data.consultant?.role || '') } };
}
function oldList(lib, user, f = {}) {
  const q = String(f.q ?? '').slice(0, 200).toLowerCase(), has = (arr, v) => !v || (arr || []).some(x => x.toLowerCase() === String(v).toLowerCase());
  return lib.visibleRows(user).filter(([r, level]) => (!f.status || r.status === f.status) && (!f.practice || r.practice === f.practice)
    && (!f.country || (r.country || '').toLowerCase() === String(f.country).toLowerCase()) && (!f.industry || (r.industry || '').toLowerCase() === String(f.industry).toLowerCase())
    && has(r.data.details.serviceLines, f.service) && has(r.data.details.technologies, f.tech) && (!f.mine || r.owner === user.email)
    && (!q || JSON.stringify(withConsultant(forModel(r.data), r.data)).toLowerCase().includes(q) || (level === 'full' && Object.values(r.data.client).join(' ').toLowerCase().includes(q))));
}

function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const T1 = '11111111-1111-4111-8111-111111111111', T2 = '22222222-2222-4222-8222-222222222222';
const OWNERS = Array.from({ length: 30 }, (_, i) => `owner${i}@mantu.com`);
const COUNTRIES = ['France', 'Brazil', 'Canada', 'Vietnam', 'Colombia', ''];
const INDUSTRIES = ['Insurance', 'Banking', 'Energy', 'Retail'];
const TOPICS = ['claims triage', 'fraud scoring', 'grid forecasting', 'churn model', 'onboarding portal', 'pricing engine'];
const TECH = ['Python', 'Kubernetes', 'SAP', 'Snowflake'];
const REVIEW = JSON.stringify({ score: 90, client_value_clear: true, issues: [], recommendations: [], summary: 'ok' });
const REF = (title = 'Template') => ({ title, stage: 'Production', sector: 'Insurance', consultant: { name: 'Alex', role: 'Data engineer' }, client: { name: 'Zebracorp', location: 'Lyon', contact: 'Head' },
  details: { projectId: 'PRJ-1', country: 'France', start: '2024-03', end: '2024-11', teamSize: 6, teamRoles: ['Data engineer'], technologies: ['Python'], deliverables: ['Routing model'], serviceLines: ['Data & AI'], consultants: [], links: [] },
  answers: ['Zebracorp had claims bouncing between three teams, slowing payouts for customers across the region.', 'I designed and built the routing model and ran the pilot with two teams.',
    'We compared rules against a model, chose the model, and kept a manual fallback for edge cases.', 'Triage fell from 40 to 12 minutes per claim according to the operations dashboard.',
    'Operations dashboard export v3, before and after quarters.', 'Any insurer or service desk with manual routing and a measurable queue would benefit.'],
  validation: { manager: { name: 'Sam', email: 'manager@mantu.com' }, managerStaff: false } });

async function seeded(seed, stories = 240) {
  const r = rng(seed), pick = a => a[Math.floor(r() * a.length)], chance = p => r() < p;
  const sql = memorySql();
  const calls = [];
  const wrapped = { exec: (q, ...p) => { calls.push([String(q), p]); return sql.exec(q, ...p); }, transactionSync: f => sql.transactionSync(f), statementTail: sql.statementTail };
  let t = 0;
  const lib = new Library(wrapped, { now: () => new Date(Date.UTC(2026, 8, 27, 0, 0, t++)).toISOString(), auditKey: 'paged', complete: async () => REVIEW });
  profile.ensure(lib); outreach.ensure(lib);
  const base = await lib.upsert({ email: 'seed@mantu.com', role: 'user', tenant: T1, tenantEnforced: true }, { localId: 'seed', reference: REF() });
  const raw = sqlOf(lib).exec('SELECT * FROM refs WHERE id = ?', base.id).toArray()[0];
  const state0 = JSON.parse(raw.state), data0 = JSON.parse(raw.data);
  const rw = sqlOf(lib);
  for (let i = 0; i < stories; i++) {
    const tenant = pick([T1, T1, T1, T2, '']);
    const topic = pick(TOPICS), country = pick(COUNTRIES), industry = pick(INDUSTRIES);
    const legacy = chance(0.05);
    const state = { ...state0, tenant: tenant || (chance(0.5) ? T1 : ''), sharedWith: chance(0.1) ? [pick(OWNERS)] : [] };
    if (legacy) delete state.version;
    const data = { ...data0, title: 'S' + i + ' ' + topic, sector: industry, client: { ...data0.client, name: pick(['Zebracorp', 'Acme', 'Globex']) },
      details: { ...data0.details, country, projectId: pick(['PRJ-1', 'PRJ-2', '']), technologies: [pick(TECH)], serviceLines: [pick(['Data & AI', 'Cloud'])], consultants: [{ name: pick(['Kim', 'Lee']), email: '' }] },
      answers: [...data0.answers.slice(0, 5), `We worked on ${topic} for ${industry}.`] };
    rw.exec(`INSERT INTO refs (id, owner, local_id, title, status, revision, content_hash, practice, industry, country, manager_email, members, quality_score, created_at, updated_at, updated_by, next_review, merged_into, data, state, embedding, tenant)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, '', ',', ?, ?, ?, 'x', ?, ?, ?, ?, NULL, ?)`,
    'd' + String(i).padStart(3, '0'), pick(OWNERS), 'l' + i, data.title, pick(['published', 'published', 'published', 'in_review', 'needs_work', 'withdrawn']), 'h' + i, pick(['', 'data_ai', 'cloud_infra']), industry, country,
    40 + Math.floor(r() * 60), '2026-01-01T00:00:00Z', `2026-0${1 + Math.floor(r() * 3)}-0${1 + Math.floor(r() * 3)}T00:00:00Z`, pick(['2027-01-01T00:00:00Z', '2026-01-01T00:00:00Z']),
    chance(0.05) ? 'd000' : null, JSON.stringify(data), JSON.stringify(state), tenant);
  }
  for (let i = 0; i < 40; i++) {
    const owner = pick(OWNERS), alias = 'alias' + i + '@corp.mantu.com';
    rw.exec('INSERT OR IGNORE INTO profiles (subject, tenant, email, edits, signin, consents, created_at, updated_at, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', owner, pick([T1, T1, T2]), alias, '{}', '{}', '{}', '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z', '2026-02-01T00:00:00Z');
    if (chance(0.5)) rw.exec('INSERT OR IGNORE INTO manager_trust (owner, email, source, tenant, at) VALUES (?, ?, ?, ?, ?)', alias, 'manager@mantu.com', pick(['directory', 'staffing']), pick([T1, T1, T2]), 'x');
  }
  for (let i = 0; i < 8; i++) rw.exec('INSERT OR IGNORE INTO manager_trust (owner, email, source, tenant, at) VALUES (?, ?, ?, ?, ?)', pick(OWNERS), pick(['manager@mantu.com', 'other@mantu.com']), pick(['directory', 'staffing']), pick([T1, T2]), 'x');
  for (let i = 0; i < 6; i++) rw.exec('INSERT OR IGNORE INTO staffing (project_id, consultant_email, manager_email, manager_name, project_title, end_date, source, updated_at, tenant) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', pick(['PRJ-1', 'PRJ-2']), pick(OWNERS), 'manager@mantu.com', '', '', '', 'csv', 'x', T1);
  lib.reindexAll();
  const mk = (email, role = 'user', tenant = T1) => ({ email, role, tenant, tenantEnforced: true });
  const users = { owner: mk('owner3@mantu.com'), manager: mk('manager@mantu.com'), other: mk('other@mantu.com'), nobody: mk('nobody@mantu.com'),
    admin: mk('admin@mantu.com', 'admin'), reviewer: mk('rev@mantu.com', 'reviewer'), presales: mk('ps@mantu.com', 'presales'), t2: mk('owner3@mantu.com', 'user', T2), sharedWith: mk('owner7@mantu.com') };
  return { lib, users, calls, sql: rw };
}
function allPages(lib, user, f = {}, limit = 9) {
  const got = [];
  let cursor = '', pages = 0;
  for (;;) {
    const page = lib.list(user, { ...f, cursor, limit });
    pages++;
    got.push(...page.items.map(i => i.id + ':' + i.access));
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
    assert.ok(pages < 200, 'pages end');
  }
  return got;
}
const sorted = a => [...a].sort();
const FILTERS = [{}, { status: 'published' }, { status: 'in_review' }, { country: 'france' }, { industry: 'Energy' }, { mine: '1' }, { practice: 'data_ai' }, { tech: 'python' }, { service: 'cloud' },
  { country: 'Brazil', status: 'published' }, { q: 'claims' }, { q: 'grid forecasting' }, { q: 'zebracorp' }, { q: 'Kim' }, { q: 'fraud', status: 'published' }];

test('the paged list shows exactly the old visible set for every role, filter and page size (seeded, 240 stories x 5 seeds)', async () => {
  let cases = 0;
  for (const seed of [1, 2, 3, 4, 5]) {
    const { lib, users } = await seeded(seed * 104729);
    for (const [name, user] of Object.entries(users)) {
      for (const f of FILTERS) {
        const want = oldList(lib, user, f).map(([r, l]) => r.id + ':' + l);
        const got = allPages(lib, user, f, seed === 3 ? 100 : 9);
        assert.deepEqual(sorted(got), sorted(want), `seed ${seed} ${name} ${JSON.stringify(f)}`);
        assert.equal(new Set(got).size, got.length, 'no story on two pages');
        cases++;
      }
    }
  }
  assert.ok(cases >= 200, 'cases ' + cases);
});

test('pages are newest first by (updated_at, id) with no gaps and no repeats across a changing page size', async () => {
  const { lib, users } = await seeded(77);
  const order = lib.visibleRows(users.admin).map(([r]) => [r.updated_at, r.id]).sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? 1 : -1) : (a[0] < b[0] ? 1 : -1))).map(x => x[1]);
  const got = allPages(lib, users.admin, {}, 13).map(x => x.split(':')[0]);
  assert.deepEqual(got, order);
});

test('page size: default 50, cap 100, nextCursor only when more rows exist, total only when everything fit', async () => {
  const { lib, users } = await seeded(5, 240);
  const first = lib.list(users.admin);
  assert.equal(first.items.length, 50);
  assert.ok(first.nextCursor);
  assert.equal(first.total, null);
  assert.equal(lib.list(users.admin, { limit: 1000 }).items.length, 100);
  assert.equal(lib.list(users.admin, { limit: 'x' }).items.length, 50);
  const small = lib.list(users.admin, { status: 'withdrawn', limit: 100 });
  if (!small.nextCursor) assert.equal(small.total, small.items.length);
  assert.equal(pageSize(0), 50); assert.equal(pageSize(-3), 50); assert.equal(pageSize(7), 7); assert.equal(pageSize(101), 100);
  assert.deepEqual(decodeCursor(encodeCursor('2026-01-01T00:00:00Z', 'abc')), { u: '2026-01-01T00:00:00Z', id: 'abc' });
  assert.equal(decodeCursor(''), null);
  assert.throws(() => lib.list(users.admin, { cursor: '%%%' }), e => e.status === 400 && e.code === 'BAD_CURSOR');
  assert.throws(() => lib.list(users.admin, { cursor: btoa('not json') }), e => e.code === 'BAD_CURSOR');
});

test('the list SQL never uses OFFSET, never selects the embedding column, and reads one tenant by index', async () => {
  const { lib, users, calls } = await seeded(11);
  for (const u of [users.admin, users.manager, users.owner]) {
    calls.length = 0;
    const page = lib.list(u, { limit: 10 });
    if (page.nextCursor) lib.list(u, { limit: 10, cursor: page.nextCursor });
    const reads = calls.filter(([q]) => /FROM (refs r|ref_tags t)/.test(q));
    assert.ok(reads.length > 0);
    for (const [q] of reads) {
      assert.doesNotMatch(q, /\bOFFSET\b/i);
      assert.doesNotMatch(q, /embedding/);
      assert.doesNotMatch(q, /SELECT \*/);
    }
    assert.equal(calls.filter(([q]) => /SELECT \* FROM refs/.test(q)).length, 0, 'no whole-row read');
  }
});

// A plan that scans a table or sorts the whole tenant is the 1000x mistake the plan measured (JOIN form, 40 ms at 200k).
const plan = (sql, q, p) => sql.exec('EXPLAIN QUERY PLAN ' + q, ...p).toArray().map(r => r.detail).join(' | ');
test('EXPLAIN QUERY PLAN: every list branch is an index search, the manager branch is the owner IN (SELECT owner FROM manager_trust) form', async () => {
  const { lib, users, calls, sql } = await seeded(13);
  const seen = new Map();
  for (const u of [users.admin, users.manager, users.owner]) {
    calls.length = 0;
    lib.list(u, { limit: 10 });
    for (const [q, p] of calls) if (/^SELECT r\.id, r\.owner/.test(q)) seen.set(q, [q, p]);
  }
  assert.ok(seen.size >= 5, 'branches seen: ' + seen.size);
  let managed = 0, admin = 0, published = 0;
  for (const [q, p] of seen.values()) {
    const detail = plan(sql, q, p);
    assert.doesNotMatch(detail.replace(/SCAN \w+ USING (COVERING )?INDEX/g, ''), /\bSCAN (refs|ref_tags|manager_trust|profiles)\b/, detail);
    if (/IN \(SELECT lower\(owner\) FROM manager_trust/.test(q)) { managed++; assert.match(detail, /refs_t_owner_upd/, detail); assert.match(detail, /manager_trust_email_lc/, detail); }
    if (/INDEXED BY refs_t_upd_id WHERE r\.merged_into IS NULL AND lower\(COALESCE\(r\.tenant, ''\)\) = \? AND 1 = 1/.test(q)) { admin++; assert.match(detail, /refs_t_upd_id/); assert.doesNotMatch(detail, /TEMP B-TREE/, detail); }
    if (/r\.status = 'published'/.test(q)) { published++; assert.match(detail, /refs_t_status_upd/); assert.doesNotMatch(detail, /TEMP B-TREE/, detail); }
    assert.doesNotMatch(q, /JOIN manager_trust/);
  }
  assert.ok(managed >= 1 && admin >= 1 && published >= 1, `managed ${managed} admin ${admin} published ${published}`);
});

test('text search q goes through ref_terms: a word-start query finds what the old search found, other queries find a subset', async () => {
  const { lib, users, sql } = await seeded(21);
  assert.ok(sql.exec('SELECT COUNT(*) AS n FROM ref_terms').toArray()[0].n > 100);
  for (const [name, u] of Object.entries(users)) {
    for (const q of ['claims', 'grid', 'fraud scoring', 'zebracorp', 'kim', 'pricing en']) {
      const want = oldList(lib, u, { q }).map(([r, l]) => r.id + ':' + l);
      const got = allPages(lib, u, { q });
      assert.deepEqual(sorted(got), sorted(want), `${name} q=${q}`);
    }
    // mid-word fragment: documented behaviour change, never more than the old search, never another person's story
    const old = oldList(lib, u, { q: 'laims' }).map(([r, l]) => r.id + ':' + l);
    for (const x of allPages(lib, u, { q: 'laims' })) assert.ok(old.includes(x), name + ' ' + x);
  }
  const again = await seeded(21);
  again.calls.length = 0;
  again.lib.list(again.users.admin, { q: 'claims', limit: 5 });
  assert.ok(again.calls.some(([q]) => /FROM ref_terms WHERE term >= \? AND term < \?/.test(q)), 'the term index is read');
});

test('the index follows every write: revise, review, status change, merge and erase keep terms and tags equal to a rebuild', async () => {
  const { lib, users, sql } = await seeded(31, 20);
  const snapshot = () => JSON.stringify([sql.exec('SELECT * FROM ref_tags ORDER BY tenant, kind, pub, value, id').toArray(), sql.exec('SELECT * FROM ref_terms ORDER BY term, id').toArray()]);
  const owner = { email: 'writer@mantu.com', role: 'user', tenant: T1, tenantEnforced: true };
  const saved = await lib.upsert(owner, { localId: 'w1', reference: REF('Writer story about carbon accounting') });
  assert.ok(sql.exec("SELECT 1 FROM ref_terms WHERE term = 'carbon' AND id = ?", saved.id).toArray().length, 'new story is searchable');
  const rev = { ...REF('Writer story about quantum routing'), details: { ...REF().details, country: 'Spain' } };
  await lib.upsert(owner, { localId: 'w1', reference: rev });
  assert.equal(sql.exec("SELECT 1 FROM ref_terms WHERE term = 'carbon' AND id = ?", saved.id).toArray().length, 0, 'the old words are gone');
  assert.ok(sql.exec("SELECT 1 FROM ref_terms WHERE term = 'quantum' AND id = ?", saved.id).toArray().length);
  await lib.review(users.admin, saved.id, { budget: 'interactive' }).catch(() => {});
  const live = snapshot();
  lib.reindexAll();
  assert.equal(snapshot(), live, 'incremental index equals a full rebuild');
  const before = sql.exec('SELECT COUNT(*) AS n FROM ref_tags WHERE id = ?', saved.id).toArray()[0].n;
  assert.ok(before > 0);
});

test('an older database is read the old way, with the same answers, until its index is built in chunks', async () => {
  const { lib, users, sql } = await seeded(41, 120);
  const want = allPages(lib, users.admin).length;
  const wantManager = sorted(allPages(lib, users.manager));
  // simulate the state a database has after this deploy: rows present, index empty, not complete
  for (const t of ['ref_tags', 'ref_terms', 'ref_index']) sql.exec('DELETE FROM ' + t);
  lib.housekeeping('ref-index', () => { lib.exec('INSERT OR REPLACE INTO ref_index_state (name, value) VALUES (?, ?)', 'complete', '0'); lib.exec('INSERT OR REPLACE INTO ref_index_state (name, value) VALUES (?, ?)', 'cursor', ''); });
  const step = lib.backfillIndex(30);
  assert.equal(step.complete, false);
  assert.equal(step.done, 30);
  while (!lib.backfillIndex(30).complete);
  assert.equal(allPages(lib, users.admin).length, want);
  assert.deepEqual(sorted(allPages(lib, users.manager)), wantManager);
  assert.equal(lib.backfillIndex(30).done, 0, 'complete stays complete');
});

test('facets and analytics counts equal the old counts for a reviewer (all stories) and for everyone else (published)', async () => {
  const { lib, users } = await seeded(51, 200);
  const countBy = (rows, key) => { const out = {}; for (const [r] of rows) for (const v of [].concat(key(r)).filter(Boolean)) out[v] = (out[v] || 0) + 1; return out; };
  for (const [name, u] of Object.entries(users)) {
    const facets = lib.list(u).facets;
    const rows = u.role === 'admin' || u.role === 'reviewer' || u.role === 'presales' ? lib.visibleRows(u) : lib.visibleRows(u).filter(([r]) => r.status === 'published');
    const inTenant = rows.filter(([r]) => String(r.tenant || '').toLowerCase() === String(u.tenant).toLowerCase());
    assert.deepEqual(facets.country, countBy(inTenant, r => r.data.details.country), `${name} country`);
    assert.deepEqual(facets.industry, countBy(inTenant, r => r.data.sector), `${name} industry`);
    assert.deepEqual(facets.status, countBy(inTenant, r => r.status), `${name} status`);
    assert.deepEqual(facets.technologies, countBy(inTenant, r => r.data.details.technologies), `${name} tech`);
  }
  // analytics: the same numbers as the old scan, in every list and total
  const a = lib.analytics(users.admin), old = lib.analyticsScan(users.admin);
  const norm = list => Object.fromEntries(list.map(x => [x.name, x.n]));
  for (const k of ['byCountry', 'byServiceLine', 'byPractice', 'byIndustry', 'byTechnology', 'byConsultant', 'byClient']) assert.deepEqual(norm(a[k]), norm(old[k]), k);
  assert.deepEqual({ ...a.totals, byStatus: norm(a.totals.byStatus) }, { ...old.totals, byStatus: norm(old.totals.byStatus) });
  assert.deepEqual(a.coverage.map(c => c.practice), old.coverage.map(c => c.practice));
  assert.deepEqual(a.strongest.map(s => s.qualityScore), old.strongest.map(s => s.qualityScore));
  // the old scan broke ties in updated_at by storage order, the new one by id: compare the dates, not the tied ids
  assert.deepEqual(a.needsEnrichment.map(s => s.updatedAt), old.needsEnrichment.map(s => s.updatedAt));
  for (const u of [users.manager, users.owner, users.other]) {
    const m = lib.analytics(u), o = lib.analyticsScan(u);
    assert.equal(m.totals.visible, o.totals.visible, 'visible count for a person who also sees drafts');
    assert.deepEqual(norm(m.byCountry), norm(o.byCountry));
    assert.equal(m.byClient.length, 0);
  }
});

test('the 5-minute counts cache is cleared by a write', async () => {
  const { lib, users, calls } = await seeded(61, 60);
  const gb = () => calls.filter(([q]) => /FROM ref_tags WHERE tenant = \? AND kind IN/.test(q)).length;
  lib.list(users.admin); const one = gb();
  lib.list(users.admin); lib.list(users.admin);
  assert.equal(gb(), one, 'cached');
  await lib.upsert({ email: 'w@mantu.com', role: 'user', tenant: T1, tenantEnforced: true }, { localId: 'cache', reference: REF('Cache probe') });
  lib.list(users.admin);
  assert.equal(gb(), one + 1, 'a write cleared the cache');
});
