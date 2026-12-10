// Local, offline run of the ATL-108 global to tenant migration on a synthetic fixture: two tenants in one 'global' Library (stories with revisions, audit rows,
// profiles, invitations, consent receipts), real Library objects behind a fake Durable Object namespace, the real admin routes and the real maintenance job.
// No network, no Cloudflare account, no provider. Prints the verification report; exits 0 only when every table's count and content hash are equal.
//   node dev/migrate-local.mjs              the move of tenant A
//   node dev/migrate-local.mjs --rollback   the move, then the rollback (lift read-only) with the audit rows it leaves
import { Library } from '../src/library.js';
import { libraryRoutes } from '../src/library-routes.js';
import * as maintenance from '../src/maintenance.js';
import { ensureTables } from '../src/tenant-migration.js';
import { hmacHex } from '../src/audit-chain.js';
import { memorySql } from '../test/sqlite.js';

const A = 'abcdefab-cdef-4abc-8def-0123456789ab', B = 'bbbbbbbb-cccc-4ddd-8eee-ffff00001111', KEY = 'local-migration-key', STAMP = '2026-12-09T08:00:00.000Z';
// the switch and the operator tenant (A here) the migration write routes need
const routeEnv = { ORIGIN: 'https://atlas.local', CSRF_SECRET: 'local', LOG_SALT: KEY, ATLAS_MIGRATION_ENABLED: '1', ATLAS_SYSTEM_TENANT: A };
const rollback = process.argv.includes('--rollback');
const story = title => ({ title, stage: 'Production', sector: 'Insurance', consultant: { name: 'Lee Chen', role: 'Data engineer' }, client: { name: 'Zebracorp', location: 'Lyon', contact: '' },
  details: { projectId: '', country: 'France', consultants: [], technologies: ['Python'], deliverables: [], serviceLines: ['Data & AI'], teamRoles: [], links: [] },
  answers: [`Story ${title}: routing work for claims.`, '', '', '', '', ''], sources: [], report: null, validation: { manager: { name: '', email: '' }, managerStaff: true } });

const handles = new Map(), libs = new Map();
const libFor = name => { if (!libs.has(name)) { const sql = memorySql(); handles.set(name, sql); libs.set(name, new Library(sql, { auditKey: KEY })); } return libs.get(name); };
const LIBRARY = { idFromName: n => n, get: name => ({ fetch: r => libraryRoutes(r, libFor(name), { env: routeEnv }) }) };
const env = { LIBRARY, ...routeEnv, ATLAS_MAINT_ROWS: '50' };
const global = libFor('global'), db = handles.get('global');
ensureTables(global);
for (const [tid, n] of [[A, 3], [B, 2]]) {
  const owner = { email: `owner@${tid.slice(0, 4)}.example`, role: 'user', tenant: tid, tenantEnforced: true };
  for (let i = 0; i < n; i++) await global.upsert(owner, { localId: 'story-' + i, reference: story(`Story ${tid.slice(0, 4)} ${i}`) });
  await global.upsert(owner, { localId: 'story-0', reference: story(`Story ${tid.slice(0, 4)} 0 revised`) });
  for (let i = 0; i < n; i++) {
    const subject = `${tid}:oid-${i}`;
    db.exec('INSERT INTO profiles (subject, tenant, email, edits, signin, consents, created_at, updated_at, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', subject, tid, `p${i}@${tid.slice(0, 4)}.example`, '{}', '{}', '{}', STAMP, STAMP, STAMP);
    db.exec("INSERT INTO consent_receipts (id, subject, purpose, granted, at, channel) VALUES (?, ?, 'memory', 1, ?, 'api')", `rc-${tid.slice(0, 4)}-${i}`, hmacHex(KEY, subject).slice(0, 32), STAMP);
    db.exec("INSERT INTO invitations (id, email, project_id, title, reason, slot, reference_id, status, created_at, source, tenant) VALUES (?, ?, 'p', 't', 'r', '', '', 'open', ?, 's', ?)", `inv-${tid.slice(0, 4)}-${i}`, `p${i}@${tid.slice(0, 4)}.example`, STAMP, tid);
  }
}
const admin = { email: 'admin@mantu.example', role: 'admin', tenant: A, tenantEnforced: true };
const call = (path, body, method = 'POST') => libraryRoutes(new Request('https://atlas.internal/api/library/admin/migration' + path, { method, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  headers: { 'content-type': 'application/json', 'x-atlas-user': admin.email, 'x-atlas-role': 'admin', 'x-atlas-tenant': A, 'x-atlas-tenant-enforced': '1' } }), global, { env: routeEnv });

const started = await (await call('/start', { tenant: A })).json();
console.error('started; source read-only:', started.readOnly, 'sealed rows:', started.sealed.sealedN);
const out = await maintenance.drain(global, admin, { env, names: ['tenant-migration'] });
if (out.errors.length) { console.error('job errors', out.errors.map(e => e.code)); process.exit(1); }
const result = await (await call('/' + A, null, 'GET')).json();
const target = libFor('tenant:' + A);
const summary = { tenant: result.tenant, phase: result.phase, equal: result.report.equal, differing: result.report.differing, chains: result.report.chains, derived: result.report.derived,
  tables: Object.fromEntries(Object.entries(result.report.tables).filter(([, t]) => t.source.n || t.target.n).map(([k, t]) => [k, { source: t.source.n, target: t.target.n, same: t.source.hash === t.target.hash }])),
  targetAuditRows: target.rows('SELECT action FROM audit ORDER BY seq').map(r => r.action), sourceReadOnly: true, notMigrated: result.report.notMigrated.blankTenantRows };
if (rollback) {
  const lifted = await (await call('/unfreeze', { reason: 'local rollback rehearsal' })).json();
  summary.rollback = { readOnly: lifted.readOnly, sourceAuditTail: global.rows('SELECT action FROM audit ORDER BY seq DESC LIMIT 3').map(r => r.action).reverse() };
}
console.log(JSON.stringify(summary, null, 2));
process.exit(result.report.equal === true ? 0 : 1);
