// swarm/once: recording a point-in-time restore (ATL-112, src/restore.js reconcile) exactly once, through the real Worker handle() and real
// Library objects over the fake PITR storage. The restore ledger lives in the registry object, reached through the fake namespace, where calls
// can be lost before the registry acts or after it acted (its answer lost), at random.
// Invariants:
//   R1 at most one 'chain rewound' row per armed restore, whatever the retries, concurrent reconciles and lost ledger calls;
//   R2 a restore that was armed can always be recorded: once the faults stop, a retry records it (no claim stuck by a lost answer);
//   R3 only an armed restore, with its own position and undo bookmark, is ever recorded (the existing F1 rules stay).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { libraryRoutes } from '../src/library-routes.js';
import { auditKey } from '../src/audit-chain.js';
import { ENV, session } from './security-harness.js';
import { FakeObject } from './fake-pitr-storage.js';
import { forAll } from './prop.js';

const A = 'abcdefab-cdef-4abc-8def-0123456789ab', OID1 = '66666666-7777-4888-8999-000000000001';
const key = auditKey({ LOG_SALT: 'synthetic-log-salt' }), jsonH = { 'content-type': 'application/json' }, HOUR = 36e5;
const REASON = 'rolling back a bad import of 2026-12-08';
const story = title => ({ localId: 'l-' + title.toLowerCase().replace(/\W+/g, '-'), reference: { title, stage: 'Pilot', sector: 'Insurance', consultant: { name: 'Ada Example', role: 'Consultant' },
  client: { name: 'Northwind Mutual', location: 'Example City', contact: 'Operations' }, details: { projectId: 'SYN-' + title.length, country: 'Exampleland', consultants: [] },
  answers: ['A fictional insurer had a slow queue.', 'Ada rebuilt one routing step.', 'The team kept a manual fallback.', 'The queue was shorter on a sample dashboard.', 'Sample dashboard export.', 'Similar fictional services.'],
  validation: { manager: { name: 'Sam Example', email: 'manager@example.test' }, managerStaff: false } } });

// Global routing, operator tenant A. `faults.ledger(op)` decides, per ledger call, 'ok' | 'before' | 'after'.
async function restoredWorld() {
  const objects = new Map(), secLines = [], faults = { ledger: () => 'ok' };
  const objFor = name => { if (!objects.has(name)) objects.set(name, new FakeObject(key)); return objects.get(name); };
  const routeEnv = { ...ENV, LIBRARY_ROUTING: 'global', ATLAS_RESTORE_ENABLED: '1', ATLAS_SYSTEM_TENANT: A };
  const LIBRARY = { idFromName: n => n, get: name => ({ fetch: async r => {
    const o = objFor(name);
    let how = 'ok';
    if (name === 'registry' && new URL(r.url).pathname === '/api/library/registry/restore') { const op = JSON.parse(await r.clone().text()).op; how = faults.ledger(op); }
    if (how === 'before') throw new Error('the registry object did not answer');
    const res = await libraryRoutes(r, o.lib, { env: routeEnv, storage: o.storage, abort: () => o.storage.abort(), log: line => secLines.push(JSON.parse(line)) });
    if (how === 'after') throw new Error('the answer of the registry object was lost');
    return res;
  } }) };
  routeEnv.LIBRARY = LIBRARY;
  const interview = { idFromName: n => n, get: () => ({ fetch: async () => new Response('{"ok":true}', { headers: jsonH }) }) };
  const env = { ...routeEnv, IDENTITY_SOURCE: 'entra', ENTRA_TENANTS: A, ATLAS_ADMIN_ROLES: 'ATLAS.Admin', LIBRARY, INTERVIEW: interview };
  const ada = await session(env, { email: 'ada@example.test', custom: { tid: A, oid: OID1, roles: ['ATLAS.Admin'] } });
  const post = (path, body) => ada.go('/api/library/admin/restore' + path, { method: 'POST', body: JSON.stringify(body), headers: jsonH });
  const save = async t => assert.equal((await ada.go('/api/library', { method: 'POST', body: JSON.stringify(story(t)), headers: jsonH })).status, 201);
  await save('Kept one'); await save('Kept two');
  const g = objFor('global');
  g.storage.mark(Date.now() - HOUR);
  await save('Lost one'); await save('Lost two');
  const fromN = g.lib.chainStatus().n, fromHead = g.storage.sql.exec('SELECT head FROM audit_checkpoint WHERE id = 1').toArray()[0].head.slice(0, 32);
  const at = new Date(Date.now() - HOUR / 2).toISOString();
  const dry = await (await post('/dry-run', { at })).json();
  secLines.length = 0;
  await post('', { at, confirmBookmark: dry.bookmark, reason: REASON });
  const undo = secLines.find(l => l.reason === 'RESTORE_ARMED').undo;
  const rewound = () => g.storage.sql.exec("SELECT COUNT(*) AS n FROM audit WHERE action = 'chain rewound'").toArray()[0].n;
  const reconcile = async (over = {}) => { const r = await post('/reconcile', { reason: REASON, undo, from: { n: fromN, head: fromHead }, ...over }); return { status: r.status, code: (await r.json().catch(() => ({}))).code }; };
  return { g, faults, reconcile, rewound, fromN, fromHead, undo };
}

test('R2 counterexample: the registry claims the restore but its answer is lost; a retry must still record the rewind, once', async () => {
  const w = await restoredWorld();
  let first = true;
  w.faults.ledger = op => (op === 'claim' && first ? ((first = false), 'after') : 'ok');
  const lost = await w.reconcile();
  assert.equal(lost.status, 502, 'the lost answer is reported, nothing recorded yet');
  assert.equal(w.rewound(), 0);
  const retry = await w.reconcile();
  assert.equal(retry.status, 200, `the retry answered ${retry.status} ${retry.code}: the armed restore can never be recorded`);
  assert.equal(w.rewound(), 1);
  assert.deepEqual(await w.reconcile(), { status: 409, code: 'ALREADY_RECORDED' });
  assert.equal(w.rewound(), 1);
});

test('R2: the object dies after the claim and before the rewind row (the release is lost too); a retry records it once', async () => {
  const w = await restoredWorld();
  const realLog = w.g.lib.log.bind(w.g.lib);
  let dies = true;
  w.g.lib.log = (...a) => { if (dies && a[2] === 'chain rewound') { dies = false; throw new Error('the object died'); } return realLog(...a); };
  w.faults.ledger = op => (op === 'release' ? 'before' : 'ok');
  const died = await w.reconcile();
  assert.ok(died.status >= 500, String(died.status));
  assert.equal(w.rewound(), 0);
  w.faults.ledger = () => 'ok';
  assert.equal((await w.reconcile()).status, 200);
  assert.equal(w.rewound(), 1);
});

test('R1: five reconciles of one restore at the same moment write one rewind row', async () => {
  const w = await restoredWorld();
  const answers = await Promise.all(Array.from({ length: 5 }, () => w.reconcile()));
  assert.equal(answers.filter(a => a.status === 200).length, 1, JSON.stringify(answers));
  assert.ok(answers.every(a => a.status === 200 || (a.status === 409 && a.code === 'ALREADY_RECORDED')), JSON.stringify(answers));
  assert.equal(w.rewound(), 1);
});

test('R3: a wrong undo bookmark or position is refused, before and after the rewind is recorded', async () => {
  const w = await restoredWorld();
  assert.deepEqual(await w.reconcile({ undo: 'nope' }), { status: 409, code: 'RESTORE_MISMATCH' });
  assert.deepEqual(await w.reconcile({ from: { n: w.fromN + 1, head: w.fromHead } }), { status: 409, code: 'RESTORE_MISMATCH' });
  assert.equal((await w.reconcile()).status, 200);
  assert.equal((await w.reconcile({ undo: 'nope' })).status, 409);
  assert.equal(w.rewound(), 1);
});

// The model: waves of concurrent reconciles while ledger calls are lost before or after the registry acted; then the faults stop and one
// more reconcile runs. R1: never more than one rewind row. R2: after the faults stop, exactly one.
export async function reconcileRun(plan) {
  const w = await restoredWorld();
  let k = 0;
  w.faults.ledger = () => plan.ledger[k++ % plan.ledger.length];
  for (const n of plan.waves) {
    await Promise.all(Array.from({ length: n }, () => w.reconcile()));
    assert.ok(w.rewound() <= 1, `R1: ${w.rewound()} rewind rows`);
  }
  w.faults.ledger = () => 'ok';
  const last = await w.reconcile();
  assert.ok(last.status === 200 || last.code === 'ALREADY_RECORDED', `R2: after the faults stopped the reconcile answered ${last.status} ${last.code}`);
  assert.equal(w.rewound(), 1, 'R2: the armed restore is recorded exactly once');
}
test('property R1/R2: concurrent reconciles with ledger calls lost before or after the registry acted record the restore exactly once', async () => {
  await forAll('restore recorded once', r => ({ waves: r.array(rr => rr.int(1, 3), 1, 4), ledger: r.array(rr => rr.weighted([[3, 'ok'], [1, 'before'], [1, 'after']]), 1, 6) }),
    async plan => reconcileRun(plan), { seed: 0x2e5, runs: 40 });
});

// Replay every saved counterexample of this area (fixtures/swarm-seeds/once/restore-*.json).
test('replay seeds: every saved restore counterexample now holds', async () => {
  const dir = new URL('./fixtures/swarm-seeds/once/', import.meta.url);
  const files = readdirSync(dir).filter(x => /^restore-.*\.json$/.test(x));
  assert.ok(files.length >= 1);
  for (const f of files) await reconcileRun(JSON.parse(readFileSync(new URL(f, dir), 'utf8')).input);
});
