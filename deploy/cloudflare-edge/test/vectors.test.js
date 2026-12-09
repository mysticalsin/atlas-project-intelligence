// ATL-104: story embeddings in Vectorize (candidate generator only). Everything runs against the in-memory fake
// (test/fake-vectorize.js): no network, no Cloudflare resource. The scan path stays in the code and is the oracle here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library } from './hold.js';
import { memorySql } from './sqlite.js';
import { FakeVectorize } from './fake-vectorize.js';
import { namespaceFor, vectorIdFor, MAX_ATTEMPTS, RECENT_MS } from '../src/vectors.js';
import { eraseRefContent } from '../src/subject-rights.js';

const T1 = '11111111-1111-4111-8111-111111111111', T2 = '22222222-2222-4222-8222-222222222222';
const DIMS = 4, T0 = Date.UTC(2026, 11, 9, 9, 0, 0);
const user = (email, role = 'user', tenant = T1) => ({ email, role, tenant, tenantEnforced: true });
const ADMIN = user('admin@mantu.com', 'admin'), REV = user('rev@mantu.com', 'reviewer');
const KEY = 'vector-test-key';

// A deterministic stand-in for the embedding model: a hash of the text, spread over 4 numbers.
function vecOf(text) {
  let h = 2166136261;
  const out = [];
  for (let k = 0; k < DIMS; k++) {
    for (const c of String(text) + '|' + k) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
    out.push((h % 2001) / 1000 - 1 || 0.001);
  }
  return out;
}
const ref = (title, extra = {}) => ({ title, stage: 'Production', sector: extra.sector || 'Insurance', consultant: { name: 'Lee Chen', role: 'Data engineer' },
  client: { name: extra.client || 'Zebracorp', location: 'Lyon', contact: '' },
  details: { projectId: extra.projectId || '', country: extra.country || 'France', consultants: [], technologies: ['Python'], deliverables: [], serviceLines: ['Data & AI'], teamRoles: [], links: [] },
  answers: [extra.text || `Story about ${title}: routing work for claims, payouts and triage.`, '', '', '', '', ''], sources: [], report: null, validation: { manager: { name: '', email: '' }, managerStaff: true } });
const REVIEW = JSON.stringify({ score: 90, client_value_clear: true, issues: [], recommendations: [], summary: 'Strong.' });

// A library with its own clock (ms, advanced by the test), optionally with a fake Vectorize and a hook on every SQL call.
function world({ vectors = true, lagMs = 0, sql: rawSql = null, hook = null } = {}) {
  const clock = { ms: T0 };
  const raw = rawSql || memorySql();
  const sql = { exec: (q, ...p) => { if (hook) hook(q); return raw.exec(q, ...p); }, transactionSync: f => raw.transactionSync(f), statementTail: raw.statementTail };
  const fake = vectors ? new FakeVectorize({ dimensions: DIMS, lagMs, clock: () => clock.ms }) : null;
  const make = (vec = fake) => new Library(sql, { now: () => new Date(clock.ms).toISOString(), auditKey: KEY, complete: async () => REVIEW, embed: async t => vecOf(t),
    vectors: vec, vectorDimensions: DIMS });
  const lib = make();
  const tick = (s = 10) => { clock.ms += s * 1000; };
  return { lib, fake, clock, tick, raw, make };
}
async function publish(lib, tick, owner, data, { publish: pub = true } = {}) {
  tick(10);
  const s = await lib.upsert(owner, { localId: data.title, reference: data }), row = lib.row(s.id);
  if (pub) lib.setState(row, { ...row.state, quality: { status: 'ready', score: 90 }, validation: { status: 'validated', managerDecision: 'approved', presalesDecision: 'approved', by: 't', at: '', note: '' } }, 't', 'validated', '');
  await lib.index(s.id);
  return s.id;
}
// Several tenants, roles and statuses.
async function seed(w, { t1 = 14, t2 = 5 } = {}) {
  const ids = { t1: [], t2: [], drafts: [] };
  for (let i = 0; i < t1; i++) {
    const owner = user(`owner${i % 3}@mantu.com`);
    const draft = i % 4 === 3;
    const id = await publish(w.lib, w.tick, owner, ref(`Tenant one story ${i}`, { country: ['France', 'Brazil'][i % 2] }), { publish: !draft });
    (draft ? ids.drafts : ids.t1).push(id);
  }
  for (let i = 0; i < t2; i++) ids.t2.push(await publish(w.lib, w.tick, user(`other${i % 2}@mantu.com`, 'user', T2), ref(`Tenant two story ${i}`)));
  return ids;
}
const drain = async w => { let n = 0; for (;;) { const r = await w.lib.vectorDrain({ limit: 1000 }); n += r.pushed + r.deleted; if (!r.pushed && !r.deleted) return n; } };
const ready = async w => { for (let i = 0; i < 50 && !w.lib.vectorStatus().tenants.every(t => t.ready); i++) { await w.lib.vectorSlice({ limit: 500 }); } };

// ---- helpers ----
test('namespace is a hash of the tenant (<= 64 bytes, never the raw id); vector ids are the story id or a stable hash with a stored mapping', () => {
  const a = namespaceFor(T1), b = namespaceFor(T2);
  assert.notEqual(a, b);
  assert.equal(a, namespaceFor(T1));
  assert.ok(new TextEncoder().encode(a).length <= 64);
  assert.ok(!a.includes(T1) && !a.includes(T1.slice(0, 8)));
  assert.equal(vectorIdFor('abc123').vid, 'abc123');
  const long = vectorIdFor('x'.repeat(100));
  assert.ok(new TextEncoder().encode(long.vid).length <= 64);
  assert.equal(long.vid, vectorIdFor('x'.repeat(100)).vid);
  assert.equal(long.mapped, true);
});

// ---- write path ----
test('(d) the outbox row is written in the same transaction as the story: a failure after the write leaves neither', async () => {
  let armed = false;
  const w = world({ hook: q => { if (armed && /INSERT INTO audit/i.test(q)) throw new Error('forced failure after the write'); } });
  await publish(w.lib, w.tick, user('o@mantu.com'), ref('Baseline'));
  await drain(w);
  const before = { refs: w.raw.exec('SELECT COUNT(*) AS n FROM refs').toArray()[0].n, outbox: w.raw.exec('SELECT COUNT(*) AS n FROM vector_outbox').toArray()[0].n };
  armed = true;
  w.tick(10);
  await assert.rejects(w.lib.upsert(user('o@mantu.com'), { localId: 'second', reference: ref('Second') }), /forced failure/);
  armed = false;
  assert.equal(w.raw.exec('SELECT COUNT(*) AS n FROM refs').toArray()[0].n, before.refs, 'no story');
  assert.equal(w.raw.exec('SELECT COUNT(*) AS n FROM vector_outbox').toArray()[0].n, before.outbox, 'no outbox row');
  assert.equal(w.fake.calls.filter(c => c.method === 'upsert').length, 1, 'Vectorize was not called inside the transaction');
});
test('a revision, a state change and a merge each leave an outbox row; the call to Vectorize is never made inside the write', async () => {
  const w = world();
  const a = await publish(w.lib, w.tick, user('o@mantu.com'), ref('One'));
  const b = await publish(w.lib, w.tick, user('p@mantu.com'), ref('Two'));
  await drain(w);
  assert.equal(w.raw.exec('SELECT COUNT(*) AS n FROM vector_outbox').toArray()[0].n, 0);
  const ops = () => Object.fromEntries(w.raw.exec('SELECT id, op FROM vector_outbox').toArray().map(r => [r.id, r.op]));
  const row = w.lib.row(a);
  w.lib.withdraw(user('o@mantu.com'), a, { note: 'x' });
  assert.equal(ops()[a], 'upsert', 'setState');
  await drain(w);
  w.tick(10);
  await w.lib.merge(ADMIN, { keep: a, merge: b });
  assert.equal(ops()[b], 'delete', 'the merged story leaves the index');
  assert.equal(ops()[a], 'upsert', 'the keeper is rewritten');
  assert.ok(row);
});
test('without a binding nothing is written to the outbox and nothing is called', async () => {
  const w = world({ vectors: false });
  await publish(w.lib, w.tick, user('o@mantu.com'), ref('One'));
  assert.equal(w.raw.exec('SELECT COUNT(*) AS n FROM vector_outbox').toArray()[0].n, 0);
  assert.deepEqual(await w.lib.vectorDrain({}), { skipped: 'no binding', pushed: 0, deleted: 0, failed: 0, dead: 0, pending: 0 });
});
test('metadata carries only the status and the published flag; the namespace is the tenant hash', async () => {
  const w = world();
  const id = await publish(w.lib, w.tick, user('o@mantu.com'), ref('Secret title', { client: 'Zebracorp' }));
  await drain(w);
  const [stored] = await w.fake.getByIds([id]);
  assert.deepEqual(stored.metadata, { status: 'published', published: true });
  assert.equal(stored.namespace, namespaceFor(T1));
  assert.deepEqual(w.fake.namespaces(), [namespaceFor(T1)]);
  assert.doesNotMatch(JSON.stringify(stored.metadata), /Secret|Zebracorp|@/);
});
test('(e) erasure leaves a delete op and the drain calls deleteByIds', async () => {
  const w = world();
  const id = await publish(w.lib, w.tick, user('o@mantu.com'), ref('To erase'));
  await drain(w);
  assert.deepEqual(w.fake.allIds(namespaceFor(T1)), [id]);
  eraseRefContent(w.lib, id, 'erased-token', new Date(w.clock.ms).toISOString());
  assert.deepEqual(w.raw.exec('SELECT id, op FROM vector_outbox').toArray(), [{ id, op: 'delete' }]);
  const r = await w.lib.vectorDrain({});
  assert.equal(r.deleted, 1);
  assert.ok(w.fake.calls.some(c => c.method === 'deleteByIds' && c.n === 1));
  assert.deepEqual(w.fake.allIds(), []);
});

// ---- drain ----
test('(f) the drain is bounded, retries with backoff, and dead-letters after the last attempt', async () => {
  const w = world();
  for (let i = 0; i < 25; i++) await publish(w.lib, w.tick, user('o@mantu.com'), ref('Story ' + i));
  assert.equal(w.raw.exec('SELECT COUNT(*) AS n FROM vector_outbox').toArray()[0].n, 25);
  const first = await w.lib.vectorDrain({ limit: 10 });
  assert.equal(first.pushed, 10, 'bounded batch');
  assert.equal(first.pending, 15);
  assert.ok(w.fake.calls.filter(c => c.method === 'upsert').every(c => c.n <= 10));
  // A failing call: attempts go up, the row waits (backoff), nothing is lost.
  w.fake.failNext(1, 'upsert');
  const failed = await w.lib.vectorDrain({ limit: 5 });
  assert.equal(failed.failed, 5);
  const rows = w.raw.exec('SELECT attempts, next_at, dead FROM vector_outbox WHERE attempts > 0').toArray();
  assert.equal(rows.length, 5);
  assert.ok(rows.every(r => r.attempts === 1 && r.dead === 0 && r.next_at > new Date(w.clock.ms).toISOString()));
  const waiting = await w.lib.vectorDrain({ limit: 1000 });
  assert.equal(waiting.pushed, 10, 'the 5 backed-off rows are skipped, the other 10 go');
  w.clock.ms += 3600e3;
  assert.equal((await w.lib.vectorDrain({ limit: 1000 })).pushed, 5, 'after the backoff they go');
  assert.equal(w.raw.exec('SELECT COUNT(*) AS n FROM vector_outbox').toArray()[0].n, 0);
  assert.equal(w.fake.allIds().length, 25);
  // Dead letter.
  const id = await publish(w.lib, w.tick, user('o@mantu.com'), ref('Doomed'));
  w.fake.failNext(1000, 'upsert');
  for (let i = 0; i < MAX_ATTEMPTS + 2; i++) { w.clock.ms += 3600e3; await w.lib.vectorDrain({}); }
  const dead = w.raw.exec('SELECT id, attempts, dead FROM vector_outbox').toArray();
  assert.deepEqual(dead, [{ id, attempts: MAX_ATTEMPTS, dead: 1 }]);
  assert.equal(w.lib.vectorStatus().dead, 1);
  const calls = w.fake.calls.length;
  w.clock.ms += 36000e3;
  await w.lib.vectorDrain({});
  assert.equal(w.fake.calls.length, calls, 'a dead-lettered row is not retried');
});
test('a story whose embedding has the wrong size is dead-lettered at once and does not block the batch', async () => {
  const w = world();
  const good = await publish(w.lib, w.tick, user('o@mantu.com'), ref('Good'));
  const bad = await publish(w.lib, w.tick, user('o@mantu.com'), ref('Bad'));
  await drain(w);
  w.raw.exec('UPDATE refs SET embedding = ? WHERE id = ?', '[1,2,3]', bad);
  w.lib.recorded(() => { w.lib.touchVector(good); w.lib.touchVector(bad); });
  const r = await w.lib.vectorDrain({});
  assert.equal(r.pushed, 1);
  assert.equal(r.dead, 1);
});

// ---- read path ----
async function viaScan(w, fn) { const saved = w.lib.vectors; w.lib.vectors = null; try { return await fn(); } finally { w.lib.vectors = saved; } }
const shape = r => r.results.map(x => [x.id, x.similarity]);
test('(a) recommend: the Vectorize path equals the scan path after access filtering, for every role and tenant', async () => {
  const w = world();
  await seed(w);
  await ready(w); await drain(w);
  const users = [ADMIN, REV, user('owner0@mantu.com'), user('owner1@mantu.com'), user('nobody@mantu.com'), user('other0@mantu.com', 'user', T2), user('admin2@mantu.com', 'admin', T2)];
  const q = 'Claims routing and payouts for an insurer in France';
  for (const u of users) {
    w.fake.calls.length = 0;
    const fast = await w.lib.recommend(u, { query: q, limit: 8 });
    assert.ok(w.fake.calls.some(c => c.method === 'query'), 'the vector path ran for ' + u.email);
    assert.ok(w.fake.calls.filter(c => c.method === 'query').every(c => c.namespace === namespaceFor(u.tenant) && c.topK <= 100));
    const scan = await viaScan(w, () => w.lib.recommend(u, { query: q, limit: 8 }));
    assert.deepEqual(shape(fast), shape(scan), 'same results and scores for ' + u.email);
  }
});
test('(a) dedupe: index() flags the same duplicates on the Vectorize path as on the scan path', async () => {
  const build = async vectors => {
    const w = world({ vectors });
    const same = { text: 'Identical text about a claims routing model for the duplicate pair.' };
    const ids = [];
    ids.push(await publish(w.lib, w.tick, user('a@mantu.com'), ref('Pair', { ...same, projectId: 'PRJ-9' })));
    for (let i = 0; i < 8; i++) ids.push(await publish(w.lib, w.tick, user('b@mantu.com'), ref('Filler ' + i)));
    if (vectors) { await ready(w); await drain(w); }
    ids.push(await publish(w.lib, w.tick, user('c@mantu.com'), ref('Pair', { ...same, projectId: 'PRJ-9' })));   // same text and same project id
    ids.push(await publish(w.lib, w.tick, user('d@mantu.com'), ref('Other title', { projectId: 'PRJ-9', text: 'Different words entirely about a retail loyalty app.' }))); // same project id only
    ids.push(await publish(w.lib, w.tick, user('e@mantu.com', 'user', T2), ref('Pair', same)));   // another tenant: never a duplicate
    return { w, ids };
  };
  const fast = await build(true), slow = await build(false);
  const dups = ({ w, ids }) => ids.map(id => (w.lib.row(id).state.duplicates || []).map(d => [d.id === ids[0] ? 'A' : d.id === ids[9] ? 'C' : d.id === ids[10] ? 'D' : d.id, d.similarity, d.sameProjectId]).sort());
  assert.deepEqual(dups(fast), dups(slow));
  assert.ok(fast.w.lib.row(fast.ids[9]).state.duplicates.some(d => d.id === fast.ids[0]), 'the pair is flagged');
  assert.ok(fast.w.lib.row(fast.ids[10]).state.duplicates.some(d => d.sameProjectId), 'a shared project id is flagged without a similar text');
  assert.ok(!fast.w.lib.row(fast.ids[11]).state.duplicates?.length, 'another tenant is never a duplicate');
});
test('(b) cross-tenant: a poisoned Vectorize result never reaches another tenant, and the query is cut to its own namespace', async () => {
  const w = world();
  const ids = await seed(w);
  await ready(w); await drain(w);
  w.fake.poison = [{ id: ids.t2[0], score: 1 }, { id: ids.t2[1], score: 0.99 }];
  const r = await w.lib.recommend(ADMIN, { query: 'Tenant two story claims routing payouts', limit: 10 });
  assert.ok(r.results.length > 0);
  assert.ok(r.results.every(x => !ids.t2.includes(x.id)), 'no tenant two story for a tenant one reader');
  w.fake.poison = [];
  const real = await w.fake.query(vecOf('x'), { topK: 100, namespace: namespaceFor(T1) });
  assert.ok(real.matches.every(m => !ids.t2.includes(m.id)), 'namespace filtering happens before the search');
  const pool = await w.lib.vectorPool(ADMIN, vecOf('x'), {});
  assert.ok(pool.rows.every(([row]) => !ids.t2.includes(row.id)));
});
test('(c) access: a draft the reader may not see never appears, even as the nearest vector', async () => {
  const w = world();
  const draftText = { text: 'Uniquely specific text about a hidden draft of an unreleased claims engine.' };
  const draft = await publish(w.lib, w.tick, user('owner0@mantu.com'), ref('Hidden draft', draftText), { publish: false });
  const pub = await publish(w.lib, w.tick, user('owner1@mantu.com'), ref('Public one'));
  await ready(w); await drain(w);
  assert.ok((await w.fake.query(vecOf('anything'), { topK: 100, namespace: namespaceFor(T1) })).matches.some(m => m.id === draft), 'the draft is in the index');
  const stranger = user('stranger@mantu.com');
  const q = ref('Hidden draft', draftText).answers[0];
  const r = await w.lib.recommend(stranger, { query: q + ' ' + q, limit: 10 });
  assert.ok(r.results.every(x => x.id !== draft), 'not shown to a stranger');
  assert.ok(r.results.some(x => x.id === pub));
  const owner = await w.lib.recommend(user('owner0@mantu.com'), { query: q + ' ' + q, limit: 10 });
  assert.ok(owner.results.some(x => x.id === draft), 'its owner still sees it');
});
test('fewer visible results than asked for are reported, not padded', async () => {
  const w = world();
  const only = await publish(w.lib, w.tick, user('owner1@mantu.com'), ref('Only one'));
  await ready(w); await drain(w);
  const r = await w.lib.recommend(user('x@mantu.com'), { query: 'Claims routing and payouts for an insurer', limit: 5 });
  assert.deepEqual(r.results.map(x => x.id), [only]);
  assert.match(r.note, /only 1 of the .* visible to you/i);
});
test('eventual consistency: a story saved moments ago is visible to its author before Vectorize can return it', async () => {
  const w = world({ lagMs: 120e3 });
  for (let i = 0; i < 3; i++) await publish(w.lib, w.tick, user('o@mantu.com'), ref('Older ' + i));
  await ready(w); await drain(w);
  w.clock.ms += 300e3; // the older ones are queryable now
  w.fake.settle();
  const fresh = await publish(w.lib, w.tick, user('author@mantu.com'), ref('Fresh', { text: 'A brand new claims routing story saved seconds ago.' }), { publish: false });
  await drain(w);
  assert.ok(!(await w.fake.query(vecOf('x'), { topK: 100, namespace: namespaceFor(T1) })).matches.some(m => m.id === fresh), 'Vectorize cannot return it yet');
  const mine = await w.lib.recommend(user('author@mantu.com'), { query: 'A brand new claims routing story saved seconds ago.', limit: 10 });
  assert.ok(mine.results.some(x => x.id === fresh), 'the author sees it');
  assert.ok(RECENT_MS >= 120e3);
  const other = await w.lib.recommend(user('someone@mantu.com'), { query: 'A brand new claims routing story saved seconds ago.', limit: 10 });
  assert.ok(other.results.every(x => x.id !== fresh), 'a draft stays private while it waits');
});
test('Vectorize failing falls back to the scan, and a tenant that is not ready reads the scan', async () => {
  const w = world();
  await seed(w, { t1: 5, t2: 2 });
  const q = 'Claims routing and payouts';
  w.fake.calls.length = 0;
  await w.lib.recommend(ADMIN, { query: q });
  assert.ok(!w.fake.calls.some(c => c.method === 'query'), 'not ready: scan');
  await ready(w); await drain(w);
  w.fake.failNext(1, 'query');
  const r = await w.lib.recommend(ADMIN, { query: q });
  const scan = await viaScan(w, () => w.lib.recommend(ADMIN, { query: q }));
  assert.deepEqual(shape(r), shape(scan));
});

// ---- insights ----
test('insights reads the newest visible published stories by index, in pages, and equals the scan', async () => {
  const w = world();
  const approve = (id) => { const row = w.lib.row(id); w.lib.setState(row, { ...row.state, quality: { status: 'ready', score: 90 }, validation: { status: 'validated', managerDecision: 'approved', presalesDecision: 'approved', by: 't', at: '', note: '' } }, 't', 'validated', ''); };
  for (let i = 0; i < 80; i++) {
    w.tick(1);
    const s = await w.lib.upsert(user('o@mantu.com'), { localId: 'i' + i, reference: ref('Insight story ' + i) });
    if (i % 5 !== 4) approve(s.id);
  }
  w.tick(1);
  await w.lib.upsert(user('o@mantu.com', 'user', T2), { localId: 'foreign', reference: ref('Foreign') });
  for (const u of [REV, ADMIN, user('o@mantu.com')]) {
    const fast = w.lib.recentPublished(u, 60), slow = w.lib.recentPublished(u, 60, { scan: true });
    assert.deepEqual(fast.map(([r]) => r.id), slow.map(([r]) => r.id), 'same stories, same order for ' + u.email);
    assert.equal(fast.length, 60);
  }
  w.lib.complete = async () => JSON.stringify({ repeated_needs: [], emerging_expertise: [], offering_ideas: [], gaps: [] });
  assert.equal((await w.lib.insights(REV)).basedOn, 60);
});

// ---- backfill ----
test('(h) the backfill is resumable: it queues in slices, survives a restart, and a tenant is ready only when its vectors are pushed', async () => {
  const w = world({ vectors: false });
  const ids = await seed(w, { t1: 12, t2: 6 });
  const all = [...ids.t1, ...ids.t2, ...ids.drafts];
  const fake = new FakeVectorize({ dimensions: DIMS, clock: () => w.clock.ms });
  let lib = w.make(fake);
  const s1 = await lib.vectorBackfill(5);
  assert.equal(s1.complete, false);
  assert.equal(s1.queued, 5);
  assert.equal(lib.vectorStatus().tenants.some(t => t.ready), false, 'nothing is ready after one slice');
  // The Durable Object is evicted: a new Library over the same storage continues from the stored cursor.
  lib = w.make(fake);
  let slices = 0;
  while (!(await lib.vectorBackfill(5)).complete && slices++ < 50);
  assert.ok(slices >= 2 && slices < 50, 'finished in slices: ' + slices);
  assert.equal(fake.allIds().length, 0, 'queued, not pushed: the backfill never calls Vectorize itself');
  assert.equal(lib.vectorStatus().tenants.some(t => t.ready), false, 'queued is not ready');
  for (let i = 0; i < 5; i++) await lib.vectorSlice({ limit: 500 });
  const st = lib.vectorStatus();
  assert.ok(st.tenants.every(t => t.ready), 'every tenant ready: ' + JSON.stringify(st));
  assert.deepEqual(fake.allIds(), [...all].sort(), 'every story has its vector');
  assert.equal(st.pending, 0);
  const calls = fake.calls.length;
  assert.equal((await lib.vectorBackfill(5)).complete, true);
  assert.equal(fake.calls.length, calls, 'a finished backfill does nothing');
});
test('a tenant that never finished its backfill is read by scan; a finished one by Vectorize', async () => {
  const w = world({ vectors: false });
  await seed(w, { t1: 6, t2: 3 });
  const fake = new FakeVectorize({ dimensions: DIMS, clock: () => w.clock.ms });
  const lib = w.make(fake);
  await lib.vectorBackfill(500);
  await lib.vectorDrain({ limit: 1000 });
  await lib.vectorSlice({ limit: 500 });
  assert.ok(lib.vectorStatus().tenants.every(t => t.ready));
  fake.calls.length = 0;
  await lib.recommend(ADMIN, { query: 'Claims routing and payouts' });
  assert.equal(fake.calls.filter(c => c.method === 'query').length, 1);
});

// ---- the other semantic searches ----
test('ask and bid match: the Vectorize pool gives the scan path\'s results, and a client-named question reads the scan', async () => {
  const ask = await import('../src/ask.js');
  const bids = await import('../src/bids.js');
  const { sqlOf } = await import('./hold.js');
  const w = world();
  await seed(w);
  bids.ensure(w.lib);
  sqlOf(w.lib).exec(`INSERT INTO bids (id, owner, owner_mail, title, alias, prospects, brief, pseudo, requirements, customer, req_method, status, outcome, created_at, updated_at, tenant)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, 'b1', 'owner0@mantu.com', 'owner0@mantu.com', 'Bid', 'Bid', '[]', 'Brief', '{}',
  JSON.stringify([{ id: 'R1', text: 'Claims routing and payouts for an insurer in France', kind: 'capability', must: true }]), '{}', 'manual', 'open', 'pending', 'now', 'now', T1);
  await ready(w); await drain(w);
  const q = 'Which of our stories cover claims routing and payouts for an insurer?';
  const run = async who => ask.routes({ method: 'POST', parts: ['ask'], body: { question: q, limit: 8 }, user: { mail: who.email, ...who }, lib: w.lib, env: {} });
  for (const who of [ADMIN, user('owner0@mantu.com'), user('nobody@mantu.com'), user('other0@mantu.com', 'user', T2)]) {
    w.fake.calls.length = 0;
    const fast = (await run(who)).body;
    assert.ok(w.fake.calls.some(c => c.method === 'query'), 'ask used Vectorize for ' + who.email);
    const slow = (await viaScan(w, () => run(who))).body;
    assert.deepEqual(fast.results.map(r => [r.id, r.similarity]), slow.results.map(r => [r.id, r.similarity]), 'ask equal for ' + who.email);
  }
  const mine = user('owner0@mantu.com');
  w.fake.calls.length = 0;
  await ask.routes({ method: 'POST', parts: ['ask'], body: { question: 'What did we do for Zebracorp on claims routing?' }, user: { mail: mine.email, ...mine }, lib: w.lib, env: {} });
  assert.ok(!w.fake.calls.some(c => c.method === 'query'), 'a question that names a library client reads the scan');
  w.fake.calls.length = 0;
  const fastMatch = (await bids.routes({ method: 'POST', parts: ['bids', 'b1', 'match'], body: {}, user: mine, lib: w.lib, env: {} })).body;
  const query = w.fake.calls.filter(c => c.method === 'query');
  assert.equal(query.length, 1);
  assert.deepEqual(query[0].filter, { published: true }, 'bid proof is published stories only');
  const slowMatch = (await viaScan(w, () => bids.routes({ method: 'POST', parts: ['bids', 'b1', 'match'], body: {}, user: mine, lib: w.lib, env: {} }))).body;
  const ids = r => (r.match?.results ?? r.results ?? []).map(x => [x.id, x.similarity]);
  assert.deepEqual(ids(fastMatch), ids(slowMatch));
  assert.ok(ids(fastMatch).length > 0);
});

// ---- wiring ----
test('index() hands one drain to the host (waitUntil) after its commit; a story write alone never calls Vectorize', async () => {
  const woke = [];
  const w = world();
  w.lib.vectorWake = p => woke.push(p);
  const s = await w.lib.upsert(user('o@mantu.com'), { localId: 'a', reference: ref('Woken') });
  assert.equal(woke.length, 0);
  assert.equal(w.fake.calls.length, 0);
  await w.lib.index(s.id);
  assert.equal(woke.length, 1);
  await woke[0];
  assert.equal(w.lib.vectorStatus().pending, 0);
  assert.deepEqual(w.fake.allIds(), [s.id]);
});
test('the system route vector-slice and the admin status route work, and the status shows no tenant id', async () => {
  const { libraryRoutes } = await import('../src/library-routes.js');
  const w = world();
  await publish(w.lib, w.tick, user('o@mantu.com'), ref('Routed'));
  const env = { ATLAS_TENANT_ISOLATION: 'local-synthetic', ATLAS_DEV_IDENTITY: '1' };
  const call = (path, who, method = 'POST') => libraryRoutes(new Request('https://atlas.internal' + path, { method, body: method === 'POST' ? '{}' : undefined, headers: { 'content-type': 'application/json',
    'x-atlas-user': who.email, 'x-atlas-role': who.role, 'x-atlas-tenant': who.tenant, 'x-atlas-tenant-enforced': '1', 'x-atlas-idp': 'e30' } }), w.lib, { env });
  let res = await call('/api/library/vector-slice', { email: 'atlas-cron', role: 'system', tenant: T1 });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.ok(body.slices >= 1);
  assert.equal(w.fake.allIds().length, 1, 'the slice pushed the story');
  res = await call('/api/library/admin/vectors', ADMIN, 'GET');
  const status = await res.json();
  assert.equal(res.status, 200);
  assert.doesNotMatch(JSON.stringify(status), new RegExp(T1));
  assert.ok(status.tenants.every(t => /^t[0-9a-f]{40}$/.test(t.tenant)));
  res = await call('/api/library/admin/vectors', user('x@mantu.com'), 'GET');
  assert.equal(res.status, 403);
});
