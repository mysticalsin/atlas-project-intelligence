// ATL-108: HTTP surface of the migration, called from library-routes.js.
//  - admin routes (GET /api/library/admin/migration, GET .../<tenant>, POST .../start, .../restart, .../unfreeze), only while LIBRARY_ROUTING is global (the
//    source object serves them), CSRF and Origin checked by the Worker like every admin write.
//    In global routing every tenant's admin reaches the SAME object, and the migration freezes that object for everyone. So:
//      writes (start, restart, unfreeze): ATLAS_MIGRATION_ENABLED=1 (anything else is off, fail closed) AND an admin of the operator tenant
//        (ATLAS_SYSTEM_TENANT; the restoreAllowed rule: no operator configured means nobody, the no-Entra local sandbox is allowed). The operator names the tenant to move.
//      reads: the operator sees everything. Any other admin sees only their own tenant's run, as a summary: phase, row counts, differing tables, no content hashes,
//        no seal head or sealed audit length (those describe the platform-wide chain) and no other tenant id. Another tenant's run answers 404.
//  - system routes (POST /api/library/migration/import|digest|finish|status): the tenant object's side, reached only by the source object's internal fetches.
import * as migration from './tenant-migration.js';
import * as maintenance from './maintenance.js';
import { deny } from './operate.js';
import { libraryRouting } from './library-stub.js';
import { touchRegistry } from './tenant-registry.js';
import { TENANT_ID } from './authz.js';
import { teamsTenantMismatch, TEAMS_TENANT_MISMATCH } from './teams.js';
import { fail, obj } from './util.js';

const lc = v => String(v ?? '').trim().toLowerCase();
const codeError = (status, code, message) => Object.assign(fail(status, message), { code });

// Exactly "1" (no trimming, like ATLAS_RESTORE_ENABLED) switches the migration write routes on; unset, blank or any other value leaves them off.
export const migrationEnabled = env => env?.ATLAS_MIGRATION_ENABLED === '1';
// The restoreAllowed rule (restore.js) without its tenant-routing branch: the migration only ever runs against the shared global object.
export function migrationOperator(env, user) {
  if (user?.tenantEnforced !== true) return true;
  const operator = lc(env?.ATLAS_SYSTEM_TENANT);
  return !!operator && lc(user?.tenant) === operator;
}
const tableCounts = tables => Object.fromEntries(Object.entries(tables || {}).map(([t, v]) => [t, { source: v?.source?.n ?? null, target: v?.target?.n ?? null }]));
// What a tenant admin may read of their own run.
const summary = r => r && ({ tenant: r.tenant, phase: r.phase, startedAt: r.startedAt, updatedAt: r.updatedAt, error: r.error, equal: r.equal,
  ...(r.report ? { report: { tenant: r.report.tenant, equal: r.report.equal, differing: r.report.differing, tables: tableCounts(r.report.tables), derived: r.report.derived, chains: r.report.chains } } : {}) });

export async function migrationAdminRoutes({ lib, method, parts, body, user, env }, { storage = null } = {}) {
  deny(user);
  const rest = parts.slice(2), b = obj(body), operator = migrationOperator(env, user), own = lc(user.tenant);
  if (method === 'GET' && !rest.length) {
    const all = migration.listRuns(lib);
    if (operator) return { body: all };
    return { body: { readOnly: all.readOnly, runs: all.runs.filter(r => lc(r.tenant) === own).map(summary) } };
  }
  if (method === 'GET' && rest.length === 1) {
    const tid = lc(rest[0]);
    if (!operator && tid !== own) throw fail(404, 'No migration for that tenant.');
    const r = migration.reportOf(lib, tid);
    if (!r) throw fail(404, 'No migration for that tenant.');
    return { body: operator ? r : summary(r) };
  }
  if (method !== 'POST' || rest.length !== 1 || !['unfreeze', 'start', 'restart'].includes(rest[0])) throw fail(404, 'Not found.');
  if (!operator) throw codeError(403, 'MIGRATION_SCOPE', 'This deployment keeps every tenant in one library object and a migration freezes it for all of them. Only an admin of the operator tenant can run it.');
  if (!migrationEnabled(env)) throw codeError(409, 'MIGRATION_DISABLED', 'The migration is switched off on this deployment (ATLAS_MIGRATION_ENABLED is not 1).');
  if (rest[0] === 'unfreeze') return { body: migration.unfreeze(lib, user, b.reason) };
  // F7 enforced: the move to tenant routing is refused while Teams points at another directory than the operator tenant.
  if (teamsTenantMismatch(env)) throw codeError(409, 'TEAMS_TENANT_MISMATCH', TEAMS_TENANT_MISMATCH);
  if (libraryRouting(env) !== 'global') throw Object.assign(fail(409, 'Start the migration while LIBRARY_ROUTING is global: this object is the source.'), { code: 'MIGRATION_WRONG_ROUTING' });
  const tenant = lc(b.tenant);
  if (!TENANT_ID.test(tenant)) throw fail(400, 'A tenant id is required.');
  const out = rest[0] === 'start' ? migration.startRun(lib, user, tenant) : { run: migration.restartRun(lib, tenant, b.from === 'verify' ? 'verify' : 'subjects', user), started: true };
  maintenance.kick(lib, 'tenant-migration', user);
  if (maintenance.alarmCapable(storage)) await maintenance.ensureAlarm(storage, { at: maintenance.nextDue(lib, env) ?? 0 });
  return { body: { ...out, readOnly: migration.listRuns(lib).readOnly, queued: true } };
}

export async function migrationSystemRoutes({ lib, method, parts, body, user, env }, { storage = null } = {}) {
  const action = parts[1];
  if (method !== 'POST' || parts.length !== 2) throw fail(404, 'Not found.');
  if (action === 'import') return { body: migration.importRows(lib, user, body) };
  if (action === 'digest') return { body: migration.digestRoute(lib, user, body) };
  if (action === 'status') return { body: migration.targetStatus(lib) };
  if (action === 'finish') {
    const r = migration.finishTarget(lib, user, body);
    if (r.complete) {
      maintenance.ensureAll(lib, user);
      if (maintenance.alarmCapable(storage)) await maintenance.ensureAlarm(storage, { at: maintenance.nextDue(lib, env) ?? 0 });
      await touchRegistry(env, lc(user.tenant));
    }
    return { body: r };
  }
  throw fail(404, 'Not found.');
}
