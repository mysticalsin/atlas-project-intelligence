// ATL-100: scale budgets. These count SQL statements and rows materialised per operation, never milliseconds, so CI
// is stable. Each budget says: the count at the larger size must not exceed the count at the smaller size.
// (Rows "read" here are rows returned to the application by exec; the plan tests below also pin the index plans
// so that a full scan cannot hide behind a small result.)
// Audit-chain budgets: ATL-101 checkpointed verification (approved by Tony 2026-12-09) bounds them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library } from './hold.js';
import { memorySql } from './sqlite.js';
import * as chain from '../src/audit-chain.js';
import { FakeVectorize } from './fake-vectorize.js';
import { libraryNames } from '../src/scrub.js';

const KEY = 'budget-key';
const T1 = '11111111-1111-4111-8111-111111111111', T2 = '22222222-2222-4222-8222-222222222222';
const SMALL = { stories: 200, audit: 300 }, LARGE = { stories: 2000, audit: 3000 };
const REVIEW = JSON.stringify({ score: 90, client_value_clear: true, issues: [], recommendations: [], summary: 'Strong.' });
const REF = (title = 'Claims triage') => ({ title, stage: 'Production', sector: 'Insurance', consultant: { name: 'Alex', role: 'Data engineer' },
  client: { name: 'Zebracorp', location: 'Lyon', contact: 'Head of Claims' },
  details: { projectId: 'PRJ-1', country: 'France', start: '2024-03', end: '2024-11', teamSize: 6, teamRoles: ['Data engineer'], technologies: ['Python'], deliverables: ['Routing model'], serviceLines: ['Data & AI'], consultants: [], links: [] },
  answers: ['Zebracorp had claims bouncing between three teams, slowing payouts for customers across the region.', 'I designed and built the routing model and ran the pilot with two teams.',
    'We compared rules against a model, chose the model, and kept a manual fallback for edge cases.', 'Triage fell from 40 to 12 minutes per claim according to the operations dashboard.',
    'Operations dashboard export v3, before and after quarters.', 'Any insurer or service desk with manual routing and a measurable queue would benefit.'],
  validation: { manager: { name: 'Sam', email: 'manager@mantu.com' }, managerStaff: false } });
const user = (email, role = 'user') => ({ email, role, tenant: T1, tenantEnforced: true });
const ROLES = { owner: user('owner0@mantu.com'), manager: user('manager@mantu.com'), admin: user('admin@mantu.com', 'admin') };

// ATL-104: 4-number embeddings (a stand-in for the 1024-number model output) and a fake Vectorize.
const DIMS = 4;
const vecOf = n => { const out = []; let h = n * 2654435761 >>> 0; for (let k = 0; k < DIMS; k++) { h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0; out.push((h % 2001) / 1000 - 1 || 0.01); } return out; };
async function build({ stories, audit }, { vectors = false, afterWrite = false } = {}) {
  const raw = memorySql();
  const meter = { statements: 0, rows: 0, auditRows: 0 };
  const sql = { exec: (q, ...p) => {
    meter.statements++;
    const cursor = raw.exec(q, ...p);
    const toArray = () => { const rows = cursor.toArray(); meter.rows += rows.length; if (/\baudit\b/i.test(String(q))) meter.auditRows += rows.length; return rows; };
    return { toArray };
  }, transactionSync: f => raw.transactionSync(f), statementTail: raw.statementTail };
  let clock = 0;
  const fake = vectors ? new FakeVectorize({ dimensions: DIMS }) : null;
  const lib = new Library(sql, { now: () => new Date(Date.UTC(2026, 8, 27, 0, 0, clock++)).toISOString(), auditKey: KEY, complete: async () => REVIEW, embed: vectors ? async () => vecOf(7) : null, vectors: fake, vectorDimensions: DIMS });
  const template = await lib.upsert(user('owner0@mantu.com'), { localId: 'seed', reference: REF() });
  const base = raw.exec('SELECT * FROM refs WHERE id = ?', template.id).toArray()[0];
  const baseState = JSON.parse(base.state), baseData = JSON.parse(base.data);
  raw.transactionSync(() => {
    for (let i = 0; i < stories; i++) {
      const tenant = i % 10 === 9 ? T2 : T1;
      const status = i % 4 === 3 ? 'in_review' : 'published';
      const data = { ...baseData, title: 'Story ' + i, details: { ...baseData.details, projectId: 'PRJ-' + i, country: ['France', 'Brazil', 'Canada', 'Vietnam', 'Colombia'][i % 5] } };
      raw.exec(`INSERT INTO refs (id, owner, local_id, title, status, revision, content_hash, practice, industry, country, manager_email, members, quality_score, created_at, updated_at, updated_by, next_review, merged_into, data, state, embedding, tenant)
        VALUES (?, ?, ?, ?, ?, 1, ?, '', 'Insurance', ?, '', ',', ?, ?, ?, 'x', '2027-01-01T00:00:00Z', NULL, ?, ?, ?, ?)`,
      'story' + i, `owner${i % 100}@mantu.com`, 'l' + i, 'Story ' + i, status, 'h' + i, data.details.country, 50 + (i % 50), '2026-01-01T00:00:00Z',
      new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + i * 1000).toISOString(), JSON.stringify(data), JSON.stringify({ ...baseState, tenant }), vectors ? JSON.stringify(vecOf(i)) : null, tenant);
    }
    for (let i = 1; i <= 20; i++) raw.exec("INSERT INTO manager_trust (owner, email, source, tenant, at) VALUES (?, 'manager@mantu.com', 'directory', ?, 'x')", `owner${i}@mantu.com`, T1);
  });
  if (typeof lib.reindexAll === 'function') lib.reindexAll(); // raw seeding bypasses the write path
  if (vectors && typeof lib.vectorSlice === 'function') for (let i = 0; i < 100 && !(lib.vectorStatus().tenants.length && lib.vectorStatus().tenants.every(t => t.ready)); i++) await lib.vectorSlice({ limit: 500 });
  const head = raw.exec('SELECT seq, hash FROM audit WHERE hash IS NOT NULL ORDER BY seq DESC LIMIT 1').toArray()[0];
  let prev = head.hash, seq = Number(head.seq);
  const withTenant = raw.exec("SELECT name FROM pragma_table_info('audit')").toArray().some(r => r.name === 'tenant');
  raw.transactionSync(() => {
    for (let i = 0; i < audit; i++) {
      seq++;
      const id = i % 3 === 0 ? 'library' : 'story' + (i % stories), at = '2026-06-01T00:00:00Z';
      const row = { seq, id, actor: 'person' + (i % 40) + '@mantu.com', action: 'edit', at, detail: 'd' + i, tenant: i % 2 ? T1 : T2, prev_hash: prev };
      const commit = chain.contentCommit(KEY, row, withTenant);
      const hash = chain.rowHash(prev, { id, action: 'edit', at, commit });
      if (withTenant) raw.exec('INSERT INTO audit (seq, id, actor, action, at, detail, tenant, prev_hash, hash, "commit", tombstone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', seq, id, row.actor, 'edit', at, row.detail, row.tenant, prev, hash, commit, '');
      else raw.exec('INSERT INTO audit (seq, id, actor, action, at, detail, prev_hash, hash, "commit", tombstone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', seq, id, row.actor, 'edit', at, row.detail, prev, hash, commit, '');
      prev = hash;
    }
  });
  // Steady state: raw seeding appended rows behind the write path, which production never does (every audited write moves the
  // checkpoint). Drop the checkpoint as a fresh database would have none, then one warm-up write pays the one full walk and
  // re-anchors it (ATL-101). The measured operation then sees a database at rest, as a deployed one is.
  raw.exec('DELETE FROM audit_checkpoint');
  await lib.upsert(user('owner0@mantu.com'), { localId: 'warm-up', reference: REF('Warm up') });
  // The query masking (scrub.js libraryNames, used by pseudonymise) reads every story's client name once and caches it per
  // Library until the refs table changes. A deployed database at rest has it warm; the first call after ANY story write
  // rebuilds it from all rows. That cost is outside ATL-104 (reported in handoff/decisions/ATL-104-vectorize.md), so the
  // budget measures the steady state.
  libraryNames(lib);
  // ATL-114: the first call after ANY story write used to rebuild the matcher from every story. afterWrite puts the measured
  // operation right behind a write, so the budget below covers that cold path as well as the steady state.
  if (afterWrite) await lib.upsert(user('owner3@mantu.com'), { localId: 'after-write', reference: REF('After write') });
  return { lib, raw, meter };
}
async function measure(size, op, options) {
  const { lib, meter } = await build(size, options);
  meter.statements = 0; meter.rows = 0; meter.auditRows = 0;
  await op(lib);
  return { statements: meter.statements, rows: meter.rows, auditRows: meter.auditRows, otherRows: meter.rows - meter.auditRows };
}
// The count at LARGE must not exceed the count at SMALL plus a small slack, and must stay under an absolute ceiling.
// The slack covers a page that is not yet full at SMALL (a branch that has fewer than a page of rows); ten times the
// data may add at most three pages of rows or five statements. The old code added 1,620 rows and 2,000 statements.
const SLACK = { statements: 5, rows: 150, otherRows: 150, auditRows: 0 };
async function budget(op, fields, ceiling, options) {
  const small = await measure(SMALL, op, options), large = await measure(LARGE, op, options);
  for (const f of fields) {
    assert.ok(large[f] <= small[f] + SLACK[f], `${f} grew from ${small[f]} (${SMALL.stories} stories, ${SMALL.audit} audit) to ${large[f]} (${LARGE.stories}, ${LARGE.audit})`);
    assert.ok(large[f] <= ceiling[f], `${f} ${large[f]} is over the ceiling ${ceiling[f]}`);
  }
}
const CEIL = { statements: 60, rows: 700, otherRows: 700 };

for (const role of ['owner', 'manager', 'admin']) {
  test(`budget: list (${role}) issues a bounded number of statements and reads a bounded number of rows`, async () => {
    await budget(lib => lib.list(ROLES[role]), ['statements', 'rows'], CEIL);
  });
}
test('budget: analytics (admin) issues a bounded number of statements and reads a bounded number of rows', async () => {
  await budget(lib => lib.analytics(ROLES.admin), ['statements', 'rows'], CEIL);
});
test('budget: analytics (manager) issues a bounded number of statements and reads a bounded number of rows', async () => {
  await budget(lib => lib.analytics(ROLES.manager), ['statements', 'rows'], CEIL);
});
test('budget: get /:id reads a bounded number of non-audit rows', async () => {
  await budget(lib => lib.get(ROLES.admin, 'story0'), ['otherRows'], CEIL);
});
test('budget: upsert reads a bounded number of non-audit rows', async () => {
  await budget(lib => lib.upsert(ROLES.owner, { localId: 'bench-1', reference: REF('Bench 1') }), ['otherRows'], CEIL);
});
// The audit-chain budgets. Before ATL-101 an audited write walked the whole chain twice and a get walked it once.
test('budget: upsert reads O(1) audit rows', async () => {
  await budget(lib => lib.upsert(ROLES.owner, { localId: 'bench-1', reference: REF('Bench 1') }), ['auditRows', 'statements'], { auditRows: 20, statements: 80 });
});
test('budget: get /:id reads O(1) audit rows', async () => {
  await budget(lib => lib.get(ROLES.admin, 'story0'), ['auditRows', 'statements'], { auditRows: 20, statements: 80 });
});

// ATL-104: recommend and the duplicate check read candidates from Vectorize, then only those rows from SQLite. Rows read must not grow
// with the library. Today both scan every story of the tenant and parse every embedding, so these fail without the binding.
const RECOMMEND = lib => lib.recommend(ROLES.admin, { query: 'An insurer with slow claims triage across several teams', limit: 5 });
test('budget (vectors): recommend reads a bounded number of non-audit rows', async () => {
  await budget(RECOMMEND, ['otherRows'], { otherRows: 400 }, { vectors: true });
});
test('budget (vectors): recommend by an ordinary reader reads a bounded number of non-audit rows', async () => {
  await budget(lib => lib.recommend(ROLES.owner, { query: 'An insurer with slow claims triage across several teams', limit: 5 }), ['otherRows'], { otherRows: 400 }, { vectors: true });
});
test('budget (vectors): the duplicate check (index) reads a bounded number of non-audit rows', async () => {
  await budget(lib => lib.index('story1'), ['otherRows'], { otherRows: 400 }, { vectors: true });
});
test('budget: insights reads a bounded number of non-audit rows', async () => {
  await budget(lib => { lib.complete = async () => JSON.stringify({ repeated_needs: [], emerging_expertise: [], offering_ideas: [], gaps: [] }); return lib.insights(ROLES.admin); }, ['otherRows'], { otherRows: 400 });
});

// ATL-114: the same budgets right after a story write. The old matcher rebuild read every story (one row each) on the first call.
test('budget (vectors, right after a write): recommend reads a bounded number of non-audit rows', async () => {
  await budget(RECOMMEND, ['otherRows'], { otherRows: 400 }, { vectors: true, afterWrite: true });
});
test('budget (vectors, right after a write): the duplicate check (index) reads a bounded number of non-audit rows', async () => {
  await budget(lib => lib.index('story1'), ['otherRows'], { otherRows: 400 }, { vectors: true, afterWrite: true });
});
