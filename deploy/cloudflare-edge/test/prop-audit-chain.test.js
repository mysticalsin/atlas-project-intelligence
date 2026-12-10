// Property tests (seeded, no dependency) for the audit hash chain (B1, ATL-77 b3ee402): after any random interleaving of appends (with and
// without the trusted tip), full verifies and incremental extends, the chain verifies; editing the detail of any one row makes it fail.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendAudit, verifyChain, extendVerified, ensureChain } from '../src/audit-chain.js';
import { memorySql } from './sqlite.js';
import { forAll } from './prop.js';

const COLS = 'seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, actor TEXT, action TEXT, at TEXT, detail TEXT';
const ACTIONS = ['saved', 'approved', 'viewed', 'withdrawn', 'expired', 'review', 'edited-title'];
// The node:sqlite stand-in reads a text back only up to a NUL, so a NUL cannot round-trip in this harness (removed from details below).
const rowOf =(r, i, tenant) => ({ id: 'e' + i + '-' + r.string('abcdef0123456789', 4, 8), actor: 'user' + r.int(0, 9) + '@example.test', action: r.pick(ACTIONS),
  at: '2026-12-0' + r.int(1, 9) + 'T' + String(r.int(0, 23)).padStart(2, '0') + ':00:00Z', detail: r.weighted([[1, () => ''], [3, () => r.unicode(0, 60).replaceAll('\u0000', '')], [2, () => 'detail ' + r.int(0, 1e6)]])(),
  ...(tenant ? { tenant: r.pick(['', 'mantu', 'acme', 'Ünï']) } : {}) });

function plan(r) {
  const tenant = r.bool(0.4), key = r.pick(['', 'k', 'log-salt-' + r.string('abc', 3, 6)]);
  const ops = r.array(rr => rr.weighted([[6, () => 'append'], [3, () => 'append-tip'], [2, () => 'verify'], [2, () => 'extend']])(), 1, 25);
  return { tenant, key, ops, rows: ops.map((_, i) => rowOf(r, i, tenant)), pick: r.next() };
}
function build({ tenant, key, ops, rows }) {
  const sql = memorySql(); sql.exec(`CREATE TABLE audit (${COLS}${tenant ? ', tenant TEXT' : ''})`);
  ensureChain(sql, key);
  let base = verifyChain(sql, key), tip = { seq: base.verifiedSeqs.at(-1), hash: base.head };
  ops.forEach((op, i) => {
    if (op === 'append') appendAudit(sql, rows[i], key);
    else if (op === 'append-tip') {
      const full = verifyChain(sql, key); tip = { seq: full.verifiedSeqs.at(-1), hash: full.head };
      appendAudit(sql, rows[i], key, '', tip);
      appendAudit(sql, { ...rows[i], id: rows[i].id + 'b' }, key, '', tip); // the tip moves with each append
      const ext = extendVerified(sql, key, full);
      assert.equal(ext.ok, true, 'extendVerified after tip appends: ' + JSON.stringify({ ok: ext.ok, reason: ext.reason }));
    } else if (op === 'verify') { const v = verifyChain(sql, key); assert.equal(v.ok, true, 'verify mid-way: ' + v.reason); base = v; }
    else { const v = extendVerified(sql, key, base); assert.equal(v.ok, true, 'extend mid-way: ' + v.reason); base = v; }
  });
  return sql;
}

test('property: the chain verifies after any random interleaving of appends, verifies and extends', async () => {
  await forAll('chain verifies', plan, p => {
    const sql = build(p), v = verifyChain(sql, p.key), n = Number(sql.exec('SELECT COUNT(*) AS n FROM audit').toArray()[0].n);
    assert.equal(v.ok, true, 'reason ' + v.reason);
    assert.equal(v.checked, n, 'every row is checked (chain-start plus the appends)');
    assert.equal(v.head, sql.exec('SELECT hash FROM audit ORDER BY seq DESC LIMIT 1').toArray()[0].hash);
    assert.equal(verifyChain(sql, p.key + 'x').ok, false, 'another key must not verify');
  }, { seed: 7701, runs: 200 });
});

test('property: editing the detail of any one row (the chain-start included) makes verification fail', async () => {
  await forAll('tamper detail', plan, (p, r) => {
    const sql = build(p), rows = sql.exec('SELECT seq, detail FROM audit ORDER BY seq').toArray(), victim = rows[Math.floor(p.pick * rows.length)];
    const next = r.pick([() => String(victim.detail ?? '') + 'x', () => 'tampered ' + r.int(0, 1e9), () => r.unicode(1, 20)])();
    if (next === String(victim.detail ?? '')) return; // the same text is not a change
    sql.exec('UPDATE audit SET detail = ? WHERE seq = ?', next, victim.seq);
    const v = verifyChain(sql, p.key);
    assert.equal(v.ok, false, 'tampering seq ' + victim.seq + ' was not detected');
    assert.equal(v.brokenSeq, victim.seq, 'reported at the edited row');
    assert.equal(v.reason, 'COMMIT_MISMATCH');
    // and appending to a tampered chain is refused
    assert.throws(() => appendAudit(sql, rowOf(r, 99, p.tenant), p.key), e => e.status === 409);
  }, { seed: 7702, runs: 200 });
});

test('property: editing actor, action, at or id of any one row also fails verification', async () => {
  await forAll('tamper other columns', plan, (p, r) => {
    const sql = build(p), rows = sql.exec('SELECT seq FROM audit ORDER BY seq').toArray(), victim = rows[Math.floor(p.pick * rows.length)], col = r.pick(['actor', 'action', 'at', 'id']);
    sql.exec(`UPDATE audit SET ${col} = ${col} || ? WHERE seq = ?`, 'z', victim.seq);
    assert.equal(verifyChain(sql, p.key).ok, false, col + ' of seq ' + victim.seq + ' edited without detection');
  }, { seed: 7703, runs: 150 });
});
