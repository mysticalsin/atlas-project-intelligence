// ATL-101: checkpointed audit verification (policy approved by Tony, 2026-12-09; handoff/decisions/ATL-101-audit-checkpoint.md).
// Every write verifies the tail since the last checkpoint. The whole chain is verified by the nightly job, whose head is
// witnessed in the security log. Saves stop once tampering is detected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library as RealLibrary } from '../src/library.js';
import { contentCommit, rowHash, verifyChain, readCheckpoint } from '../src/audit-chain.js';
import { libraryRoutes } from '../src/library-routes.js';
import { memorySql } from './sqlite.js';

const KEY = 'checkpoint-key';
const TENANT = '11111111-1111-4111-8111-111111111111';
const OWNER = { email: 'owner@example.test', mail: 'owner@example.test', role: 'user', tenant: '', tenantEnforced: false };
const ADMIN = { email: 'admin@example.test', mail: 'admin@example.test', role: 'admin', tenant: '', tenantEnforced: false };
const REF = (title = 'Claims triage alias') => ({ title, stage: 'Production', sector: 'Insurance', consultant: { name: 'Alex', role: 'Data engineer' },
  client: { name: 'Zebracorp', location: 'Lyon', contact: 'Head of Claims' },
  details: { projectId: 'PRJ-1', country: 'France', start: '2024-03', end: '2024-11', teamSize: 6, teamRoles: ['Data engineer'], technologies: ['Python'], deliverables: ['Routing model'], serviceLines: ['Data & AI'], consultants: [], links: [] },
  answers: ['Zebracorp had claims bouncing between three teams, slowing payouts for customers across the region.', 'I designed and built the routing model and ran the pilot with two teams.',
    'We compared rules against a model, chose the model, and kept a manual fallback for edge cases.', 'Triage fell from 40 to 12 minutes per claim according to the operations dashboard.',
    'Operations dashboard export v3, before and after quarters.', 'Any insurer or service desk with manual routing and a measurable queue would benefit.'],
  validation: { manager: { name: 'Sam', email: 'manager@mantu.com' }, managerStaff: false } });

// A Library over a counting handle. `reads.audit` is the number of rows returned by statements on the audit table;
// `reads.walks` counts statements that scan the audit table without a key (COUNT or OFFSET over it).
function open(raw = memorySql(), { counting = true } = {}) {
  const reads = { audit: 0, walks: 0, statements: 0 };
  const sql = {
    exec: (q, ...p) => {
      const text = String(q);
      const out = raw.exec(q, ...p);
      if (!counting) return out;
      reads.statements++;
      if (/\bFROM\s+audit\b(?!_)/i.test(text) || /\bINTO\s+audit\b(?!_)/i.test(text)) {
        const rows = out.toArray();
        reads.audit += rows.length;
        if (/COUNT\s*\(/i.test(text) && !/WHERE\s+id\s*=/i.test(text) || /OFFSET/i.test(text)) reads.walks++;
        return { toArray: () => rows };
      }
      return out;
    },
    transactionSync: fn => raw.transactionSync(fn),
    statementTail: raw.statementTail,
  };
  let t = 0;
  const lib = new RealLibrary(sql, { now: () => new Date(Date.UTC(2026, 11, 9, 0, 0, t++)).toISOString(), auditKey: KEY });
  return { lib, raw, reads, reset: () => { reads.audit = 0; reads.walks = 0; reads.statements = 0; } };
}
// n keyed rows appended directly after the current tail (the way a long-lived database looks). No checkpoint is written.
function seed(raw, n) {
  const withTenant = raw.exec("SELECT name FROM pragma_table_info('audit')").toArray().some(r => r.name === 'tenant');
  const head = raw.exec('SELECT seq, hash FROM audit WHERE hash IS NOT NULL ORDER BY seq DESC LIMIT 1').toArray()[0];
  let prev = head.hash, seq = Number(head.seq);
  raw.transactionSync(() => {
    for (let i = 0; i < n; i++) {
      seq++;
      const id = 'seed' + (i % 5000), at = '2026-06-01T00:00:00Z';
      const row = { seq, id, actor: 'atlas', action: 'edit', at, detail: 'd' + i, tenant: '', prev_hash: prev };
      const commit = contentCommit(KEY, row, withTenant);
      const hash = rowHash(prev, { id, action: 'edit', at, commit });
      if (withTenant) raw.exec('INSERT INTO audit (seq, id, actor, action, at, detail, tenant, prev_hash, hash, "commit", tombstone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', seq, id, 'atlas', 'edit', at, row.detail, '', prev, hash, commit, '');
      else raw.exec('INSERT INTO audit (seq, id, actor, action, at, detail, prev_hash, hash, "commit", tombstone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', seq, id, 'atlas', 'edit', at, row.detail, prev, hash, commit, '');
      prev = hash;
    }
    // A database that grew without the checkpoint (an older build, or a restore): the next write rebuilds it from one full walk.
    try { raw.exec('DELETE FROM audit_checkpoint'); } catch { /* no checkpoint table yet */ }
  });
}
const maxSeq = raw => Number(raw.exec('SELECT MAX(seq) AS m FROM audit').toArray()[0].m);
const save = (lib, title = 'Claims triage alias', local = 'p1') => lib.upsert(OWNER, { localId: local, reference: REF(title) });
const cp = raw => raw.exec('SELECT * FROM audit_checkpoint WHERE id = 1').toArray()[0];
const refused = (promise, code) => assert.rejects(promise, err => err.status === 409 && (code === undefined || err.code === code), 'expected 409 ' + (code || ''));

test('(1) an audited upsert at 100,000 audit rows reads fewer than 10 audit rows and never scans the table', async () => {
  const { lib, raw, reads, reset } = open();
  seed(raw, 100000);
  await save(lib, 'first write after the seed (one-time bootstrap walk)');
  reset();
  await save(lib, 'second write', 'p2');
  assert.ok(reads.audit < 10, 'audit rows read by one upsert: ' + reads.audit);
  assert.equal(reads.walks, 0);
  const c = readCheckpoint(raw);
  assert.equal(c.seq, maxSeq(raw), 'the checkpoint moved to the new tail in the same write');
  assert.equal(c.n, 100000 + 1 + 2, 'chain-start, the seeded rows and one audit line for each of the two saves');
});

test('(1b) get reads a bounded number of audit rows at 100,000 audit rows', async () => {
  const { lib, raw, reads, reset } = open();
  const saved = await save(lib);
  seed(raw, 100000);
  await save(lib, 'bootstrap', 'p2');
  reset();
  const view = lib.get(OWNER, saved.id);
  assert.ok(reads.audit < 30, 'audit rows read by get: ' + reads.audit);
  assert.equal(reads.walks, 0);
  assert.ok(view.audit.length >= 1);
});

test('(2) an old row edited, the nightly verify run: the next write is 409 CHAIN_DAMAGED and the security log says where', async () => {
  const { lib, raw } = open(memorySql(), { counting: false });
  await save(lib);
  seed(raw, 60);
  await save(lib, 'bootstrap', 'p2');
  const events = [];
  const orig = console.log;
  console.log = line => { try { const j = JSON.parse(line); if (j.atlas_sec) events.push(j); } catch { /* not a security line */ } };
  try {
    raw.exec("UPDATE audit SET detail = 'quietly changed' WHERE seq = 5");
    await save(lib, 'still accepted before the nightly run', 'p3'); // the tail check does not look at seq 5: this is the documented window
    const res = await libraryRoutes(new Request('https://atlas.internal/api/library/verify-chain', { method: 'POST', body: '{}',
      headers: { 'x-atlas-user': 'atlas-cron', 'x-atlas-role': 'system', 'x-atlas-tenant': TENANT, 'x-atlas-tenant-enforced': '0' } }), lib, { env: { ATLAS_TENANT_ISOLATION: 'local-synthetic' } });
    const body = await res.json();
    assert.equal(body.verified, false);
    assert.equal(body.reason, 'COMMIT_MISMATCH');
    assert.equal(body.brokenSeq, 5, 'the route reports where');
  } finally { console.log = orig; }
  assert.ok(events.some(e => e.event === 'audit_chain_break' && e.reason === 'COMMIT_MISMATCH' && e.n === 5), JSON.stringify(events));
  assert.equal(readCheckpoint(raw).state, 'damaged');
  await refused(save(lib, 'after detection', 'p4'), 'CHAIN_DAMAGED');
  assert.equal(raw.exec("SELECT COUNT(*) AS n FROM refs WHERE title = 'after detection'").toArray()[0].n, 0, 'the refused write left nothing behind');
  assert.deepEqual(lib.chainStatus().damaged, { reason: 'COMMIT_MISMATCH', seq: 5 });
});

test('(2b) the nightly route emits a witness with the tenant hash, n and head only', async () => {
  const { lib } = open(memorySql(), { counting: false });
  await save(lib);
  const events = [];
  const orig = console.log;
  console.log = line => { try { const j = JSON.parse(line); if (j.atlas_sec) events.push(j); } catch { /* not a security line */ } };
  try {
    await libraryRoutes(new Request('https://atlas.internal/api/library/verify-chain', { method: 'POST', body: '{}',
      headers: { 'x-atlas-user': 'atlas-cron', 'x-atlas-role': 'system', 'x-atlas-tenant': TENANT, 'x-atlas-tenant-enforced': '0' } }), lib, { env: { ATLAS_TENANT_ISOLATION: 'local-synthetic' } });
  } finally { console.log = orig; }
  const w = events.filter(e => e.event === 'audit_chain_witness');
  assert.ok(w.length >= 1, JSON.stringify(events));
  const last = w.at(-1);
  assert.match(last.tenant, /^[0-9a-f]{16}$/);
  assert.notEqual(last.tenant, TENANT.slice(0, 16), 'a hash, not the tenant id');
  assert.match(last.head, /^[0-9a-f]{32}$/);
  assert.ok(Number.isInteger(last.n) && last.n >= 2);
  assert.deepEqual(Object.keys(last).sort(), ['atlas_sec', 'event', 'head', 'n', 'reason', 'tenant', 'ts', 'v'].sort());
});

test('(3) the newest row edited: the next write is refused without waiting for the nightly job', async () => {
  const { lib, raw } = open(memorySql(), { counting: false });
  await save(lib);
  await save(lib, 'second', 'p2');
  raw.exec("UPDATE audit SET detail = 'tail edited' WHERE seq = (SELECT MAX(seq) FROM audit)");
  await refused(save(lib, 'third', 'p3'));
});

test('(3b) the newest row replaced by a forged hash is refused', async () => {
  const { lib, raw } = open(memorySql(), { counting: false });
  await save(lib);
  raw.exec("UPDATE audit SET hash = '" + '0'.repeat(64) + "' WHERE seq = (SELECT MAX(seq) FROM audit)");
  await refused(save(lib, 'second', 'p2'));
});

test('(4) the tail row deleted: the next write is 409 TRUNCATED', async () => {
  const { lib, raw } = open(memorySql(), { counting: false });
  await save(lib);
  await save(lib, 'second', 'p2');
  raw.exec('DELETE FROM audit WHERE seq = (SELECT MAX(seq) FROM audit)');
  await refused(save(lib, 'third', 'p3'), 'TRUNCATED');
});

test('(4b) several tail rows deleted and the chain padded with new rows is refused', async () => {
  const { lib, raw } = open(memorySql(), { counting: false });
  await save(lib);
  await save(lib, 'second', 'p2');
  const before = maxSeq(raw);
  raw.exec('DELETE FROM audit WHERE seq > ?', before - 2);
  seed(raw, 3); // a valid-looking extension from the shortened chain, written without the checkpoint
  await refused(save(lib, 'third', 'p3'));
});

test('(5) a checkpoint rolled back, rolled forward or edited is refused at the next write', async () => {
  const build = async () => { const t = open(memorySql(), { counting: false }); await save(t.lib); await save(t.lib, 'second', 'p2'); return t; };
  let t = await build();
  const old = cp(t.raw);
  await save(t.lib, 'third', 'p3');
  t.raw.exec('UPDATE audit_checkpoint SET seq = ?, n = ?, head = ?, verified_through = ?, at = ?, mac = ? WHERE id = 1', old.seq, old.n, old.head, old.verified_through, old.at, old.mac);
  await refused(save(t.lib, 'rolled back', 'p4'));
  t = await build();
  t.raw.exec('UPDATE audit_checkpoint SET seq = seq + 5 WHERE id = 1');
  await refused(save(t.lib, 'rolled forward', 'p4'));
  for (const edit of ["n = n - 1", "head = '" + 'a'.repeat(64) + "'", 'verified_through = verified_through + 1', "at = '2020-01-01T00:00:00Z'", "mac = '" + 'b'.repeat(64) + "'", "reason = 'edited'", "state = 'damaged'"]) {
    t = await build();
    t.raw.exec('UPDATE audit_checkpoint SET ' + edit + ' WHERE id = 1');
    await refused(save(t.lib, 'edited ' + edit, 'p4'));
  }
});

test('(5b) a deleted checkpoint is rebuilt only from a full walk: with a tampered old row the write is still refused', async () => {
  let t = open(memorySql(), { counting: false });
  await save(t.lib);
  await save(t.lib, 'second', 'p2');
  t.raw.exec('DELETE FROM audit_checkpoint');
  await save(t.lib, 'third', 'p3'); // clean chain: rebuilt and accepted
  assert.equal(cp(t.raw).seq, maxSeq(t.raw));
  t = open(memorySql(), { counting: false });
  await save(t.lib);
  await save(t.lib, 'second', 'p2');
  t.raw.exec('DELETE FROM audit_checkpoint');
  t.raw.exec("UPDATE audit SET detail = 'tampered' WHERE seq = 2");
  await refused(save(t.lib, 'third', 'p3'));
});

test('(5c) a moved audit_anchor is refused (it must agree with the checkpoint)', async () => {
  const t = open(memorySql(), { counting: false });
  await save(t.lib);
  await save(t.lib, 'second', 'p2');
  t.raw.exec("UPDATE audit_anchor SET head = '" + 'c'.repeat(64) + "' WHERE id = 1");
  await refused(save(t.lib, 'third', 'p3'));
});

test('(5d) a chain-start mismatch (the first keyed row relinked) is refused at the next write, and the nightly run marks the chain damaged', async () => {
  const t = open(memorySql(), { counting: false });
  await save(t.lib);
  t.raw.exec("UPDATE audit SET prev_hash = '" + 'd'.repeat(64) + "' WHERE seq = (SELECT MIN(seq) FROM audit WHERE \"commit\" IS NOT NULL)");
  await refused(save(t.lib, 'next write', 'p2'), 'TAMPERED');
  assert.equal(t.lib.dailyChain().ok, false);
  await refused(save(t.lib, 'after', 'p3'), 'CHAIN_DAMAGED');
});

test('(5d2) a signed row planted before the chain-start is refused at the next write', async () => {
  const t = open(memorySql(), { counting: false });
  await save(t.lib);
  t.raw.exec("INSERT INTO audit (seq, id, actor, action, at, detail, prev_hash, hash, \"commit\", tombstone) VALUES (0, 'audit', 'x', 'note', 'x', 'x', '" + '1'.repeat(64) + "', '" + '2'.repeat(64) + "', '" + '3'.repeat(64) + "', '')");
  await refused(save(t.lib, 'next write', 'p2'), 'TAMPERED');
});

test('(5e) a chain-start deleted or a keyed table emptied is refused at the next write', async () => {
  const t = open(memorySql(), { counting: false });
  await save(t.lib);
  t.raw.exec("DELETE FROM audit WHERE action = 'chain-start'");
  await refused(save(t.lib, 'after', 'p3'));
});

test('(6) a restart (a new Library over the same database) keeps the checkpoint and does not walk the chain', async () => {
  const raw = memorySql();
  const a = open(raw);
  await save(a.lib);
  seed(raw, 5000);
  await save(a.lib, 'bootstrap', 'p2');
  const before = cp(raw);
  const b = open(raw);
  b.reset();
  await save(b.lib, 'after the restart', 'p3');
  assert.ok(b.reads.audit < 10, 'audit rows read after a restart: ' + b.reads.audit);
  const after = cp(raw);
  assert.ok(after.seq > before.seq && after.n > before.n);
  assert.equal(verifyChain(raw, KEY).head, after.head);
});

test('(7) an erasure rewrite keeps the checkpoint consistent, including a rewritten checkpoint row', async () => {
  const { lib, raw } = open(memorySql(), { counting: false });
  await save(lib);
  await save(lib, 'second', 'p2');
  const tip = maxSeq(raw);
  const before = cp(raw);
  const res = lib.rewriteAudit('erased:0123456789ab', [tip, tip - 1, 2]);
  assert.equal(res.refused, undefined);
  assert.ok(res.changed >= 1);
  const after = cp(raw);
  assert.ok(after.seq >= before.seq);
  assert.equal(verifyChain(raw, KEY).ok, true);
  await save(lib, 'third', 'p3');
  assert.equal(lib.dailyChain().ok, true);
  assert.equal(readCheckpoint(raw).state, '');
  assert.equal(cp(raw).verified_through, maxSeq(raw));
});

test('(8) the nightly verify is resumable: slices of N rows, a stored cursor, completion sets verified_through', async () => {
  const raw = memorySql();
  const a = open(raw, { counting: false });
  await save(a.lib);
  seed(raw, 95);
  await save(a.lib, 'bootstrap', 'p2');
  const total = maxSeq(raw);
  const first = a.lib.dailyChain({ slice: 40, maxSlices: 1 });
  assert.equal(first.done, false);
  assert.equal(first.ok, true);
  assert.equal(first.checked, 40);
  assert.equal(first.witnesses.length, 1);
  const mid = cp(raw);
  assert.ok(mid.scan_after != null && mid.verified_through < total, 'a cursor is stored and verified_through has not moved');
  const b = open(raw, { counting: false }); // a restart between slices
  const rest = b.lib.dailyChain({ slice: 40, maxSlices: 10 });
  assert.equal(rest.done, true);
  assert.equal(rest.ok, true);
  assert.equal(rest.checked, total);
  assert.equal(rest.witnesses.length, 2);
  const end = cp(raw);
  assert.equal(end.verified_through, total);
  assert.equal(end.scan_after, null);
});

test('(8b) rows appended between nightly slices are covered by the same run, and a row edited ahead of the cursor is found', async () => {
  const raw = memorySql();
  const a = open(raw, { counting: false });
  await save(a.lib);
  seed(raw, 80);
  await save(a.lib, 'bootstrap', 'p2');
  a.lib.dailyChain({ slice: 30, maxSlices: 1 });
  await save(a.lib, 'between slices', 'p3');
  raw.exec("UPDATE audit SET detail = 'edited ahead of the cursor' WHERE seq = 70");
  const rest = a.lib.dailyChain({ slice: 30, maxSlices: 10 });
  assert.equal(rest.ok, false);
  assert.equal(rest.brokenSeq, 70);
  await refused(save(a.lib, 'after', 'p4'), 'CHAIN_DAMAGED');
});

test('(9) audit lines: verified up to verified_through and at the checkpoint, pending verification in between, verified after the nightly run', async () => {
  const { lib, raw } = open(memorySql(), { counting: false });
  const saved = await save(lib);
  lib.withdraw(OWNER, saved.id, { note: 'pause' });
  await save(lib, 'second', 'p2');
  const view = () => lib.get(OWNER, saved.id).audit;
  const first = view();
  assert.ok(first.length >= 2);
  assert.equal(first.some(l => l.unverified === true), false, 'pending is not the same as unverified');
  assert.ok(first.some(l => l.pending === true), JSON.stringify(first));
  assert.equal(lib.dailyChain().ok, true);
  const after = view();
  assert.equal(after.some(l => l.pending === true || l.unverified === true), false);
  raw.exec('DELETE FROM audit WHERE seq = (SELECT MAX(seq) FROM audit)');
  assert.equal(view().every(l => l.unverified === true), true, 'a broken chain shows every line unverified');
});

test('(10) a clean full nightly pass after damage reports acknowledgement required and does not clear it (ATL-105: sticky)', async () => {
  const { lib, raw } = open(memorySql(), { counting: false });
  await save(lib);
  await save(lib, 'second', 'p2');
  const original = raw.exec('SELECT detail FROM audit WHERE seq = 2').toArray()[0].detail;
  raw.exec("UPDATE audit SET detail = 'changed' WHERE seq = 2");
  assert.equal(lib.dailyChain().ok, false);
  await refused(save(lib, 'blocked', 'p3'), 'CHAIN_DAMAGED');
  raw.exec('UPDATE audit SET detail = ? WHERE seq = 2', original);
  const clean = lib.dailyChain();
  assert.equal(clean.ok, true);
  assert.equal(clean.reason, 'CHAIN_CLEAN_ACK_REQUIRED');
  await refused(save(lib, 'still blocked', 'p3'), 'CHAIN_DAMAGED'); // was: 'allowed again'. Only an admin acknowledgement clears it (test/maintenance-chain.test.js)
});
