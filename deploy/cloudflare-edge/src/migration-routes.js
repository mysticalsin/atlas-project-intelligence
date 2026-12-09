// ATL-108: HTTP surface of the migration, called from library-routes.js.
//  - admin routes (GET /api/library/admin/migration, GET .../<tenant>, POST .../start, .../restart, .../unfreeze): an admin of a verified tenant, only for that
//    tenant, only while LIBRARY_ROUTING is global (the source object serves them), CSRF and Origin checked by the Worker like every admin write.
//  - system routes (POST /api/library/migration/import|digest|finish|status): the tenant object's side, reached only by the source object's internal fetches.
import * as migration from './tenant-migration.js';
import * as maintenance from './maintenance.js';
import { deny } from './operate.js';
import { libraryRouting } from './library-stub.js';
import { touchRegistry } from './tenant-registry.js';
import { TENANT_ID } from './authz.js';
import { fail, obj } from './util.js';

const lc = v => String(v ?? '').trim().toLowerCase();

export async function migrationAdminRoutes({ lib, method, parts, body, user, env }, { storage = null } = {}) {
  deny(user);
  const rest = parts.slice(2), b = obj(body);
  if (method === 'GET' && !rest.length) return { body: migration.listRuns(lib) };
  if (method === 'GET' && rest.length === 1) { const r = migration.reportOf(lib, rest[0]); if (!r) throw fail(404, 'No migration for that tenant.'); return { body: r }; }
  if (method !== 'POST' || rest.length !== 1) throw fail(404, 'Not found.');
  if (rest[0] === 'unfreeze') return { body: migration.unfreeze(lib, user, b.reason) };
  if (rest[0] !== 'start' && rest[0] !== 'restart') throw fail(404, 'Not found.');
  if (libraryRouting(env) !== 'global') throw Object.assign(fail(409, 'Start the migration while LIBRARY_ROUTING is global: this object is the source.'), { code: 'MIGRATION_WRONG_ROUTING' });
  const tenant = lc(b.tenant);
  if (!TENANT_ID.test(tenant)) throw fail(400, 'A tenant id is required.');
  if (user.tenantEnforced === true && tenant !== lc(user.tenant)) throw fail(403, 'An admin can move only their own tenant.');
  const out = rest[0] === 'start' ? migration.startRun(lib, user, tenant) : { run: migration.restartRun(lib, tenant, b.from === 'verify' ? 'verify' : 'subjects'), started: true };
  maintenance.kick(lib, 'tenant-migration', user);
  if (maintenance.alarmCapable(storage)) await maintenance.ensureAlarm(storage, { at: maintenance.nextDue(lib, env) ?? 0 });
  return { body: { ...out, readOnly: true, queued: true } };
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
