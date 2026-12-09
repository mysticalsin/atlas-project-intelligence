// ATL-105/106 fixture: a Library over a metered handle, seeded with N stories and M keyed audit rows (raw inserts, then one write
// to re-anchor the checkpoint, as test/scale-budget.test.js does). Counts statements and rows, never milliseconds.
import { Library } from './hold.js';
import { memorySql } from './sqlite.js';
import * as chain from '../src/audit-chain.js';

export const KEY = 'maint-key';
export const T1 = '11111111-1111-4111-8111-111111111111', T2 = '22222222-2222-4222-8222-222222222222';
const REVIEW = JSON.stringify({ score: 90, client_value_clear: true, issues: [], recommendations: [], summary: 'Strong.' });
export const REF = (title = 'Claims triage', extra = {}) => ({ title, stage: 'Production', sector: 'Insurance', consultant: { name: 'Alex', role: 'Data engineer' },
  client: { name: 'Zebracorp', location: 'Lyon', contact: 'Head of Claims' },
  details: { projectId: 'PRJ-1', country: 'France', start: '2024-03', end: '2024-11', teamSize: 6, teamRoles: ['Data engineer'], technologies: ['Python'], deliverables: ['Routing model'], serviceLines: ['Data & AI'], consultants: [], links: [], ...extra },
  answers: ['Zebracorp had claims bouncing between three teams, slowing payouts for customers across the region.', 'I designed and built the routing model and ran the pilot with two teams.',
    'We compared rules against a model, chose the model, and kept a manual fallback for edge cases.', 'Triage fell from 40 to 12 minutes per claim according to the operations dashboard.',
    'Operations dashboard export v3, before and after quarters.', 'Any insurer or service desk with manual routing and a measurable queue would benefit.'],
  validation: { manager: { name: 'Sam', email: 'manager@mantu.com' }, managerStaff: false } });
export const user = (email, role = 'user', tenant = T1) => ({ email, role, tenant, tenantEnforced: true });
export const SYSTEM = { email: 'atlas-cron', role: 'system', tenant: T1, tenantEnforced: true };

// stories: live rows (tenant T1 except every tenth, T2). stale: how many of the T1 stories are past next_review. audit: extra keyed rows.
// oldAfter: stories whose updated_at is old (retention drafts). The clock is fixed so runs repeat.
export async function build({ stories = 200, audit = 300, stale = 0, drafts = 0 } = {}) {
  const raw = memorySql();
  const meter = { statements: 0, rows: 0, auditRows: 0, log: null };
  const sql = { exec: (q, ...p) => {
    meter.statements++;
    if (meter.log) meter.log.push([String(q), p]);
    const cursor = raw.exec(q, ...p);
    return { toArray: () => { const rows = cursor.toArray(); meter.rows += rows.length; if (/\baudit\b/i.test(String(q))) meter.auditRows += rows.length; return rows; } };
  }, transactionSync: f => raw.transactionSync(f), statementTail: raw.statementTail };
  let clock = 0;
  const lib = new Library(sql, { now: () => new Date(Date.UTC(2026, 11, 9, 0, 0, clock++ % 3600)).toISOString(), auditKey: KEY, complete: async () => REVIEW });
  const template = await lib.upsert(user('owner0@mantu.com'), { localId: 'seed', reference: REF() });
  const base = raw.exec('SELECT * FROM refs WHERE id = ?', template.id).toArray()[0];
  const baseState = JSON.parse(base.state), baseData = JSON.parse(base.data);
  raw.transactionSync(() => {
    for (let i = 0; i < stories; i++) {
      const tenant = i % 10 === 9 ? T2 : T1;
      const isDraft = i < drafts;
      const data = { ...baseData, title: 'Story ' + i, details: { ...baseData.details, projectId: 'PRJ-' + i } };
      const review = i < stale ? '2020-01-01T00:00:00Z' : '2027-06-01T00:00:00Z';
      raw.exec(`INSERT INTO refs (id, owner, local_id, title, status, revision, content_hash, practice, industry, country, manager_email, members, quality_score, created_at, updated_at, updated_by, next_review, merged_into, data, state, embedding, tenant)
        VALUES (?, ?, ?, ?, ?, 1, ?, '', 'Insurance', 'France', '', ',', 70, ?, ?, 'x', ?, NULL, ?, ?, NULL, ?)`,
      'story' + i, `owner${i % 100}@mantu.com`, 'l' + i, 'Story ' + i, isDraft ? 'in_review' : 'published', 'h' + i, '2019-01-01T00:00:00Z',
      isDraft ? '2020-01-01T00:00:00Z' : new Date(Date.UTC(2026, 11, 1) + i * 1000).toISOString(), review, JSON.stringify(data),
      JSON.stringify({ ...baseState, tenant, ...(isDraft ? { draft: true } : {}) }), tenant);
    }
  });
  if (typeof lib.reindexAll === 'function') lib.reindexAll();
  const head = raw.exec('SELECT seq, hash FROM audit WHERE hash IS NOT NULL ORDER BY seq DESC LIMIT 1').toArray()[0];
  let prev = head.hash, seq = Number(head.seq);
  const withTenant = raw.exec("SELECT name FROM pragma_table_info('audit')").toArray().some(r => r.name === 'tenant');
  raw.transactionSync(() => {
    for (let i = 0; i < audit; i++) {
      seq++;
      const id = i % 3 === 0 ? 'library' : 'story' + (i % Math.max(stories, 1)), at = i % 5 === 0 ? '2020-06-01T00:00:00Z' : '2026-12-01T00:00:00Z';
      const row = { seq, id, actor: 'person' + (i % 40) + '@mantu.com', action: 'edit', at, detail: 'd' + i, tenant: i % 2 ? T1 : T2, prev_hash: prev };
      const commit = chain.contentCommit(KEY, row, withTenant);
      const hash = chain.rowHash(prev, { id, action: 'edit', at, commit });
      if (withTenant) raw.exec('INSERT INTO audit (seq, id, actor, action, at, detail, tenant, prev_hash, hash, "commit", tombstone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', seq, id, row.actor, 'edit', at, row.detail, row.tenant, prev, hash, commit, '');
      else raw.exec('INSERT INTO audit (seq, id, actor, action, at, detail, prev_hash, hash, "commit", tombstone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', seq, id, row.actor, 'edit', at, row.detail, prev, hash, commit, '');
      prev = hash;
    }
  });
  raw.exec('DELETE FROM audit_checkpoint');
  await lib.upsert(user('owner0@mantu.com'), { localId: 'warm-up', reference: REF('Warm up') });
  return { lib, raw, meter };
}
export const reset = meter => { meter.statements = 0; meter.rows = 0; meter.auditRows = 0; };
