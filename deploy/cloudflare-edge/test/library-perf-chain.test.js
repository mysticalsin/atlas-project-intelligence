// ATL-77: the incremental chain check and the batched retention audit pass.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library } from './hold.js';
import { memorySql } from './sqlite.js';
import { appendAudit, verifyChain, extendVerified } from '../src/audit-chain.js';
import { sweep } from '../src/retention.js';

const REF = (title) => ({ title, stage: 'Production', sector: 'Insurance', consultant: { name: 'Alex', role: 'Data engineer' },
  client: { name: 'Zebracorp', location: 'Lyon', contact: 'Head of Claims' },
  details: { projectId: 'PRJ-1', country: 'France', start: '2024-03', end: '2024-11', teamSize: 6, teamRoles: ['Data engineer'], technologies: ['Python'], deliverables: ['Routing model'], serviceLines: ['Data & AI'], consultants: [], links: [] },
  answers: ['Zebracorp had claims bouncing between three teams, slowing payouts for customers across the region.', 'I designed and built the routing model and ran the pilot with two teams.',
    'We compared rules against a model, chose the model, and kept a manual fallback for edge cases.', 'Triage fell from 40 to 12 minutes per claim according to the operations dashboard.',
    'Operations dashboard export v3, before and after quarters.', 'Any insurer or service desk with manual routing and a measurable queue would benefit.'],
  validation: { manager: { name: 'Sam', email: 'sam@mantu.com' }, managerStaff: false } });

const row = i => ({ id: 'r' + i, actor: 'a' + i, action: 'saved', at: '2026-10-31T10:00:00Z', detail: 'detail ' + i });
function chainOf(n) {
  const sql = memorySql();
  sql.exec('CREATE TABLE audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, actor TEXT, action TEXT, at TEXT, detail TEXT)');
  appendAudit(sql, row(0), 'k');
  const base = verifyChain(sql, 'k');
  const tip = { seq: base.verifiedSeqs[base.checked - 1], hash: base.head };
  for (let i = 1; i < n; i++) appendAudit(sql, row(i), 'k', '', tip);
  return sql;
}
function withOneMore(n) {
  const sql = chainOf(n);
  const full = verifyChain(sql, 'k');
  appendAudit(sql, row(900), 'k', '', { seq: full.verifiedSeqs[full.checked - 1], hash: full.head });
  return { sql, full };
}

test('appends that trust the tip leave a chain a full walk accepts, and extendVerified checks only the new rows', () => {
  const { sql, full } = withOneMore(5);
  assert.equal(verifyChain(sql, 'k').ok, true);
  const ext = extendVerified(sql, 'k', full);
  assert.deepEqual([ext.ok, ext.checked], [true, full.checked + 1]);
  assert.equal(ext.head, verifyChain(sql, 'k').head);
});

test('extendVerified catches a bad appended row, a deleted verified row, an edited tail and a second chain-start', () => {
  let c = withOneMore(6);
  c.sql.exec("UPDATE audit SET detail = 'quiet' WHERE seq = (SELECT MAX(seq) FROM audit)");
  assert.equal(extendVerified(c.sql, 'k', c.full).reason, 'COMMIT_MISMATCH');
  c = withOneMore(6);
  c.sql.exec('UPDATE audit SET prev_hash = ? WHERE seq = (SELECT MAX(seq) FROM audit)', 'f'.repeat(64));
  assert.equal(extendVerified(c.sql, 'k', c.full).reason, 'LINK_BROKEN');
  c = withOneMore(6);
  c.sql.exec('DELETE FROM audit WHERE seq = 3');
  assert.equal(extendVerified(c.sql, 'k', c.full).ok, false);
  c = withOneMore(6);
  c.sql.exec('UPDATE audit SET hash = ? WHERE seq = ?', '0'.repeat(64), c.full.verifiedSeqs[c.full.checked - 1]);
  assert.equal(extendVerified(c.sql, 'k', c.full).ok, false);
  c = withOneMore(6);
  c.sql.exec('INSERT INTO audit (id, actor, action, at, detail, prev_hash, hash, "commit") VALUES (?, ?, ?, ?, ?, ?, ?, ?)', 'x', 'x', 'saved', 'x', 'x', '1'.repeat(64), '2'.repeat(64), '3'.repeat(64));
  assert.equal(extendVerified(c.sql, 'k', c.full).ok, false);
});

test('an append whose tip is stale falls back to a full walk and still refuses a tampered chain', () => {
  const sql = chainOf(5);
  const stale = { seq: 1, hash: 'f'.repeat(64) };
  sql.exec("UPDATE audit SET detail = 'changed' WHERE seq = 3");
  assert.throws(() => appendAudit(sql, row(70), 'k', '', stale), err => err.status === 409);
});

const walks = calls => calls.filter(q => /FROM audit (WHERE seq >= \? )?ORDER BY seq LIMIT 500/.test(q)).length;

test('the retention audit pass rewrites every person group in one audited write', async () => {
  const raw = memorySql(), calls = [];
  const wrapped = { exec: (q, ...p) => { calls.push(String(q)); return raw.exec(q, ...p); }, transactionSync: f => raw.transactionSync(f), statementTail: raw.statementTail };
  const lib = new Library(wrapped, { now: () => '2019-01-01T00:00:00.000Z', auditKey: 'k' });
  for (let i = 0; i < 6; i++) await lib.upsert({ email: 'person' + i + '@mantu.com', role: 'user' }, { localId: 'p' + i, reference: REF('P' + i) });
  calls.length = 0;
  const out = sweep(lib, { tenant: '', now: '2026-06-01T00:00:00.000Z', retention: { categories: [{ id: 'audit', days: 30, sweep: true }] } });
  assert.ok(out.auditRows > 0, JSON.stringify(out));
  assert.ok(walks(calls) <= 3, 'full audit walks for six people: ' + walks(calls));
  assert.equal(lib.chainVerdict().ok, true);
});
