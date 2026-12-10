// ATL-77: library query performance. Each new index must be the plan SQLite picks for the query it was added for,
// and an audited write must not walk the audit chain more often than it has to.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library } from './hold.js';
import { memorySql } from './sqlite.js';
import * as gaps from '../src/gaps.js';
import * as bids from '../src/bids.js';
import * as outreach from '../src/outreach.js';
import * as profile from '../src/profile.js';

const T = '11111111-1111-4111-8111-111111111111';
const SALT = 'perf-key';
const REF = (title = 'Claims triage') => ({ title, stage: 'Production', sector: 'Insurance', consultant: { name: 'Alex', role: 'Data engineer' },
  client: { name: 'Zebracorp', location: 'Lyon', contact: 'Head of Claims' },
  details: { projectId: 'PRJ-1', country: 'France', start: '2024-03', end: '2024-11', teamSize: 6, teamRoles: ['Data engineer'], technologies: ['Python'], deliverables: ['Routing model'], serviceLines: ['Data & AI'], consultants: [], links: [] },
  answers: ['Zebracorp had claims bouncing between three teams, slowing payouts for customers across the region.', 'I designed and built the routing model and ran the pilot with two teams.',
    'We compared rules against a model, chose the model, and kept a manual fallback for edge cases.', 'Triage fell from 40 to 12 minutes per claim according to the operations dashboard.',
    'Operations dashboard export v3, before and after quarters.', 'Any insurer or service desk with manual routing and a measurable queue would benefit.'],
  validation: { manager: { name: 'Sam', email: 'sam@mantu.com' }, managerStaff: false } });
const OWNER = { email: 'alex@mantu.com', role: 'user', tenant: T, tenantEnforced: true };

function open() {
  const sql = memorySql();
  const calls = [];
  const wrapped = { exec: (q, ...p) => { calls.push(String(q)); return sql.exec(q, ...p); }, transactionSync: f => sql.transactionSync(f), statementTail: sql.statementTail };
  let t = 0;
  const lib = new Library(wrapped, { now: () => new Date(Date.UTC(2026, 8, 27, 0, 0, t++)).toISOString(), auditKey: SALT });
  return { lib, sql, calls };
}
const plan = (sql, query, ...params) => sql.exec('EXPLAIN QUERY PLAN ' + query, ...params).toArray().map(r => r.detail).join(' | ');

// A full walk starts with one of these two page queries. A continuation (seq > ?) is not a new walk.
const walks = calls => calls.filter(q => /FROM audit (WHERE seq >= \? )?ORDER BY seq LIMIT 500/.test(q)).length;

test('an audited write walks the whole audit chain twice, not four times', async () => {
  const { lib, calls } = open();
  for (let i = 0; i < 30; i++) await lib.upsert(OWNER, { localId: 'seed' + i, reference: REF('Seed ' + i) });
  calls.length = 0;
  await lib.upsert(OWNER, { localId: 'one-more', reference: REF('One more') });
  assert.ok(walks(calls) <= 2, 'full audit walks in one write: ' + walks(calls));
});

test('verification never loads the whole audit table to classify the chain', async () => {
  const { lib, calls } = open();
  await lib.upsert(OWNER, { localId: 'a', reference: REF() });
  calls.length = 0;
  await lib.upsert(OWNER, { localId: 'b', reference: REF('B') });
  assert.equal(calls.filter(q => /SELECT seq, prev_hash, hash, "commit" FROM audit ORDER BY seq/.test(q)).length, 0);
});

test('the chain-start lookup uses a literal so the partial index serves it', async () => {
  const { lib, sql, calls } = open();
  await lib.upsert(OWNER, { localId: 'a', reference: REF() });
  const q = calls.find(q => /SELECT seq FROM audit WHERE action/.test(q));
  assert.ok(q, 'the chain-start lookup ran');
  assert.doesNotMatch(q, /action = \?/);
  assert.match(plan(sql, q), /audit_one_chain_start/);
});

const INDEXES = [
  ['refs_live_tenant', "SELECT * FROM refs WHERE merged_into IS NULL AND lower(COALESCE(tenant, '')) IN (?, '') ORDER BY updated_at DESC", [T]],
  ['audit_id_seq', "SELECT at FROM audit WHERE id = ? AND action = 'withdrawn' ORDER BY seq DESC LIMIT 1", ['x']],
  ['audit_id_seq', 'SELECT seq, actor, action, at, detail, "commit" FROM audit WHERE id = ? ORDER BY seq DESC LIMIT 100', ['x']],
  ['gap_requests_created_by', "SELECT * FROM gap_requests WHERE created_by = ? AND lower(COALESCE(tenant, '')) = ? ORDER BY created_at DESC, id ASC LIMIT 101", ['a@x', T]],
  ['gap_requests_assigned', "SELECT * FROM gap_requests WHERE email = ? AND status = 'open' AND lower(COALESCE(tenant, '')) = ? AND created_at >= ? ORDER BY created_at DESC, id ASC LIMIT 101", ['a@x', T, '2026']],
  ['gap_requests_bid', "SELECT * FROM gap_requests WHERE bid_id = ? AND lower(COALESCE(tenant, '')) = lower(COALESCE(?, '')) ORDER BY created_at DESC LIMIT 50", ['b', T]],
  ['bids_tenant_updated', "SELECT id FROM bids WHERE lower(COALESCE(tenant, '')) = ? ORDER BY updated_at DESC, id ASC LIMIT 201", [T]],
  ['outreach_tenant_created', "SELECT * FROM outreach WHERE lower(COALESCE(tenant, '')) = ? ORDER BY created_at DESC, id ASC LIMIT 201", [T]],
  ['bid_references_ref', 'SELECT 1 AS x FROM bid_references WHERE ref_id = ? LIMIT 1', ['r']],
  ['staffing_tenant_updated', "SELECT * FROM staffing WHERE lower(COALESCE(tenant, '')) = ? ORDER BY updated_at DESC, project_id ASC, consultant_email ASC LIMIT 501", [T]],
  ['staffing_consultant_lc', "SELECT project_id FROM staffing WHERE lower(consultant_email) IN (?, ?) AND lower(COALESCE(tenant, '')) = ?", ['a', 'b', T]],
  // ATL-103 added manager_trust_email_lc (email, tenant, owner); for this exact lookup SQLite now prefers it, and it is the better plan.
  ['manager_trust_email_lc', "SELECT source FROM manager_trust WHERE lower(owner) IN (?, ?) AND lower(email) IN (?) AND lower(COALESCE(tenant, '')) = ?", ['a', 'b', 'm', T]],
  ['manager_trust_owner_lc', "SELECT source FROM manager_trust WHERE lower(owner) IN (?, ?) AND lower(email) IN (?)", ['a', 'b', 'm']],
];
async function everything() {
  const made = open();
  await made.lib.upsert(OWNER, { localId: 'a', reference: REF() });
  profile.ensure(made.lib); outreach.ensure(made.lib); bids.ensure(made.lib); gaps.ensure(made.lib);
  return made;
}
test('every ATL-77 index is the plan SQLite chooses for the query it was added for', async () => {
  const { sql } = await everything();
  for (const [name, query, params] of INDEXES) assert.match(plan(sql, query, ...params), new RegExp('USING (COVERING )?INDEX ' + name + '\\b'), name + ': ' + plan(sql, query, ...params));
});

test('a manager list reads the profile tables once for the whole scan, not once per story', async () => {
  const { lib, calls } = open();
  profile.ensure(lib);
  for (let i = 0; i < 8; i++) await lib.upsert({ ...OWNER, email: 'owner' + i + '@mantu.com' }, { localId: 'm' + i, reference: REF('M' + i) });
  const manager = { email: 'manager@mantu.com', role: 'user', tenant: T, tenantEnforced: true };
  calls.length = 0;
  const listed = lib.list(manager);
  assert.equal(listed.total, 0, 'unpublished stories of other people are not visible');
  const reads = calls.filter(q => /FROM profiles\b/.test(q) || /FROM profile_collapsed/.test(q)).length;
  assert.ok(reads <= 2, 'profile table reads in one list: ' + reads);
  assert.equal(calls.filter(q => /FROM refs r INDEXED BY \w+ WHERE r\.merged_into IS NULL AND lower\(COALESCE\(r\.tenant, ''\)\) = \?/.test(q)).length >= 1, true, 'the tenant cut reads only that tenant, by index');
  assert.equal(calls.filter(q => /FROM refs WHERE merged_into IS NULL/.test(q)).length, 0, 'no whole-tenant read');
});

test('ensure is idempotent: opening the same database again keeps one copy of each index', async () => {
  const { lib, sql } = await everything();
  profile.ensure(lib); outreach.ensure(lib); bids.ensure(lib); gaps.ensure(lib);
  const names = sql.exec("SELECT name FROM sqlite_master WHERE type = 'index'").toArray().map(r => r.name);
  for (const [name] of INDEXES) assert.equal(names.filter(n => n === name).length, 1, name);
});
