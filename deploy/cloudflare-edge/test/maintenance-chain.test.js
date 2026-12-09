// ATL-105: chain damage is sticky. A clean full pass after damage reports "verifies clean; acknowledgement required" and
// writes stay refused (409 CHAIN_DAMAGED) until an admin acknowledges with a reason (POST /api/library/admin/chain/acknowledge).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library } from '../src/library.js';
import { readCheckpoint } from '../src/audit-chain.js';
import { libraryRoutes } from '../src/library-routes.js';
import { memorySql } from './sqlite.js';

const KEY = 'sticky-key';
const OWNER = { email: 'owner@example.test', mail: 'owner@example.test', role: 'user', tenant: '', tenantEnforced: false };
const REF = (title = 'Claims triage alias') => ({ title, stage: 'Production', sector: 'Insurance', consultant: { name: 'Alex', role: 'Data engineer' },
  client: { name: 'Zebracorp', location: 'Lyon', contact: 'Head of Claims' },
  details: { projectId: 'PRJ-1', country: 'France', start: '2024-03', end: '2024-11', teamSize: 6, teamRoles: ['Data engineer'], technologies: ['Python'], deliverables: ['Routing model'], serviceLines: ['Data & AI'], consultants: [], links: [] },
  answers: ['Zebracorp had claims bouncing between three teams, slowing payouts for customers across the region.', 'I designed and built the routing model and ran the pilot with two teams.',
    'We compared rules against a model, chose the model, and kept a manual fallback for edge cases.', 'Triage fell from 40 to 12 minutes per claim according to the operations dashboard.',
    'Operations dashboard export v3, before and after quarters.', 'Any insurer or service desk with manual routing and a measurable queue would benefit.'],
  validation: { manager: { name: 'Sam', email: 'manager@mantu.com' }, managerStaff: false } });
function open() {
  const raw = memorySql();
  let t = 0;
  const lib = new Library(raw, { now: () => new Date(Date.UTC(2026, 11, 9, 0, 0, t++)).toISOString(), auditKey: KEY });
  return { lib, raw };
}
const save = (lib, title, local) => lib.upsert(OWNER, { localId: local, reference: REF(title) });
const refused = (p, code) => assert.rejects(p, err => err.status === 409 && err.code === code);
const hdr = role => ({ 'x-atlas-user': role === 'admin' ? 'admin@example.test' : 'user@example.test', 'x-atlas-role': role, 'x-atlas-tenant': '', 'x-atlas-tenant-enforced': '0', 'Content-Type': 'application/json' });
const call = (lib, role, body, events) => {
  const orig = console.log;
  console.log = line => { try { const j = JSON.parse(line); if (j.atlas_sec) events?.push(j); } catch { /* not a security line */ } };
  return libraryRoutes(new Request('https://atlas.internal/api/library/admin/chain/acknowledge', { method: 'POST', body: JSON.stringify(body), headers: hdr(role) }), lib, { env: { ATLAS_TENANT_ISOLATION: 'local-synthetic' } })
    .finally(() => { console.log = orig; });
};
async function damaged() {
  const { lib, raw } = open();
  await save(lib, 'one', 'p1'); await save(lib, 'two', 'p2');
  const original = raw.exec('SELECT detail FROM audit WHERE seq = 2').toArray()[0].detail;
  raw.exec("UPDATE audit SET detail = 'changed' WHERE seq = 2");
  assert.equal(lib.dailyChain().ok, false);
  await refused(save(lib, 'blocked', 'p3'), 'CHAIN_DAMAGED');
  return { lib, raw, original };
}

test('a clean full pass after damage reports acknowledgement required and keeps writes refused', async () => {
  const { lib, raw, original } = await damaged();
  raw.exec('UPDATE audit SET detail = ? WHERE seq = 2', original);
  const r = lib.dailyChain();
  assert.equal(r.ok, true);
  assert.equal(r.reason, 'CHAIN_CLEAN_ACK_REQUIRED');
  assert.equal(r.ackRequired, true);
  assert.notEqual(readCheckpoint(raw).state, '', 'the damaged flag is still set');
  await refused(save(lib, 'still blocked', 'p3'), 'CHAIN_DAMAGED');
  assert.equal(lib.chainStatus().state, 'damaged');
  assert.equal(lib.chainStatus().ack, 'required');
});

test('a second damage after a clean pass goes back to not verified', async () => {
  const { lib, raw, original } = await damaged();
  raw.exec('UPDATE audit SET detail = ? WHERE seq = 2', original);
  lib.dailyChain();
  raw.exec("UPDATE audit SET detail = 'again' WHERE seq = 1");
  assert.equal(lib.dailyChain().ok, false);
  assert.equal(lib.chainStatus().ack, 'not_verified');
});

test('acknowledge: non-admin is 403, a missing reason is 400, an acknowledgement before a clean pass is 409', async () => {
  const { lib, raw, original } = await damaged();
  assert.equal((await call(lib, 'user', { reason: 'restored from backup' })).status, 403);
  assert.equal((await call(lib, 'admin', {})).status, 400);
  assert.equal((await call(lib, 'admin', { reason: '   ' })).status, 400);
  const early = await call(lib, 'admin', { reason: 'restored from backup' });
  assert.equal(early.status, 409);
  assert.equal((await early.json()).code, 'ACK_NOT_VERIFIED');
  await refused(save(lib, 'blocked', 'p3'), 'CHAIN_DAMAGED');
  raw.exec('UPDATE audit SET detail = ? WHERE seq = 2', original);
  lib.dailyChain();
  assert.equal((await call(lib, 'user', { reason: 'restored from backup' })).status, 403);
  await refused(save(lib, 'still blocked', 'p3'), 'CHAIN_DAMAGED');
});

test('acknowledge after a clean pass: writes resume, one audit event, one numbers-only security line', async () => {
  const { lib, raw, original } = await damaged();
  raw.exec('UPDATE audit SET detail = ? WHERE seq = 2', original);
  lib.dailyChain();
  const events = [];
  const res = await call(lib, 'admin', { reason: 'Restored the row from the nightly backup, ticket 4412' }, events);
  assert.equal(res.status, 200, JSON.stringify(events));
  const body = await res.json();
  assert.equal(body.acknowledged, true);
  assert.equal(readCheckpoint(raw).state, '');
  await save(lib, 'allowed again', 'p3');
  const line = raw.exec("SELECT actor, detail FROM audit WHERE action = 'chain acknowledged'").toArray();
  assert.equal(line.length, 1);
  assert.equal(line[0].actor, 'admin@example.test');
  assert.match(line[0].detail, /Restored the row/);
  const sec = events.filter(e => e.reason === 'CHAIN_ACKNOWLEDGED');
  assert.equal(sec.length, 1, JSON.stringify(events));
  assert.deepEqual(Object.keys(sec[0]).sort(), ['atlas_sec', 'event', 'head', 'n', 'reason', 'ts', 'v'].sort());
  assert.doesNotMatch(JSON.stringify(sec[0]), /Restored|admin@|4412/);
  assert.equal(lib.dailyChain().ok, true);
  assert.equal(lib.chainStatus().state, 'ok');
  const again = await call(lib, 'admin', { reason: 'second try' }); // a healthy chain has nothing to acknowledge
  assert.equal(again.status, 409);
});
