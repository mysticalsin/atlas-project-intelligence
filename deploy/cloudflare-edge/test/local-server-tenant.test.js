// The load-test target (dev/local-server.mjs) must be able to run the PRODUCTION library path. In the default local-synthetic mode no
// request carries a verified tenant, so Library falls back to the whole-library scan; with --tenant the Worker env is a tenant-enforced
// deployment and the local Access token carries sub "<tid>:<oid>", so handle() derives the tenant through the real verification path.
// Real child process, real sockets on loopback, a file-backed database seeded with 2,000 stories. The counters are rows handed back
// to the application (the ATL-113 meter read through /__loadgen/stats), never milliseconds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Library } from '../src/library.js';
import { memorySql } from './sqlite.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const T0 = '11111111-1111-4111-8111-111111111111', T1 = '11111111-1111-4111-8111-111111111112';
const STORIES = 2000, SALT = 'atlas-dev-audit-salt';
const REVIEW = JSON.stringify({ score: 90, client_value_clear: true, issues: [], recommendations: [], summary: 'Strong.' });
const REF = { title: 'Claims triage', stage: 'Production', sector: 'Insurance', consultant: { name: 'Alex', role: 'Data engineer' },
  client: { name: 'Zebracorp', location: 'Lyon', contact: 'Head of Claims' },
  details: { projectId: 'PRJ-1', country: 'France', start: '2024-03', end: '2024-11', teamSize: 6, teamRoles: ['Data engineer'], technologies: ['Python'], deliverables: ['Routing model'], serviceLines: ['Data & AI'], consultants: [], links: [] },
  answers: ['Zebracorp had claims bouncing between three teams, slowing payouts for customers across the region.', 'I designed and built the routing model and ran the pilot with two teams.',
    'We compared rules against a model, chose the model, and kept a manual fallback for edge cases.', 'Triage fell from 40 to 12 minutes per claim according to the operations dashboard.',
    'Operations dashboard export v3, before and after quarters.', 'Any insurer or service desk with manual routing and a measurable queue would benefit.'],
  validation: { manager: { name: 'Sam', email: 'manager@mantu.com' }, managerStaff: false } };

// A database of published stories, all in `tenant` ('' = the synthetic sandbox).
async function seed(file, tenant) {
  const raw = memorySql(file);
  const lib = new Library(raw, { auditKey: SALT, complete: async () => REVIEW });
  const owner = { email: 'owner0@mantu.com', role: 'user', tenant, tenantEnforced: !!tenant };
  const made = await lib.upsert(owner, { localId: 'seed', reference: REF });
  const base = raw.exec('SELECT * FROM refs WHERE id = ?', made.id).toArray()[0];
  const state = JSON.parse(base.state), data = JSON.parse(base.data);
  raw.transactionSync(() => {
    for (let i = 0; i < STORIES; i++) {
      raw.exec(`INSERT INTO refs (id, owner, local_id, title, status, revision, content_hash, practice, industry, country, manager_email, members, quality_score, created_at, updated_at, updated_by, next_review, merged_into, data, state, embedding, tenant)
        VALUES (?, ?, ?, ?, 'published', 1, ?, '', 'Insurance', 'France', '', ',', 80, '2026-01-01T00:00:00Z', ?, 'x', '2027-01-01T00:00:00Z', NULL, ?, ?, NULL, ?)`,
      'story' + i, `owner${i % 100}@mantu.com`, 'l' + i, 'Story ' + i, 'h' + i, new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
      JSON.stringify({ ...data, title: 'Story ' + i }), JSON.stringify({ ...state, tenant }), tenant);
    }
  });
  lib.reindexAll();
}

const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once('error', rej); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
async function start(db, extra) {
  const port = await freePort();
  const child = spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'dev/local-server.mjs'), '--port', String(port), '--db', db, '--keep-db', ...extra], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', d => { log += d; }); child.stderr.on('data', d => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { try { await fetch(base + '/__loadgen/stats'); return { base, child, log: () => log }; } catch { await new Promise(r => setTimeout(r, 100)); } }
  child.kill(); throw new Error('local-server did not start: ' + log);
}
const stop = s => new Promise(r => { s.child.once('exit', r); s.child.kill(); });
const stats = async (s, reset) => (await fetch(`${s.base}/__loadgen/stats${reset ? '?reset=1' : ''}`)).json();
const get = (s, p, headers = {}) => fetch(s.base + p, { headers: { Origin: s.base, 'x-atlas-dev-user': 'reader@mantu.com', ...headers } });
const count = b => b.refs?.length ?? b.stories?.length ?? b.items?.length ?? (Array.isArray(b) ? b.length : -1);

async function listCost(s, headers) {
  await get(s, '/api/bootstrap', headers); await get(s, '/api/library', headers); // warm: the first call pays one-off caches
  await stats(s, true);
  const r = await get(s, '/api/library', headers), body = await r.json();
  const st = await stats(s);
  return { status: r.status, body, rows: st.library.rows, statements: st.library.statements, mode: st.mode };
}

const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'atlas-local-tenant-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('tenant mode: the list reads a bounded number of rows, the synthetic default scans all 2,000', { timeout: 120000 }, async () => {
  const dbT = path.join(dir, 'tenant.sqlite'), dbS = path.join(dir, 'synthetic.sqlite');
  await seed(dbT, T0); await seed(dbS, '');
  const synthetic = await start(dbS, []);
  const tenant = await start(dbT, ['--tenant', T0]);
  try {
    const s = await listCost(synthetic), t = await listCost(tenant);
    console.log('list rows read at', STORIES, 'stories: synthetic', s.rows, 'statements', s.statements, '| tenant', t.rows, 'statements', t.statements);
    assert.deepEqual(s.mode, { tenantEnforced: false }); assert.deepEqual(t.mode, { tenantEnforced: true, tenants: 1 });
    assert.equal(s.status, 200); assert.equal(t.status, 200);
    assert.ok(s.rows >= STORIES, 'the synthetic default scans the whole library, rows=' + s.rows);
    assert.ok(t.rows <= 400, 'tenant mode must page, rows=' + t.rows);
    assert.ok(t.rows * 5 < s.rows);
    // The tenant is derived from the verified token, not taken from the request: a forged header names another tenant and changes nothing.
    const forged = await listCost(tenant, { 'x-atlas-tenant': T1, 'x-atlas-tenant-enforced': '0' });
    assert.equal(forged.status, 200); assert.ok(forged.rows <= 400);
    assert.equal(count(forged.body), count(t.body));
    // Without the dev identity header there is no token, and the verified-token gate refuses.
    const anon = await fetch(tenant.base + '/api/library', { headers: { Origin: tenant.base } });
    assert.equal(anon.status, 401);
  } finally { await stop(synthetic); await stop(tenant); }
});

test('--tenant must be a UUID, and --tenants spreads users over distinct tenants', { timeout: 60000 }, async () => {
  const bad = spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'dev/local-server.mjs'), '--port', String(await freePort()), '--tenant', 'not-a-tenant'], { cwd: ROOT, stdio: 'ignore' });
  const guard = setTimeout(() => bad.kill(), 10000); // a server that accepts the bad value would keep running: that is the failure
  const code = await new Promise(r => bad.once('exit', c => r(c)));
  clearTimeout(guard);
  assert.ok(code !== null && code !== 0, 'a non-UUID --tenant must stop the server with an error, exit=' + code);
  const s = await start(path.join(dir, 'spread.sqlite'), ['--tenant', T0, '--tenants', '3']);
  try {
    assert.deepEqual((await stats(s)).mode, { tenantEnforced: true, tenants: 3 });
    for (let i = 0; i < 12; i++) assert.equal((await get(s, '/api/bootstrap', { 'x-atlas-dev-user': `user-${i}@loadgen.test` })).status, 200);
  } finally { await stop(s); }
});
