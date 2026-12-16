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
// A key is `target:record:revision:op:<random>`: the random tail keeps it unique even when local rows are gone. `base` drops the tail.
const base = key => String(key).replace(/:[0-9a-f]{32}$/, '');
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
  assert.deepEqual(rows.map(r => base(r.idempotency_key)), [`fake:${id}:1:publish`, `fake2:${id}:1:publish`]);
  assert.match(rows[0].idempotency_key, /^fake:[0-9a-f]+:1:publish:[0-9a-f]{32}$/);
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
  assert.deepEqual(rowsOf(w.raw, "op = 'withdraw'").map(r => [r.target, r.status, base(r.idempotency_key)]), [['fake', 'pending', `fake:${id}:1:withdraw`], ['fake2', 'pending', `fake2:${id}:1:withdraw`]]);
  assert.ok(!JSON.stringify(rowsOf(w.raw)).includes('client asked'), 'the withdrawal note is not copied');
});
test('step 2: withdraw, reinstate and publish again at the same revision gets its own keys', async () => {
  const w = world({ targets: [{ name: 'fake' }] }), id = await draft(w);
  approve(w, id);
  w.lib.withdraw(OWNER, id, {});
  w.lib.reinstate({ email: 'rev@mantu.com', role: 'reviewer', tenant: T1, tenantEnforced: true }, id);
  assert.equal(w.lib.row(id).status, 'published', 'reinstating restores the approvals, so the story is published again');
  const keys = rowsOf(w.raw).map(r => r.idempotency_key);
  assert.deepEqual(keys.map(base), [`fake:${id}:1:publish`, `fake:${id}:1:withdraw`, `fake:${id}:1:publish`]);
  assert.equal(new Set(keys).size, 3, 'the second publish has its own key');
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

// ---- step 4: the drain ----
import { MAX_ATTEMPTS, BLOCKED_MS, DRAIN_DEFAULT } from '../src/outbox.js';

// A fake receiver that dedupes by idempotency key, like the real one must. `script` decides each call's answer.
function receiver(script = () => ({ ok: true })) {
  const calls = [], accepted = new Set();
  const target = { name: 'fake', deliver: async (row, ctx) => {
    calls.push(row.idempotency_key);
    const answer = await script(row, ctx, calls.length);
    if (answer?.ok) accepted.add(row.idempotency_key);
    return answer;
  } };
  return { target, calls, accepted };
}
const one = (raw, id) => raw.exec('SELECT * FROM outbox WHERE id = ?', id).toArray()[0];
const published = async w => { const id = await draft(w, 'S' + w.clock.ms); approve(w, id); return id; };
const fixed = { random: () => 0.5 }; // jitter factor 1.0

test('step 4: a due row is delivered once with its idempotency key, then left alone', async () => {
  const r = receiver(), w = world({ targets: [r.target] }), id = await published(w);
  const out = await w.lib.outboxDrain(fixed);
  assert.equal(out.delivered, 1);
  assert.deepEqual(r.calls.map(base), [`fake:${id}:1:publish`]);
  const row = rowsOf(w.raw)[0];
  assert.equal(row.status, 'delivered');
  assert.equal(row.delivered_at, new Date(w.clock.ms).toISOString());
  assert.equal(row.attempts, 0);
  await w.lib.outboxDrain(fixed);
  assert.equal(r.calls.length, 1, 'a delivered row is never sent again');
});
test('step 4: a retry backs off 30 s, 60 s, 120 s and is not tried before its time', async () => {
  const r = receiver(() => ({ retry: true, code: 'timeout' })), w = world({ targets: [r.target] }), id = await published(w);
  const delays = [];
  for (let i = 0; i < 3; i++) {
    await w.lib.outboxDrain(fixed);
    const row = rowsOf(w.raw)[0];
    delays.push(Date.parse(row.next_at) - w.clock.ms);
    assert.equal(row.attempts, i + 1); assert.equal(row.status, 'pending'); assert.equal(row.last_error, 'timeout');
    const before = r.calls.length; await w.lib.outboxDrain(fixed); assert.equal(r.calls.length, before, 'not due yet');
    w.clock.ms = Date.parse(row.next_at);
  }
  assert.deepEqual(delays, [30000, 60000, 120000]);
  assert.ok(id);
});
test('step 4: the backoff has jitter and stays under an hour', async () => {
  const r = receiver(() => ({ retry: true, code: 'timeout' })), w = world({ targets: [r.target] });
  await published(w);
  await w.lib.outboxDrain({ random: () => 0 });
  assert.equal(Date.parse(rowsOf(w.raw)[0].next_at) - w.clock.ms, 24000, 'low jitter: 0.8 of 30 s');
  w.raw.exec("UPDATE outbox SET attempts = 7, next_at = ?", new Date(w.clock.ms).toISOString());
  await w.lib.outboxDrain({ random: () => 1 });
  assert.ok(Date.parse(rowsOf(w.raw)[0].next_at) - w.clock.ms <= 3600000 * 1.2);
});
test('step 4: after MAX_ATTEMPTS the row is dead-lettered and no longer drained; an error message never lands in the row', async () => {
  const r = receiver(() => { throw new Error('Zebracorp contact lee@zebracorp.example refused'); }), w = world({ targets: [r.target] });
  await published(w);
  for (let i = 0; i < MAX_ATTEMPTS + 2; i++) { await w.lib.outboxDrain(fixed); w.clock.ms += 3600000 * 2; }
  const row = rowsOf(w.raw)[0];
  assert.equal(row.status, 'dead_letter');
  assert.equal(row.attempts, MAX_ATTEMPTS);
  assert.equal(row.last_error, 'target_error');
  assert.equal(r.calls.length, MAX_ATTEMPTS);
  assert.ok(!JSON.stringify(row).includes('Zebracorp'));
});
test('step 4: a blocked target keeps the row pending, counts no attempt, and waits an hour', async () => {
  const r = receiver(() => ({ blocked: 'not_configured' })), w = world({ targets: [r.target] });
  await published(w);
  const out = await w.lib.outboxDrain(fixed);
  assert.equal(out.blocked, 1);
  let row = rowsOf(w.raw)[0];
  assert.deepEqual([row.status, row.attempts, row.last_error], ['pending', 0, 'not_configured']);
  assert.equal(Date.parse(row.next_at) - w.clock.ms, BLOCKED_MS);
  for (let i = 0; i < 12; i++) { w.clock.ms += BLOCKED_MS; await w.lib.outboxDrain(fixed); }
  row = rowsOf(w.raw)[0];
  assert.deepEqual([row.status, row.attempts], ['pending', 0], 'twelve blocked hours later nothing is lost and nothing is dead');
});
test('step 4: the real registry target (spotlight) is blocked, not failed', async () => {
  const w = world({ targets: undefined, lib: { outboxTargets: undefined } });
  const id = await draft(w); approve(w, id);
  assert.equal((await w.lib.outboxDrain(fixed)).blocked, 1);
  assert.equal(rowsOf(w.raw)[0].last_error, 'not_configured');
});
test('step 4: a publish row whose story was withdrawn meanwhile is closed as superseded without calling the target', async () => {
  const r = receiver(), w = world({ targets: [r.target] }), id = await published(w);
  w.tick(); w.lib.withdraw(OWNER, id, {});
  await w.lib.outboxDrain(fixed);
  const [pub, wd] = rowsOf(w.raw);
  assert.deepEqual([pub.op, pub.status, pub.last_error], ['publish', 'delivered', 'superseded']);
  assert.deepEqual([wd.op, wd.status, wd.last_error], ['withdraw', 'delivered', '']);
  assert.deepEqual(r.calls.map(base), [`fake:${id}:1:withdraw`], 'a withdrawn story is never shipped from a stale copy');
});
test('step 4: older rows of the same story and target are superseded by the newest one', async () => {
  const r = receiver(), w = world({ targets: [r.target] }), id = await published(w);
  w.lib.withdraw(OWNER, id, {});
  w.lib.reinstate({ email: 'rev@mantu.com', role: 'reviewer', tenant: T1, tenantEnforced: true }, id);
  await w.lib.outboxDrain(fixed);
  assert.deepEqual(rowsOf(w.raw).map(x => [x.op, x.status, x.last_error]), [['publish', 'delivered', 'superseded'], ['withdraw', 'delivered', 'superseded'], ['publish', 'delivered', '']]);
  assert.deepEqual(r.calls.map(base), [`fake:${id}:1:publish`], 'only the newest state reaches the target');
});
test('step 4: a story edited after publication (new revision) does not ship the old revision', async () => {
  const r = receiver(), w = world({ targets: [r.target] }), id = await draft(w, 'Claims routing');
  approve(w, id);
  w.tick(); await w.lib.upsert(OWNER, { localId: 'Claims routing', reference: { ...ref('Claims routing'), answers: ['Edited text of the story about payouts.', '', '', '', '', ''] } });
  assert.equal(w.lib.row(id).revision, 2);
  await w.lib.outboxDrain(fixed);
  assert.deepEqual(r.calls.map(base), [`fake:${id}:1:withdraw`], 'the old revision is never sent; the edit queued a withdraw of it');
  assert.equal(rowsOf(w.raw)[0].last_error, 'superseded');
});
test('step 4: a drain handles at most the batch size, and a limit lowers it', async () => {
  const r = receiver(), w = world({ targets: [r.target] });
  for (let i = 0; i < DRAIN_DEFAULT + 5; i++) await published(w);
  assert.equal((await w.lib.outboxDrain({ ...fixed, limit: 3 })).delivered, 3);
  assert.equal((await w.lib.outboxDrain(fixed)).delivered, DRAIN_DEFAULT);
  const rest = await w.lib.outboxDrain(fixed);
  assert.equal(rest.delivered, 2, '30 rows: 3, then 25, then the last 2');
  assert.equal(rest.pending, 0);
  assert.equal(r.calls.length, DRAIN_DEFAULT + 5);
  assert.equal(new Set(r.calls).size, r.calls.length, 'no key was sent twice');
});
test('review L2: a row of a target that is no longer registered is dead-lettered at once with unknown_target, not retried hourly forever', async () => {
  const r = receiver(), w = world({ targets: [r.target] });
  await published(w);
  const gone = world({ raw: w.raw, targets: [{ name: 'other', deliver: async () => ({ ok: true }) }] });
  gone.clock.ms = w.clock.ms;
  const out = await gone.lib.outboxDrain(fixed);
  const row = rowsOf(w.raw)[0];
  assert.deepEqual([out.dead, out.blocked, row.status, row.last_error, row.attempts], [1, 0, 'dead_letter', 'unknown_target', 0]);
  gone.clock.ms += 5 * 3600000;
  assert.equal((await gone.lib.outboxDrain(fixed)).dead, 0, 'it is not looked at again');
  assert.equal(r.calls.length, 0);
});
test('step 4: two drains at once never deliver a row twice', async () => {
  let release; const hold = new Promise(res => { release = res; });
  const r = receiver(async () => { await hold; return { ok: true }; }), w = world({ targets: [r.target] });
  await published(w);
  const a = w.lib.outboxDrain(fixed), b = w.lib.outboxDrain(fixed);
  release();
  const [x, y] = await Promise.all([a, b]);
  assert.equal(x.delivered + y.delivered, 1);
  assert.equal(r.calls.length, 1);
});

// ---- step 4b: the maintenance job on the store's alarm ----
import * as maintenance from '../src/maintenance.js';
const SYSTEM = { email: 'atlas-cron', role: 'system', tenant: T1, tenantEnforced: true };
const BUDGET = { rows: 50, ms: 200, gapMs: 1000 };
const quiet = async fn => { const o = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = o; } };
const job = lib => maintenance.status(lib).find(j => j.name === 'outbox-drain');

test('step 4: outbox-drain is a maintenance job: the alarm delivers, and a retry comes back when it is due, not a day later', async () => {
  assert.ok(maintenance.ORDER.includes('outbox-drain'));
  let n = 0;
  const r = receiver(() => (++n === 1 ? { retry: true, code: 'timeout' } : { ok: true })), w = world({ targets: [r.target] });
  await published(w);
  maintenance.ensureAll(w.lib, SYSTEM, { now: new Date(w.clock.ms).toISOString() });
  await quiet(() => maintenance.runDue(w.lib, { budget: BUDGET, now: w.clock.ms, env: {} }));
  assert.equal(rowsOf(w.raw)[0].status, 'pending');
  assert.equal(job(w.lib).lastError, '');
  const next = Date.parse(job(w.lib).nextAt) - w.clock.ms;
  assert.ok(next >= 20000 && next <= 40000, 'the job is back when the 30 s backoff ends, was ' + next);
  w.clock.ms += next;
  await quiet(() => maintenance.runDue(w.lib, { budget: BUDGET, now: w.clock.ms, env: {} }));
  assert.equal(rowsOf(w.raw)[0].status, 'delivered');
  assert.ok(Date.parse(job(w.lib).nextAt) - w.clock.ms >= 10 * 60000, 'idle: the regular interval');
});
test('step 4: a store with nothing queued runs the job as a cheap no-op', async () => {
  const w = world();
  maintenance.ensureAll(w.lib, SYSTEM, { now: new Date(w.clock.ms).toISOString() });
  await quiet(() => maintenance.runDue(w.lib, { budget: BUDGET, now: w.clock.ms, env: {} }));
  assert.deepEqual([job(w.lib).runs, job(w.lib).lastError], [1, '']);
});

// ---- step 4c: a write that queued a row wakes the job (no waiting for the daily cron) ----
import { libraryRoutes } from '../src/library-routes.js';
const hdr = { 'x-atlas-user': 'admin@mantu.com', 'x-atlas-role': 'admin', 'x-atlas-tenant': '', 'x-atlas-tenant-enforced': '0', 'Content-Type': 'application/json' };
const fakeStorage = () => { const s = { alarm: null, sets: 0, getAlarm: async () => s.alarm, setAlarm: async at => { s.alarm = at; s.sets++; } }; return s; };

test('step 4: an admin publish through the route kicks outbox-drain and sets the alarm; a plain read does not', async () => {
  const w = world({ targets: [receiver().target] }), storage = fakeStorage();
  const s = await w.lib.upsert({ email: 'owner@mantu.com', role: 'user' }, { localId: 'wake', reference: ref('Wake story') });
  w.lib.setState(w.lib.row(s.id), { ...w.lib.row(s.id).state, quality: { status: 'ready', score: 90 } }, 'atlas', 'rated', '');
  const env = { ATLAS_TENANT_ISOLATION: 'local-synthetic' };
  await quiet(() => libraryRoutes(new Request('https://atlas.internal/api/library?limit=5', { headers: hdr }), w.lib, { env, storage }));
  assert.equal(storage.sets, 0);
  const res = await quiet(() => libraryRoutes(new Request('https://atlas.internal/api/library/admin/publish', { method: 'POST', headers: hdr, body: JSON.stringify({ id: s.id }) }), w.lib, { env, storage }));
  assert.equal(res.status, 200);
  assert.equal(w.lib.row(s.id).status, 'published');
  assert.equal(rowsOf(w.raw).length, 1);
  assert.ok(job(w.lib), 'the job row exists');
  assert.ok(storage.alarm != null && storage.alarm <= Date.now() + 60000, 'an alarm is set within a minute');
});

// ---- step 5: admin counts and replay ----
const ADMIN = { email: 'admin@mantu.com', role: 'admin', tenant: T1, tenantEnforced: true };
const adminCall = (lib, path, method = 'GET', headers = {}) => libraryRoutes(new Request('https://atlas.internal/api/library/' + path, { method, headers: { ...hdr, 'x-atlas-tenant': T1, 'x-atlas-tenant-enforced': '1', ...headers }, ...(method === 'POST' ? { body: '{}' } : {}) }), lib, { env: { ATLAS_TENANT_ISOLATION: 'enforced' } });
async function deadOne(w, r) {
  await published(w);
  for (let i = 0; i < MAX_ATTEMPTS; i++) { await w.lib.outboxDrain(fixed); w.clock.ms += 3600000 * 2; }
  assert.equal(rowsOf(w.raw)[0].status, 'dead_letter');
  return rowsOf(w.raw)[0];
}

test('step 5: the admin counts are by target and status, numbers and ids only', async () => {
  const r = receiver(), w = world({ targets: [r.target] });
  await published(w); await published(w);
  await w.lib.outboxDrain({ ...fixed, limit: 1 });
  const out = w.lib.outboxStatus();
  assert.deepEqual(out.targets, [{ target: 'fake', pending: 1, delivered: 1, dead_letter: 0 }]);
  assert.deepEqual(out.deadLetters, []);
  const text = JSON.stringify(out);
  for (const secret of ['Zebracorp', 'Story about', 'owner@mantu.com']) assert.ok(!text.includes(secret));
});
test('step 5: GET admin/outbox is admin only', async () => {
  const w = world({ targets: [receiver().target] });
  const ok = await quiet(() => adminCall(w.lib, 'admin/outbox'));
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).targets, []);
  const no = await quiet(() => adminCall(w.lib, 'admin/outbox', 'GET', { 'x-atlas-role': 'user' }));
  assert.equal(no.status, 403);
});
test('step 5: replay moves a dead letter back to pending with attempts 0, and the fake receiver sees each key accepted once', async () => {
  let failing = true;
  const r = receiver(() => (failing ? { retry: true, code: 'down' } : { ok: true })), w = world({ targets: [r.target] });
  const dead = await deadOne(w, r);
  assert.equal(r.calls.length, MAX_ATTEMPTS);
  assert.equal(w.lib.outboxStatus().deadLetters[0].id, dead.id);
  failing = false;
  const res = await quiet(() => adminCall(w.lib, `outbox/${dead.id}/replay`, 'POST'));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { id: dead.id, status: 'pending' });
  const row = one(w.raw, dead.id);
  assert.deepEqual([row.status, row.attempts, row.last_error], ['pending', 0, '']);
  assert.equal(w.raw.exec("SELECT COUNT(*) AS n FROM audit WHERE action = 'outbox replay'").toArray()[0].n, 1, 'the replay is audited (an id, no content)');
  await w.lib.outboxDrain(fixed);
  assert.equal(one(w.raw, dead.id).status, 'delivered');
  assert.equal(r.accepted.size, 1, 'the receiver accepted the key once');
  await w.lib.outboxDrain(fixed); w.clock.ms += 7200000; await w.lib.outboxDrain(fixed);
  assert.equal(r.calls.filter(k => k === dead.idempotency_key).length, MAX_ATTEMPTS + 1, 'no delivery after success: zero duplicates');
});
test('step 5: replaying a delivered or a pending row is refused with 409, an unknown id with 404, a non-number with 404', async () => {
  const r = receiver(), w = world({ targets: [r.target] });
  await published(w); await published(w);
  await w.lib.outboxDrain({ ...fixed, limit: 1 });
  const [done, waiting] = rowsOf(w.raw);
  assert.equal(done.status, 'delivered');
  assert.equal((await quiet(() => adminCall(w.lib, `outbox/${done.id}/replay`, 'POST'))).status, 409);
  assert.equal((await quiet(() => adminCall(w.lib, `outbox/${waiting.id}/replay`, 'POST'))).status, 409);
  assert.equal((await quiet(() => adminCall(w.lib, 'outbox/999/replay', 'POST'))).status, 404);
  assert.equal((await quiet(() => adminCall(w.lib, 'outbox/abc/replay', 'POST'))).status, 404);
  assert.equal(one(w.raw, done.id).status, 'delivered', 'a refused replay changed nothing');
});
test('step 5: replay is admin only and cannot reach another tenant\'s row', async () => {
  const w = world({ targets: [receiver(() => ({ retry: true, code: 'down' })).target] });
  const dead = await deadOne(w);
  assert.equal((await quiet(() => adminCall(w.lib, `outbox/${dead.id}/replay`, 'POST', { 'x-atlas-role': 'reviewer' }))).status, 403);
  assert.equal((await quiet(() => adminCall(w.lib, `outbox/${dead.id}/replay`, 'POST', { 'x-atlas-tenant': '22222222-2222-4222-8222-222222222222' }))).status, 404);
  assert.equal(one(w.raw, dead.id).status, 'dead_letter');
});
test('step 5: a forced failure lands in dead letter after the limit and replays cleanly end to end', async () => {
  let mode = 'fail';
  const r = receiver(() => (mode === 'fail' ? { retry: true, code: 'down' } : { ok: true })), w = world({ targets: [r.target] });
  const dead = await deadOne(w);
  mode = 'ok';
  w.lib.outboxReplay(ADMIN, dead.id);
  await w.lib.outboxDrain(fixed);
  assert.deepEqual(rowsOf(w.raw).map(x => x.status), ['delivered']);
});

// ---- review fix H2: a key never repeats, even when local rows are gone ----
test('review H2: after the earlier rows are gone (migration, restore, pruning) a new withdraw gets a new key', async () => {
  const w = world({ targets: [{ name: 'fake' }] }), id = await draft(w);
  approve(w, id);
  w.lib.withdraw(OWNER, id, {});
  const first = rowsOf(w.raw, "op = 'withdraw'")[0].idempotency_key;
  w.raw.exec('DELETE FROM outbox');
  w.lib.reinstate({ email: 'rev@mantu.com', role: 'reviewer', tenant: T1, tenantEnforced: true }, id);
  w.lib.withdraw(OWNER, id, {});
  const keys = rowsOf(w.raw).map(r => r.idempotency_key);
  assert.equal(keys.length, 2);
  assert.ok(!keys.includes(first), 'a deduping receiver that saw the first withdraw would drop a repeat of its key');
  assert.equal(new Set(keys).size, 2);
});

// ---- review fix H1: a story that leaves (or changes while in) `published` outside setState still reaches the outbox ----
import { eraseMine, eraseRefContent } from '../src/subject-rights.js';
const ASK = 'ab'.repeat(16);
const asUser = (email, role = 'user') => ({ email, mail: email, role, tenant: T1, tenantEnforced: true });
const kinds = raw => rowsOf(raw).map(r => `${r.op}@${r.revision}:${r.record_id.slice(0, 4)}`);
const edit = (w, title, text) => { w.tick(); return w.lib.upsert(OWNER, { localId: title, reference: { ...ref(title), answers: [text, '', '', '', '', ''] } }); };

test('review H1a: delivered, then edited, then withdrawn: the target is told once that it left', async () => {
  const r = receiver(), w = world({ targets: [r.target] }), id = await draft(w, 'Claims routing');
  approve(w, id);
  await w.lib.outboxDrain(fixed);
  await edit(w, 'Claims routing', 'Edited text about payouts and triage.');
  assert.equal(w.lib.row(id).revision, 2);
  await w.lib.outboxDrain(fixed);
  w.tick(); w.lib.withdraw(OWNER, id, {});
  await w.lib.outboxDrain(fixed);
  assert.deepEqual(r.calls.map(base).map(k => k.split(':').slice(2).join(':')), ['1:publish', '1:withdraw'], 'publish of rev 1, then one withdraw of what the target holds');
  assert.equal(rowsOf(w.raw, "op = 'withdraw'").length, 1, 'the later withdraw adds nothing: the target was already told');
});
test('review H1b: an erasure hold on a delivered published story queues a withdraw; so does the DPO tombstone', async () => {
  const r = receiver(), w = world({ targets: [r.target] }), id = await draft(w, 'Held story');
  approve(w, id);
  await w.lib.outboxDrain(fixed);
  eraseMine(w.lib, asUser(OWNER.email), ASK);
  assert.equal(w.lib.row(id).status, 'withdrawn');
  await w.lib.outboxDrain(fixed);
  assert.deepEqual(r.calls.map(base).map(k => k.split(':')[3]), ['publish', 'withdraw']);
  const w2 = world({ targets: [receiver().target] }), id2 = await draft(w2, 'Tombstoned story');
  approve(w2, id2);
  await w2.lib.outboxDrain(fixed);
  eraseRefContent(w2.lib, id2, 'tok', new Date(w2.clock.ms).toISOString());
  assert.deepEqual(rowsOf(w2.raw).map(x => x.op), ['publish', 'withdraw']);
});
test('review H1c: scrubbing an erased person out of another person\'s published story re-publishes that same revision', async () => {
  const r = receiver(), w = world({ targets: [r.target] });
  w.tick();
  const s = await w.lib.upsert({ ...OWNER, email: 'kim@mantu.com' }, { localId: 'listed', reference: { ...ref('Listed story'), details: { ...ref('x').details, consultants: [{ name: 'Ada Example', email: 'ada@example.test', role: 'Lead' }] } } });
  approve(w, s.id);
  await w.lib.outboxDrain(fixed);
  eraseMine(w.lib, asUser('ada@example.test'), ASK);
  assert.ok(!JSON.stringify(w.lib.row(s.id).data).includes('ada@example.test'), 'the story was scrubbed in place');
  assert.equal(w.lib.row(s.id).revision, 1, 'same revision');
  await w.lib.outboxDrain(fixed);
  assert.deepEqual(r.calls.map(base).map(k => k.split(':')[3]), ['publish', 'publish'], 'the target is sent the scrubbed copy');
  assert.equal(new Set(r.calls).size, 2);
});
test('review H1d: a merge withdraws the retired story and the changed keeper', async () => {
  const r = receiver(), w = world({ targets: [r.target] }), a = await published(w), b = await published(w);
  await w.lib.outboxDrain(fixed);
  w.tick(); await w.lib.merge(asUser('admin@mantu.com', 'admin'), { keep: a, merge: b });
  await w.lib.outboxDrain(fixed);
  const gone = rowsOf(w.raw, `record_id = '${b}'`).map(x => x.op), kept = rowsOf(w.raw, `record_id = '${a}'`).map(x => x.op);
  assert.deepEqual(gone, ['publish', 'withdraw'], 'the retired story is withdrawn');
  assert.deepEqual(kept, ['publish', 'withdraw'], 'the keeper has a new unapproved revision, so what the target holds is withdrawn');
});
test('review H1: a published story that never changed queues nothing extra on a later touch', async () => {
  const r = receiver(), w = world({ targets: [r.target] }), id = await published(w);
  await w.lib.outboxDrain(fixed);
  w.lib.setState(w.lib.row(id), { ...w.lib.row(id).state, ratingGen: 5 }, 'atlas', 'rated', '');
  assert.equal(rowsOf(w.raw).length, 1);
});

// ---- review fix M1: the admin views and the replay are scoped to the admin's tenant ----
const T2 = '22222222-2222-4222-8222-222222222222';
const seedRow = (raw, tenant, status, n) => raw.exec("INSERT INTO outbox (tenant, record_id, revision, target, op, payload_hash, idempotency_key, status, attempts, next_at, last_error, created_at) VALUES (?, ?, 1, 'fake', 'publish', 'h', ?, ?, 0, 'x', '', 'x')", tenant, 'rec' + n, 'fake:rec' + n + ':1:publish:' + n, status);
test('review M1: in a shared store the admin counts and dead letters show only the admin\'s tenant', () => {
  const w = world();
  seedRow(w.raw, T1, 'dead_letter', 1); seedRow(w.raw, T1, 'pending', 2); seedRow(w.raw, T2, 'dead_letter', 3); seedRow(w.raw, T2, 'delivered', 4); seedRow(w.raw, '', 'dead_letter', 5);
  const mine = w.lib.outboxStatus(ADMIN);
  assert.deepEqual(mine.targets, [{ target: 'fake', pending: 1, delivered: 0, dead_letter: 1 }]);
  assert.deepEqual(mine.deadLetters.map(d => d.recordId), ['rec1']);
  const all = w.lib.outboxStatus({ email: 'admin@mantu.com', role: 'admin', tenant: '', tenantEnforced: false });
  assert.equal(all.deadLetters.length, 3, 'the local sandbox (no enforcement) sees everything');
});
test('review M1: replay refuses another tenant\'s row and an empty-tenant row under enforcement; the sandbox may replay both', () => {
  const w = world();
  seedRow(w.raw, T2, 'dead_letter', 1); seedRow(w.raw, '', 'dead_letter', 2);
  for (const id of [1, 2]) assert.throws(() => w.lib.outboxReplay(ADMIN, id), e => e.status === 404);
  assert.deepEqual(rowsOf(w.raw).map(r => r.status), ['dead_letter', 'dead_letter']);
  assert.equal(w.lib.outboxReplay({ email: 'a@mantu.com', role: 'admin', tenant: '', tenantEnforced: false }, 2).status, 'pending');
});
test('review M1: GET admin/outbox through the route is scoped too', async () => {
  const w = world();
  seedRow(w.raw, T1, 'dead_letter', 1); seedRow(w.raw, T2, 'dead_letter', 3);
  const body = await (await quiet(() => adminCall(w.lib, 'admin/outbox'))).json();
  assert.deepEqual(body.deadLetters.map(d => d.recordId), ['rec1']);
});

// ---- review fix L1: a replay wakes the drain ----
test('review L1: replaying a dead letter through the route kicks outbox-drain and sets the alarm', async () => {
  const w = world({ targets: [receiver().target] }), storage = fakeStorage();
  seedRow(w.raw, T1, 'dead_letter', 1);
  const res = await quiet(() => libraryRoutes(new Request('https://atlas.internal/api/library/outbox/1/replay', { method: 'POST', body: '{}', headers: { ...hdr, 'x-atlas-tenant': T1, 'x-atlas-tenant-enforced': '1' } }), w.lib, { env: { ATLAS_TENANT_ISOLATION: 'enforced' }, storage }));
  assert.equal(res.status, 200);
  assert.ok(job(w.lib), 'the job row exists');
  assert.ok(storage.alarm != null, 'an alarm is set, so the replayed row is not left for the daily cron');
});

// ---- review fix L3: the admin counts are bounded ----
import { COUNT_CAP, countSql } from '../src/outbox.js';
test('review L3: the counts read at most COUNT_CAP + 1 rows per status through an index, and say when they were capped', () => {
  const w = world();
  w.raw.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i <= ${COUNT_CAP + 50}) INSERT INTO outbox (tenant, record_id, revision, target, op, payload_hash, idempotency_key, status, attempts, next_at, last_error, created_at, delivered_at)
    SELECT '${T1}', 'r' || i, 1, 'fake', 'publish', 'h', 'k' || i, 'delivered', 0, 'x', '', 'x', 'x' FROM n`);
  seedRow(w.raw, T1, 'dead_letter', 900001);
  const out = w.lib.outboxStatus(ADMIN);
  assert.deepEqual(out.targets, [{ target: 'fake', pending: 0, delivered: COUNT_CAP, dead_letter: 1 }]);
  assert.deepEqual(out.capped, ['delivered']);
  for (const scoped of [true, false]) {
    const plan = w.raw.exec('EXPLAIN QUERY PLAN ' + countSql(scoped), ...(scoped ? ['delivered', T1, 10] : ['delivered', 10])).toArray().map(r => r.detail).join(' | ');
    assert.match(plan, /outbox_admin/, 'the count is a covering index read, not a table scan: ' + plan);
  }
  assert.equal(w.lib.outboxStatus(ADMIN).deadLetters.length, 1);
});
