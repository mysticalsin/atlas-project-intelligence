// ATL-20: the approval outbox (exactly-once delivery mechanics). Fakes only: a fake target, an in-memory SQLite, no network.
// Delivery is at-least-once with an idempotency key; the receiver dedupes. Spotlight itself is ATL-21.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library } from './hold.js';
import { memorySql } from './sqlite.js';

const KEY = 'outbox-test-key';
const T0 = Date.UTC(2026, 11, 15, 9, 0, 0);

const T1 = '11111111-1111-4111-8111-111111111111';
const OWNER = { email: 'owner@mantu.com', role: 'user', tenant: T1, tenantEnforced: true };
const TARGETS = [{ name: 'fake' }, { name: 'fake2' }];
const ref = title => ({ title, stage: 'Production', sector: 'Insurance', consultant: { name: 'Lee Chen', role: 'Data engineer' },
  client: { name: 'Zebracorp', location: 'Lyon', contact: '' },
  details: { projectId: '', country: 'France', consultants: [], technologies: ['Python'], deliverables: [], serviceLines: ['Data & AI'], teamRoles: [], links: [] },
  answers: [`Story about ${title}: routing work for claims, payouts and triage.`, '', '', '', '', ''], sources: [], report: null, validation: { manager: { name: '', email: '' }, managerStaff: true } });
const APPROVED = { quality: { status: 'ready', score: 90 }, validation: { status: 'validated', managerDecision: 'approved', presalesDecision: 'approved', by: 't', at: '', note: '' } };

// hook: called with every SQL text before it runs (a test can throw from it to break a write half way).
function world(options = {}) {
  const clock = { ms: T0 };
  const raw = options.raw || memorySql();
  const sql = { exec: (q, ...p) => { options.hook?.(q); return raw.exec(q, ...p); }, transactionSync: f => raw.transactionSync(f), statementTail: raw.statementTail };
  const make = () => new Library(sql, { now: () => new Date(clock.ms).toISOString(), auditKey: KEY, outboxTargets: options.targets || TARGETS, ...options.lib });
  const lib = make();
  const tick = (s = 10) => { clock.ms += s * 1000; };
  return { lib, raw, clock, make, tick };
}
async function draft(w, title = 'Claims routing') {
  w.tick();
  const s = await w.lib.upsert(OWNER, { localId: title, reference: ref(title) });
  return s.id;
}
// What the approval does: the same setState call validate() and adminPublish() make.
const approve = (w, id) => w.lib.setState(w.lib.row(id), { ...w.lib.row(id).state, ...APPROVED }, 'rev@mantu.com', 'validated', '');
const rowsOf = (raw, where = '1 = 1') => raw.exec(`SELECT * FROM outbox WHERE ${where} ORDER BY id`).toArray();
const columns = raw => raw.exec("SELECT name FROM pragma_table_info('outbox') ORDER BY cid").toArray().map(r => r.name);

// ---- step 1: schema and migration ----
test('step 1: a new store has the outbox table with the planned columns and indexes', () => {
  const { raw } = world();
  assert.deepEqual(columns(raw), ['id', 'tenant', 'record_id', 'revision', 'target', 'op', 'payload_hash', 'idempotency_key', 'status', 'attempts', 'next_at', 'last_error', 'created_at', 'delivered_at']);
  const idx = raw.exec("SELECT name FROM pragma_index_list('outbox')").toArray().map(r => r.name);
  assert.ok(idx.includes('outbox_due'), 'the drain reads due rows by index');
});
test('step 1: an existing store without the table gets it on the next open', () => {
  const w = world();
  w.raw.exec('DROP TABLE outbox');
  assert.deepEqual(columns(w.raw), []);
  w.make();
  assert.equal(columns(w.raw).length, 14);
  const again = w.make();
  assert.ok(again, 'a second open is harmless');
});
test('step 1: the idempotency key is unique', () => {
  const { raw } = world();
  const put = () => raw.exec("INSERT INTO outbox (tenant, record_id, revision, target, op, payload_hash, idempotency_key, status, attempts, next_at, created_at) VALUES ('t', 'r', 1, 'fake', 'publish', 'h', 'fake:r:1:publish', 'pending', 0, 'x', 'x')");
  put();
  assert.throws(put, /UNIQUE/i);
});

// ---- step 2: written in the approval and withdrawal transaction ----
test('step 2: approving writes one publish row per target, with ids, revision and a hash only', async () => {
  const w = world(), id = await draft(w);
  assert.equal(rowsOf(w.raw).length, 0, 'a draft queues nothing');
  approve(w, id);
  const rows = rowsOf(w.raw);
  assert.deepEqual(rows.map(r => [r.target, r.op, r.status, r.attempts, r.record_id, r.revision]), [['fake', 'publish', 'pending', 0, id, 1], ['fake2', 'publish', 'pending', 0, id, 1]]);
  assert.deepEqual(rows.map(r => r.idempotency_key), [`fake:${id}:1:publish`, `fake2:${id}:1:publish`]);
  assert.match(rows[0].payload_hash, /^[0-9a-f]{64}$/);
  assert.equal(rows[0].tenant, T1);
  assert.equal(rows[0].last_error, '');
  const text = JSON.stringify(rows);
  for (const secret of ['Zebracorp', 'Lee Chen', 'Story about', 'owner@mantu.com', 'rev@mantu.com']) assert.ok(!text.includes(secret), 'no content or person in an outbox row: ' + secret);
});
test('step 2: approving again, or deciding again with the same outcome, adds no row', async () => {
  const w = world(), id = await draft(w);
  approve(w, id); approve(w, id); approve(w, id);
  assert.equal(rowsOf(w.raw).length, 2);
});
test('step 2: withdrawing a published story writes one withdraw row per target; withdrawing a draft writes none', async () => {
  const w = world(), id = await draft(w), other = await draft(w, 'Other story');
  w.lib.withdraw(OWNER, other, {});
  assert.equal(rowsOf(w.raw).length, 0, 'never published: nothing to withdraw');
  approve(w, id);
  w.tick(); w.lib.withdraw(OWNER, id, { note: 'client asked' });
  assert.deepEqual(rowsOf(w.raw, "op = 'withdraw'").map(r => [r.target, r.status, r.idempotency_key]), [['fake', 'pending', `fake:${id}:1:withdraw`], ['fake2', 'pending', `fake2:${id}:1:withdraw`]]);
  assert.ok(!JSON.stringify(rowsOf(w.raw)).includes('client asked'), 'the withdrawal note is not copied');
});
test('step 2: withdraw, reinstate and publish again at the same revision gets its own keys', async () => {
  const w = world({ targets: [{ name: 'fake' }] }), id = await draft(w);
  approve(w, id);
  w.lib.withdraw(OWNER, id, {});
  w.lib.reinstate({ email: 'rev@mantu.com', role: 'reviewer', tenant: T1, tenantEnforced: true }, id);
  assert.equal(w.lib.row(id).status, 'published', 'reinstating restores the approvals, so the story is published again');
  assert.deepEqual(rowsOf(w.raw).map(r => r.idempotency_key), [`fake:${id}:1:publish`, `fake:${id}:1:withdraw`, `fake:${id}:1:publish:1`]);
  approve(w, id);
  assert.equal(rowsOf(w.raw).length, 3, 'a repeat of the approval adds nothing');
});
test('step 2: a rollback of the approval leaves no outbox row', async () => {
  let armed = false;
  const w = world({ hook: q => { if (armed && /INSERT INTO audit \(/.test(q)) throw new Error('disk full'); } }), id = await draft(w);
  armed = true;
  assert.throws(() => approve(w, id), /disk full/);
  armed = false;
  assert.equal(rowsOf(w.raw).length, 0, 'the audit line failed, so the state change and the outbox rows are gone together');
  assert.notEqual(w.lib.row(id).status, 'published');
  approve(w, id);
  assert.equal(rowsOf(w.raw).length, 2, 'the retry after the failure queues exactly once');
});
test('step 2: a store with no targets writes nothing and approval behaves as before', async () => {
  const w = world({ targets: [] }), id = await draft(w);
  approve(w, id);
  assert.equal(w.lib.row(id).status, 'published');
  assert.equal(rowsOf(w.raw).length, 0);
});

// ---- step 3: the target registry ----
import { TARGETS as REGISTERED } from '../src/outbox-targets.js';

test('step 3: only spotlight is registered, and its default delivery is blocked until ATL-21', async () => {
  assert.deepEqual(REGISTERED.map(t => t.name), ['spotlight']);
  assert.ok(Object.isFrozen(REGISTERED));
  const out = await REGISTERED[0].deliver({ idempotency_key: 'spotlight:r:1:publish', op: 'publish' }, {});
  assert.deepEqual(out, { blocked: 'not_configured' });
});
test('step 3: a library without injected targets queues for the registered ones', async () => {
  const raw = memorySql(), clock = { ms: T0 };
  const lib = new Library(raw, { now: () => new Date(clock.ms).toISOString(), auditKey: KEY });
  clock.ms += 10000;
  const id = (await lib.upsert(OWNER, { localId: 'a', reference: ref('Registry story') })).id;
  lib.setState(lib.row(id), { ...lib.row(id).state, ...APPROVED }, 'rev@mantu.com', 'validated', '');
  assert.deepEqual(rowsOf(raw).map(r => [r.target, r.op, r.status]), [['spotlight', 'publish', 'pending']]);
});
