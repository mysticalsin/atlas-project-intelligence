// swarm/once: the global to tenant migration tool (ATL-108, src/tenant-migration.js) resumed after crashes.
// Invariant G1: whatever the crash points, a started migration ends 'verified' with a tenant object whose every copied table holds exactly
// the rows of one uninterrupted copy (count and order-free content hash per table, consent receipts in their source order), one chain-start
// and one chain-provenance row, and a sealed source with one chain-sealed row. Crash kinds, at random internal calls from the source to the
// tenant object (import, finish, digest, status):
//   before  the call fails before the tenant object acts (nothing applied; the source keeps its cursor)
//   after   the tenant object applied the call and the answer is lost (the source keeps its cursor and repeats the call)
// Real Library objects behind a fake Durable Object namespace; the job is driven as the alarm would (a failed slice is retried).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { Library, sqlOf } from './hold.js';
import { libraryRoutes } from '../src/library-routes.js';
import * as maintenance from '../src/maintenance.js';
import { PLAN } from '../src/migration-plan.js';
import { ensureTables, digestPage } from '../src/tenant-migration.js';
import { hmacHex } from '../src/audit-chain.js';
import { memorySql } from './sqlite.js';
import { forAll } from './prop.js';

const A = 'abcdefab-cdef-4abc-8def-0123456789ab', B = 'bbbbbbbb-cccc-4ddd-8eee-ffff00001111', KEY = 'migration-test-key', STAMP = '2026-12-09T08:00:00.000Z';
const routeEnv = { ORIGIN: 'https://atlas.test', CSRF_SECRET: 's', LOG_SALT: KEY, ATLAS_MIGRATION_ENABLED: '1', ATLAS_SYSTEM_TENANT: A };
const admin = { email: 'admin@mantu.test', role: 'admin', tenant: A, tenantEnforced: true };
const ref = title => ({ title, stage: 'Production', sector: 'Insurance', consultant: { name: 'Lee Chen', role: 'Data engineer' }, client: { name: 'Zebracorp', location: 'Lyon', contact: '' },
  details: { projectId: '', country: 'France', consultants: [], technologies: ['Python'], deliverables: [], serviceLines: ['Data & AI'], teamRoles: [], links: [] },
  answers: [`Story ${title}: routing work for claims.`, '', '', '', '', ''], sources: [], report: null, validation: { manager: { name: '', email: '' }, managerStaff: true } });
const INTS = new Set(['revision', 'topic', 'idx', 'confirmed_revision', 'restricted', 'object_scoring', 'object_matching', 'object_memory', 'granted', 'latency_ms', 'tokens_in', 'tokens_out',
  'config_version', 'sandbox', 'duration_s', 'p50_gap_ms', 'p95_gap_ms', 'p50_first_audio_ms', 'rows', 'rejected', 'version', 'base_version', 'quality_score']);
const SKIP = new Set(['migration_subjects', 'refs', 'revisions', 'interaction_versions', 'interaction_active']);
function rowFor(e, tid, i, ctx) {
  const tag = tid.slice(0, 4) + i, row = {};
  for (const c of e.cols) row[c] = c === e.by && e.kind === 'col' ? tid : INTS.has(c) ? i + 1 : `${e.table}.${c}.${tag}`;
  if (e.table === 'profiles' || e.table === 'privacy_flags') row.subject = `${tid}:oid-${i}`;
  if (e.table === 'consent_receipts') { row.subject = hmacHex(KEY, `${tid}:oid-${i % 2}`).slice(0, 32); row.granted = i % 2; row.purpose = 'memory'; row.at = STAMP; } // same `at`: the order is the rowid
  if (e.kind === 'parent') row[e.by] = e.parent[0] === 'refs' ? ctx.refs[tid] : ctx.bids[tid];
  if (e.table === 'interaction_drafts') row.base_version = 1;
  if (e.table === 'profile_collapsed') row.id = (tid === A ? 100 : 200) + i;
  if (e.table === 'outbox') { row.id = (tid === A ? 1000 : 2000) + i; row.attempts = 0; row.status = 'delivered'; } // ATL-20: an integer key; a delivered row, so no drain is due
  return row;
}
async function fixture(n = 6) {
  const libs = new Map(), hooks = { call: null };
  // A deterministic clock and id source per object, so two runs build byte-identical sources (story ids and times included).
  const libFor = name => {
    if (!libs.has(name)) { let t = 0, id = 0; libs.set(name, new Library(memorySql(), { auditKey: KEY, now: () => new Date(Date.parse(STAMP) + 1000 * t++).toISOString(), newId: () => (++id).toString(16).padStart(32, '0') })); }
    return libs.get(name);
  };
  const global = libFor('global');
  const LIBRARY = { idFromName: x => x, get: name => ({ fetch: async r => {
    const path = new URL(r.url).pathname;
    if (name !== 'global' && hooks.call) await hooks.call('before', path);
    const res = await libraryRoutes(r, libFor(name), { env: routeEnv });
    if (name !== 'global' && hooks.call) await hooks.call('after', path);
    return res;
  } }) };
  ensureTables(global);
  const ctx = { refs: {}, bids: {} };
  for (const [tid, k] of [[A, 3], [B, 2]]) {
    const owner = { email: `owner@${tid.slice(0, 4)}.test`, role: 'user', tenant: tid, tenantEnforced: true };
    for (let s = 0; s < k; s++) { const saved = await global.upsert(owner, { localId: 'story-' + s, reference: ref(`Story ${tid.slice(0, 4)} ${s}`) }); if (s === 0) ctx.refs[tid] = saved.id; }
    ctx.bids[tid] = `bids.id.${tid.slice(0, 4)}0`;
  }
  const db = sqlOf(global);
  for (const [tid, k] of [[A, n], [B, 2]]) for (const e of PLAN) {
    if (SKIP.has(e.table)) continue;
    for (let i = 0; i < k; i++) db.exec(`INSERT OR REPLACE INTO ${e.table} (${e.cols.join(', ')}) VALUES (${e.cols.map(() => '?').join(', ')})`, ...e.cols.map(c => rowFor(e, tid, i, ctx)[c]));
  }
  for (const v of [1, 2]) db.exec("INSERT INTO interaction_versions (version, data, hash, base_version, author, note, eval, created_at) VALUES (?, '{}', ?, 1, 'carol@b.test', 'note', '', ?)", v, 'h' + v, STAMP);
  db.exec("INSERT OR REPLACE INTO interaction_active (id, version, set_by, set_at, reason) VALUES (1, 2, 'carol@b.test', ?, 'r')", STAMP);
  // small pages, so a copy and a verify take many calls
  return { libs, libFor, global, hooks, env: { LIBRARY, ORIGIN: routeEnv.ORIGIN, CSRF_SECRET: 's', LOG_SALT: KEY, ATLAS_MAINT_ROWS: '50' } };
}
const adminRequest = (path, body, method = 'POST') => new Request('https://atlas.internal/api/library/admin/migration' + path, { method, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  headers: { 'content-type': 'application/json', 'x-atlas-user': admin.email, 'x-atlas-role': 'admin', 'x-atlas-tenant': A, 'x-atlas-tenant-enforced': '1' } });

// The target as content: per copied table, the count and the order-free hash (digestPage over the whole table), plus the receipts' order.
function targetState(w) {
  const t = w.libFor('tenant:' + A), out = {};
  for (const e of PLAN) {
    let after = 0, n = 0, sum = 0n;
    for (;;) { const p = digestPage(t, e, A, { after, limit: 500, scoped: false }); n += p.n; sum = (sum + BigInt('0x' + p.sum)) & ((1n << 256n) - 1n); if (p.done) break; after = p.last; }
    out[e.table] = `${n}:${sum.toString(16)}`;
  }
  out.receiptOrder = t.rows('SELECT id FROM consent_receipts ORDER BY at, rowid').map(r => r.id).join(',');
  out.chain = t.rows("SELECT action FROM audit WHERE action IN ('chain-start', 'chain-provenance') ORDER BY seq").map(r => r.action).join(',');
  out.sealed = Number(w.global.rows("SELECT COUNT(*) AS n FROM audit WHERE action = 'chain-sealed'")[0].n);
  return out;
}
export async function migrateWith(plan) {
  const w = await fixture(plan.n);
  const res = await libraryRoutes(adminRequest('/start', { tenant: A }), w.global, { env: routeEnv });
  assert.equal(res.status, 200, await res.clone().text());
  let calls = 0; const crashes = new Map((plan.crashes || []).map(c => [c.at, c.kind]));
  w.hooks.call = async (when, path) => { if (when === 'before') calls++; if (crashes.get(calls) === when) { crashes.delete(calls); throw new Error('the call was lost ' + when + ' ' + path); } };
  let phase = '';
  for (let k = 0; k < 400; k++) {
    await maintenance.drain(w.global, admin, { env: w.env, names: ['tenant-migration'] }); // a failed slice keeps its cursor; the next drain retries it
    phase = (await (await libraryRoutes(adminRequest('/' + A, null, 'GET'), w.global, { env: routeEnv })).json()).phase;
    if (!['subjects', 'copy', 'finish', 'verify'].includes(phase)) break;
  }
  w.hooks.call = null;
  return { phase, state: targetState(w), calls };
}

let clean = null;
const baseline = async n => { if (!clean || clean.n !== n) clean = { n, r: await migrateWith({ n, crashes: [] }) }; return clean.r; };

test('G1: the uninterrupted migration verifies (the baseline)', async () => {
  const r = await baseline(6);
  assert.equal(r.phase, 'verified');
  assert.equal(r.state.chain, 'chain-start,chain-provenance'); assert.equal(r.state.sealed, 1);
  assert.ok(r.calls > 20, `many internal calls (${r.calls})`);
});

test('property G1: calls lost before or after the tenant object acted, anywhere in the copy, finish and verify, change nothing in the result', async () => {
  const base = await baseline(6);
  await forAll('migration resume', r => {
    const k = r.int(1, 8), at = new Set();
    while (at.size < k) at.add(r.int(1, base.calls));
    return { n: 6, crashes: [...at].map(a => ({ at: a, kind: r.pick(['before', 'after']) })) };
  }, async plan => {
    const got = await migrateWith(plan);
    assert.equal(got.phase, 'verified');
    assert.deepEqual(got.state, base.state);
  }, { seed: 0x6e1, runs: 30 });
});

// Replay every saved counterexample of this area (fixtures/swarm-seeds/once/migration-*.json), if any.
test('replay seeds: every saved migration counterexample holds', async () => {
  const dir = new URL('./fixtures/swarm-seeds/once/', import.meta.url);
  for (const f of readdirSync(dir).filter(x => /^migration-.*\.json$/.test(x))) {
    const seed = JSON.parse(readFileSync(new URL(f, dir), 'utf8'));
    const got = await migrateWith(seed.input);
    assert.equal(got.phase, 'verified'); assert.deepEqual(got.state, (await baseline(seed.input.n)).state);
  }
});
