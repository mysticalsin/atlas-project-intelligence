// ATL-108: the global to tenant migration, on a fixture database with two tenants (stories with revisions, audit rows, profiles, invitations, consent
// receipts, a Vectorize outbox and a row in every other tenant-scoped table). Real Library objects behind a fake Durable Object namespace; no Cloudflare resource.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Library, sqlOf } from './hold.js';
import { libraryRoutes } from '../src/library-routes.js';
import * as maintenance from '../src/maintenance.js';
import { PLAN, NOT_COPIED, IMPORT_SQL } from '../src/migration-plan.js';
import { ensureTables, importRows, restartRun, listRuns } from '../src/tenant-migration.js';
import { hmacHex } from '../src/audit-chain.js';
import { namespaceFor } from '../src/vectors.js';
import { libraryNames, scanNames } from '../src/scrub.js';
import { memorySql } from './sqlite.js';
import { handle } from '../src/app.js';
import { ENV, ORIGIN, ns, session } from './security-harness.js';

const A = 'abcdefab-cdef-4abc-8def-0123456789ab', B = 'bbbbbbbb-cccc-4ddd-8eee-ffff00001111';
const KEY = 'migration-test-key', STAMP = '2026-12-09T08:00:00.000Z';
const routeEnv = { ORIGIN: 'https://atlas.test', CSRF_SECRET: 's', LOG_SALT: KEY };
const admin = (tenant = A) => ({ email: 'admin@mantu.test', role: 'admin', tenant, tenantEnforced: true });
const ref = title => ({ title, stage: 'Production', sector: 'Insurance', consultant: { name: 'Lee Chen', role: 'Data engineer' }, client: { name: 'Zebracorp', location: 'Lyon', contact: '' },
  details: { projectId: '', country: 'France', consultants: [], technologies: ['Python'], deliverables: [], serviceLines: ['Data & AI'], teamRoles: [], links: [] },
  answers: [`Story ${title}: routing work for claims.`, '', '', '', '', ''], sources: [], report: null, validation: { manager: { name: '', email: '' }, managerStaff: true } });

// ---- the fixture ----
const INTS = new Set(['revision', 'topic', 'idx', 'confirmed_revision', 'restricted', 'object_scoring', 'object_matching', 'object_memory', 'granted', 'latency_ms', 'tokens_in', 'tokens_out',
  'config_version', 'sandbox', 'duration_s', 'p50_gap_ms', 'p95_gap_ms', 'p50_first_audio_ms', 'rows', 'rejected', 'version', 'base_version', 'quality_score']);
const SKIP = new Set(['migration_subjects', 'refs', 'revisions', 'interaction_versions', 'interaction_active']);
const pseudonym = subject => hmacHex(KEY, subject).slice(0, 32);
function rowFor(e, tid, i, ctx) {
  const tag = tid.slice(0, 4) + i, row = {};
  for (const c of e.cols) row[c] = c === e.by && e.kind === 'col' ? tid : INTS.has(c) ? i + 1 : `${e.table}.${c}.${tag}`;
  if (e.table === 'profiles') row.subject = `${tid}:oid-${i}`;
  if (e.table === 'privacy_flags') row.subject = `${tid}:oid-${i}`;
  if (e.table === 'consent_receipts') { row.subject = pseudonym(`${tid}:oid-${i}`); row.granted = 1; row.purpose = 'memory'; }
  if (e.kind === 'parent') row[e.by] = ctx[e.parent[0]][tid];
  if (e.table === 'interaction_drafts') row.base_version = tid === A ? 1 : 3;
  if (e.table === 'profile_collapsed') row.id = (tid === A ? 100 : 200) + i;
  return row;
}
async function fixture() {
  const libs = new Map(), calls = [], hooks = { before: null };
  const libFor = name => { if (!libs.has(name)) libs.set(name, new Library(memorySql(), { auditKey: KEY })); return libs.get(name); };
  const global = libFor('global');
  const LIBRARY = { idFromName: n => n, get: name => ({ fetch: async r => { calls.push({ name, path: new URL(r.url).pathname }); if (hooks.before) await hooks.before(name, r); return libraryRoutes(r, libFor(name), { env: routeEnv }); } }) };
  ensureTables(global);
  const ctx = { refs: {}, bids: {} };
  for (const [tid, n] of [[A, 3], [B, 2]]) {
    const owner = { email: `owner@${tid.slice(0, 4)}.test`, role: 'user', tenant: tid, tenantEnforced: true };
    for (let s = 0; s < n; s++) { const saved = await global.upsert(owner, { localId: 'story-' + s, reference: ref(`Story ${tid.slice(0, 4)} ${s}`) }); if (s === 0) ctx.refs[tid] = saved.id; }
    await global.upsert(owner, { localId: 'story-0', reference: ref(`Story ${tid.slice(0, 4)} 0 revised`) }); // a second revision
  }
  const db = sqlOf(global);
  for (const [tid, n] of [[A, 3], [B, 2]]) for (const e of PLAN) {
    if (SKIP.has(e.table)) continue;
    if (e.table === 'bid_references') ctx.bids[tid] = `bids.id.${tid.slice(0, 4)}0`;
    for (let i = 0; i < n; i++) db.exec(`INSERT OR REPLACE INTO ${e.table} (${e.cols.join(', ')}) VALUES (${e.cols.map(() => '?').join(', ')})`, ...e.cols.map(c => rowFor(e, tid, i, { refs: ctx.refs, bids: { [A]: `bids.id.${A.slice(0, 4)}0`, [B]: `bids.id.${B.slice(0, 4)}0` } })[c]));
  }
  db.exec("INSERT INTO invitations (id, email, project_id, title, reason, slot, reference_id, status, created_at, source, tenant) VALUES ('inv-blank', 'x@y.test', 'p', 't', 'r', '', '', 'open', ?, 's', '')", STAMP); // blank tenant: stays
  db.exec("INSERT INTO consent_receipts (id, subject, purpose, granted, at, channel) VALUES ('orphan', 'deadbeef', 'memory', 1, ?, 'api')", STAMP); // belongs to no profile
  for (const v of [1, 2, 3]) db.exec("INSERT INTO interaction_versions (version, data, hash, base_version, author, note, eval, created_at) VALUES (?, '{}', ?, 1, 'x', 'n', '', ?)", v, 'h' + v, STAMP);
  db.exec("INSERT OR REPLACE INTO interaction_active (id, version, set_by, set_at, reason) VALUES (1, 2, 'x', ?, 'r')", STAMP);
  db.exec("INSERT INTO vector_outbox (id, tenant, op, attempts, next_at, dead, enqueued_at) VALUES (?, ?, 'upsert', 0, ?, 0, ?)", ctx.refs[A], A, STAMP, STAMP);
  const env = { LIBRARY, ORIGIN: routeEnv.ORIGIN, CSRF_SECRET: 's', LOG_SALT: KEY, ATLAS_MAINT_ROWS: '50' };
  return { libs, libFor, global, LIBRARY, env, calls, hooks, ctx, db };
}
const adminRequest = (path, body, tenant = A, method = 'POST') => new Request('https://atlas.internal/api/library/admin/migration' + path, { method, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  headers: { 'content-type': 'application/json', 'x-atlas-user': 'admin@mantu.test', 'x-atlas-role': 'admin', 'x-atlas-tenant': tenant, 'x-atlas-tenant-enforced': '1' } });
const drive = (w, tid = A) => maintenance.drain(w.global, admin(tid), { env: w.env, names: ['tenant-migration'] });
async function migrate(w, tid = A) {
  const res = await libraryRoutes(adminRequest('/start', { tenant: tid }, tid), w.global, { env: routeEnv });
  assert.equal(res.status, 200, await res.clone().text());
  const out = await drive(w, tid);
  assert.deepEqual(out.errors, []);
  return (await (await libraryRoutes(adminRequest('/' + tid, null, tid, 'GET'), w.global, { env: routeEnv })).json());
}
const count = (lib, table, where = '1 = 1') => Number(lib.rows(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)[0].n);

// ---- the plan covers the schema ----
test('every table of the live schema is either copied (with exactly its columns) or listed as not copied with a reason', async () => {
  const w = await fixture(), lib = w.global;
  const tables = lib.rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map(r => r.name);
  const planned = new Set(PLAN.map(e => e.table));
  const loose = tables.filter(t => !planned.has(t) && !Object.hasOwn(NOT_COPIED, t));
  assert.deepEqual(loose, [], 'a table with no migration decision');
  for (const e of PLAN) assert.deepEqual(lib.rows(`SELECT name FROM pragma_table_info('${e.table}')`).map(r => r.name).sort(), [...e.cols].sort(), e.table + ' columns');
  for (const [t, why] of Object.entries(NOT_COPIED)) assert.ok(why.length > 20, t + ' has a reason');
  for (const e of PLAN) assert.ok(IMPORT_SQL[e.table].split('?').length - 1 === e.cols.length && e.cols.length <= 30, 'a fixed arity statement for ' + e.table);
});

// ---- copy, verify, chains ----
test('copy then verify: counts and content hashes equal for every table, derived index rebuilt, both chains verify', async () => {
  const w = await fixture(), r = await migrate(w, A);
  assert.equal(r.phase, 'verified'); assert.equal(r.report.equal, true);
  assert.deepEqual(r.report.differing, []);
  const target = w.libFor('tenant:' + A);
  for (const e of PLAN) {
    const t = r.report.tables[e.table];
    assert.equal(t.source.n, t.target.n, e.table); assert.equal(t.source.hash, t.target.hash, e.table);
    assert.equal(count(target, e.table), t.target.n, e.table + ' direct count');
  }
  assert.ok(r.report.tables.refs.target.n >= 3, 'stories copied'); assert.equal(count(target, 'revisions'), 4, 'revisions copied (one per story plus the second revision of story 0)');
  assert.deepEqual(r.report.derived, { refs: count(target, 'refs'), refIndex: count(target, 'ref_index'), equal: true });
  assert.equal(r.report.chains.source, true); assert.equal(r.report.chains.target, true);
  assert.equal(target.chainVerdict().ok, true); assert.equal(w.global.chainVerdict().ok, true);
  // ATL-114 client names: rebuilt in the target from the copied stories (the empty target had marked its name table complete)
  const scanned = scanNames(target);
  assert.ok(scanned.clients.length > 0, 'the copied stories name a client');
  assert.deepEqual(libraryNames(target), { clients: [...scanned.clients], contacts: [...scanned.contacts] }, 'the name table equals a scan of the copied stories');
  assert.deepEqual(Object.fromEntries(target.rows("SELECT name, value FROM ref_index_state WHERE name = 'names_complete'").map(r => [r.name, r.value])), { names_complete: '1' });
  // what was deliberately left behind is reported
  assert.equal(r.report.notMigrated.blankTenantRows.invitations, 1);
  assert.equal(r.report.notMigrated.consentReceiptsNotAttributedToMigratedTenants, 3 + 2 + 1 - 3, 'B receipts (2) and the orphan (1) are not A\'s');
  // the target is usable: it lists the migrated stories as the tenant's own
  const list = target.list({ email: `owner@${A.slice(0, 4)}.test`, role: 'user', tenant: A, tenantEnforced: true }, {});
  assert.equal(list.items.length, 3);
});

test('the tenant chain starts with chain-start then chain-provenance {sourceDb, sealedN, sealedHead}; the sealed global ends in chain-sealed with the same values', async () => {
  const w = await fixture(), before = w.global.rows('SELECT COUNT(*) AS n, MAX(seq) AS seq FROM audit')[0], headBefore = w.global.rows('SELECT hash FROM audit ORDER BY seq DESC LIMIT 1')[0].hash;
  await migrate(w, A);
  const target = w.libFor('tenant:' + A), rows = target.rows('SELECT action, detail FROM audit ORDER BY seq');
  assert.equal(rows[0].action, 'chain-start'); assert.equal(rows[1].action, 'chain-provenance');
  const prov = JSON.parse(rows[1].detail);
  assert.deepEqual([prov.sealedN, prov.sealedHead, prov.tenant], [Number(before.n), headBefore, A]);
  const sealed = w.global.rows("SELECT detail FROM audit WHERE action = 'chain-sealed'");
  assert.equal(sealed.length, 1, 'sealed once for the whole move');
  assert.deepEqual([JSON.parse(sealed[0].detail).sealedN, JSON.parse(sealed[0].detail).sealedHead], [prov.sealedN, prov.sealedHead]);
  const rowBefore = w.global.rows('SELECT hash FROM audit WHERE seq = ?', Number(before.seq))[0].hash;
  assert.equal(rowBefore, prov.sealedHead, 'the recorded head is the head of the last row before the seal');
  assert.equal(count(w.global, 'audit', "action = 'chain-start'"), 1);
  assert.equal(target.chainVerdict().ok && w.global.chainVerdict().ok, true);
  assert.ok(count(target, 'audit') < 6, 'historical audit rows were not copied (they stay in the sealed global object)');
});

test('a second tenant moves into its own object; tenant A\'s copy never contains tenant B\'s rows, in any table', async () => {
  const w = await fixture();
  await migrate(w, A); const rb = await migrate(w, B);
  assert.equal(rb.report.equal, true);
  const a = w.libFor('tenant:' + A), b = w.libFor('tenant:' + B), bSubjects = [0, 1].map(i => pseudonym(`${B}:oid-${i}`));
  for (const e of PLAN) {
    for (const r of a.rows(`SELECT ${e.cols.join(', ')} FROM ${e.table}`)) {
      const text = JSON.stringify(r).toLowerCase();
      assert.ok(!text.includes(B), `${e.table}: a row of tenant B in tenant A's object`);
      for (const s of bSubjects) assert.ok(!text.includes(s), `${e.table}: a B receipt subject in A`);
    }
  }
  assert.equal(count(b, 'refs'), 2); assert.equal(count(a, 'refs'), 3);
  assert.equal(count(b, 'consent_receipts'), 2); assert.equal(count(a, 'consent_receipts'), 3);
  assert.equal(count(a, 'interaction_versions'), 2, 'A gets the active version and the version its draft is based on'); assert.equal(count(b, 'interaction_versions') >= 1, true);
});

test('the receiving side refuses a page with a row of another tenant, an unknown table, a wrong shape or a non-empty target, and writes nothing', async () => {
  const w = await fixture(), target = w.libFor('tenant:' + A), sys = { role: 'system', tenant: A, tenantEnforced: true, email: 'atlas-migration' };
  const inv = e => ({ ...Object.fromEntries(PLAN.find(p => p.table === 'invitations').cols.map(c => [c, 'x'])), ...e });
  assert.throws(() => importRows(target, sys, { table: 'invitations', rows: [inv({ id: 'ok', tenant: A }), inv({ id: 'bad', tenant: B })] }), /another tenant/);
  assert.equal(count(target, 'invitations'), 0);
  assert.throws(() => importRows(target, sys, { table: 'audit', rows: [] }), /not part/);
  assert.throws(() => importRows(target, sys, { table: 'invitations', rows: [{ id: 'short' }] }), /columns/);
  assert.throws(() => importRows(target, { ...sys, tenant: '' }, { table: 'invitations', rows: [] }), /verified tenant/);
  assert.throws(() => importRows(target, sys, { table: 'claims', rows: [Object.fromEntries(PLAN.find(p => p.table === 'claims').cols.map(c => [c, 'x']))] }), /parent/);
  const used = w.libFor('tenant:' + B); await used.upsert({ email: 'o@b.test', role: 'user', tenant: B, tenantEnforced: true }, { localId: 'l', reference: ref('Own story') });
  assert.throws(() => importRows(used, { ...sys, tenant: B }, { table: 'invitations', rows: [] }), /already holds stories/);
});

// ---- idempotent and resumable ----
test('re-sending a page does not duplicate; an interrupted copy resumes from its cursor to the same result', async () => {
  const w = await fixture();
  let imports = 0;
  w.hooks.before = (name, r) => { if (new URL(r.url).pathname.endsWith('/import') && ++imports === 4) throw new Error('the Worker was evicted'); };
  await libraryRoutes(adminRequest('/start', { tenant: A }), w.global, { env: routeEnv });
  const first = await drive(w);
  assert.equal(first.errors[0].code, 'MIGRATION_TARGET', 'the slice failed and said so with a code');
  const mid = listRuns(w.global).runs[0];
  assert.equal(mid.phase, 'copy'); assert.notEqual(w.global.rows("SELECT cursor FROM migration_runs WHERE tenant = ?", A)[0].cursor, '', 'a cursor was stored');
  w.hooks.before = null;
  // the failed page is sent twice by the retry: the counts must not grow
  const second = await drive(w);
  assert.deepEqual(second.errors, []);
  const done = listRuns(w.global).runs[0];
  assert.equal(done.phase, 'verified');
  const a = w.libFor('tenant:' + A), report = JSON.parse(w.global.rows('SELECT report FROM migration_runs WHERE tenant = ?', A)[0].report);
  assert.equal(report.equal, true, 'after the interruption the verification report is equal');
  for (const e of PLAN) {
    assert.equal(count(a, e.table), report.tables[e.table].source.n, e.table + ': the target has exactly the source rows, none twice');
    assert.equal(report.tables[e.table].target.hash, report.tables[e.table].source.hash, e.table + ' same content hash');
  }
  // a page re-sent by hand
  const sys = { role: 'system', tenant: A, tenantEnforced: true, email: 'atlas-migration' }, page = w.global.rows("SELECT * FROM invitations WHERE lower(COALESCE(tenant, '')) = ?", A).map(r => ({ ...r }));
  const before = count(a, 'invitations');
  importRows(a, sys, { table: 'invitations', rows: page }); importRows(a, sys, { table: 'invitations', rows: page });
  assert.equal(count(a, 'invitations'), before);
});

test('a mismatch is reported by table: a row that differs in the target makes verify say which table differs', async () => {
  const w = await fixture(); await migrate(w, A);
  const a = w.libFor('tenant:' + A);
  sqlOf(a).exec("UPDATE invitations SET title = 'changed in the target' WHERE rowid = (SELECT MIN(rowid) FROM invitations)");
  restartRun(w.global, A, 'verify');
  assert.deepEqual((await drive(w)).errors, []);
  const r = JSON.parse(w.global.rows('SELECT phase, report FROM migration_runs WHERE tenant = ?', A)[0].report);
  assert.equal(r.equal, false); assert.deepEqual(r.differing, ['invitations']);
  assert.equal(listRuns(w.global).runs[0].phase, 'mismatch');
});

// ---- read-only source and rollback ----
test('while moving, the source refuses writes with a clear error and still reads; its alarm jobs stop; rollback lifts the flag, audited', async () => {
  const w = await fixture(), owner = { 'x-atlas-user': `owner@${A.slice(0, 4)}.test`, 'x-atlas-role': 'user', 'x-atlas-tenant': A, 'x-atlas-tenant-enforced': '1', 'content-type': 'application/json' };
  const write = (n = 'late') => libraryRoutes(new Request('https://atlas.internal/api/library', { method: 'POST', headers: owner, body: JSON.stringify({ localId: n, reference: ref('Story ' + n) }) }), w.global, { env: routeEnv });
  assert.equal((await write()).status, 201, 'before the move: writes work');
  await libraryRoutes(adminRequest('/start', { tenant: A }), w.global, { env: routeEnv });
  const refused = await write();
  assert.equal(refused.status, 503); assert.equal((await refused.json()).code, 'LIBRARY_READ_ONLY');
  assert.equal((await libraryRoutes(new Request('https://atlas.internal/api/library', { headers: owner }), w.global, { env: routeEnv })).status, 200, 'reads still work');
  maintenance.kick(w.global, 'scan-stale', admin());
  const ran = await maintenance.runDue(w.global, { env: w.env, now: Date.now() + 1000 });
  assert.ok(!ran.ran.some(j => j.name === 'scan-stale'), 'no story job runs on a frozen source');
  const lift = await libraryRoutes(adminRequest('/unfreeze', { reason: 'rollback after staging check' }), w.global, { env: routeEnv });
  assert.equal(lift.status, 200);
  assert.equal((await write('later')).status, 201, 'after the lift: writes work again');
  assert.equal(count(w.global, 'audit', "action = 'chain-unsealed'"), 1);
  assert.equal((await libraryRoutes(adminRequest('/unfreeze', { reason: 'again' }), w.global, { env: routeEnv })).status, 409, 'nothing to lift');
  assert.equal(w.global.chainVerdict().ok, true);
});

test('the admin routes: only an admin, only for their own tenant, only while routing is global; the lift needs a reason', async () => {
  const w = await fixture(), post = (path, body, over = {}) => libraryRoutes(new Request('https://atlas.internal/api/library/admin/migration' + path, { method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', 'x-atlas-user': 'u@x.test', 'x-atlas-role': 'admin', 'x-atlas-tenant': A, 'x-atlas-tenant-enforced': '1', ...over } }), w.global, { env: routeEnv });
  assert.equal((await post('/start', { tenant: A }, { 'x-atlas-role': 'user' })).status, 403);
  assert.equal((await post('/start', { tenant: B })).status, 403, 'an admin of A cannot move B');
  assert.equal((await post('/start', { tenant: 'nope' })).status, 400);
  const tenantMode = await libraryRoutes(adminRequest('/start', { tenant: A }), w.global, { env: { ...routeEnv, LIBRARY_ROUTING: 'tenant' } });
  assert.equal(tenantMode.status, 409); assert.equal((await tenantMode.json()).code, 'MIGRATION_WRONG_ROUTING');
  assert.equal(listRuns(w.global).readOnly, false, 'a refused start froze nothing');
  assert.equal((await post('/start', { tenant: A })).status, 200);
  assert.equal((await post('/unfreeze', { reason: '  ' })).status, 400);
  const status = await (await libraryRoutes(adminRequest('', null, A, 'GET'), w.global, { env: routeEnv })).json();
  assert.equal(status.readOnly, true); assert.equal(status.runs[0].tenant, A);
});

// ---- vectors ----
test('vectors: the namespace is per tenant already so nothing is copied; the target gets a not-ready backfill row and no outbox row', async () => {
  const w = await fixture(); await migrate(w, A);
  const a = w.libFor('tenant:' + A);
  assert.equal(count(a, 'vector_outbox'), 0); assert.equal(count(w.global, 'vector_outbox'), 1, 'the source outbox is left as it was');
  assert.deepEqual(a.rows('SELECT tenant, ready FROM vector_backfill'), [{ tenant: A, ready: 0 }]);
  assert.ok(namespaceFor(A) !== namespaceFor(B));
  assert.equal(count(a, 'vector_ids'), 3);
});

// ---- erasure reaches the sealed global copy ----
test('erasure after the move reaches the sealed global object: the person\'s rows and audit rows go there too (Worker: tenant object, then global)', async () => {
  const w = await fixture(); await migrate(w, A);
  const subject = `${A}:oid-0`, email = `owner@${A.slice(0, 4)}.test`, subj = pseudonym(subject);
  const erase = (lib, user = email) => libraryRoutes(new Request('https://atlas.internal/api/privacy/erase', { method: 'POST', body: '{"confirmed":true}',
    headers: { 'content-type': 'application/json', 'x-atlas-user': user, 'x-atlas-role': 'user', 'x-atlas-tenant': A, 'x-atlas-tenant-enforced': '1', 'x-atlas-subj': subj } }), lib, { env: routeEnv });
  const mine = lib => count(lib, 'audit', `actor = '${email}'`);
  assert.ok(mine(w.global) > 0, 'the sealed global holds this person\'s historical audit rows');
  assert.ok(count(w.global, 'refs', `lower(owner) = '${email}'`) > 0);
  const res = await erase(w.global);                          // allowed although the source is read-only
  assert.equal(res.status, 200, await res.clone().text());
  await maintenance.drain(w.global, admin(), { env: w.env, names: [] });
  const jobs = w.global.rows("SELECT name FROM maintenance_jobs WHERE name LIKE 'erase-audit:%'").map(r => r.name);
  if (jobs.length) for (let i = 0; i < 20 && jobs.length; i++) { const due = await maintenance.runDue(w.global, { env: w.env, now: Date.now() + 86400000 * (i + 1) }); if (!due.ran.length) break; }
  assert.equal(mine(w.global), 0, 'no audit row of the erased person is left in the sealed global object');
  assert.equal(w.global.chainVerdict().ok, true, 'the sealed chain still verifies after the pseudonymisation');
  // through the Worker: tenant routing sends the erase to the tenant object and then to global
  const box = ns(() => new Response('{"erased":true,"counts":{},"pendingReview":[]}', { headers: { 'content-type': 'application/json' } })), env = { ...ENV, IDENTITY_SOURCE: 'entra', ENTRA_TENANTS: A, LIBRARY: box, LIBRARY_ROUTING: 'tenant', INTERVIEW: ns() };
  const me = await session(env, { email: 'ada@example.test', custom: { tid: A, oid: '66666666-7777-4888-8999-000000000001', roles: [] } });
  const out = await me.go('/api/me/erase', { method: 'POST', body: '{"confirmed":true}', headers: { 'content-type': 'application/json' } });
  assert.equal(out.status, 200);
  assert.deepEqual(box.calls.map(c => c.name), ['tenant:' + A, 'global']);
  assert.equal((await out.json()).sealedStoreErased, true);
  const global = ns(), plain = { ...env, LIBRARY: global, LIBRARY_ROUTING: undefined };
  const me2 = await session(plain, { email: 'ada@example.test', custom: { tid: A, oid: '66666666-7777-4888-8999-000000000001', roles: [] } });
  const out2 = await me2.go('/api/me/erase', { method: 'POST', body: '{"confirmed":true}', headers: { 'content-type': 'application/json' } }, plain);
  assert.deepEqual(global.calls.map(c => c.name + new URL(c.request.url).pathname.replace('/api/library', '')), ['global/api/privacy/erase', 'global/rights/targets'], 'default routing: the one erase, then the question whether a tenant copy exists (review F4); no tenant object is opened');
  assert.equal('sealedStoreErased' in (await out2.json()), false);
});

// ---- the local end-to-end script ----
test('dev/migrate-local.mjs runs the whole move on a fixture and exits 0 with an equal report', () => {
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../dev/migrate-local.mjs', import.meta.url))], { encoding: 'utf8', timeout: 120000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /"equal": true/);
});
