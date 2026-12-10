// ATL-108 review F4 and F6: the system routes that let a subject's rights and the retention reach the other object while a tenant copy and the
// sealed global object coexist. Called from library-routes.js in the system-role branch only (the Worker and the cron; a browser never reaches them).
//   POST rights/targets    { tenant }  -> { tenantCopy }  true when this (global) object has a migration run for the tenant, i.e. a tenant object holds a copy.
//   POST rights/retention              -> queues (or, without alarms, drains) the delete-only job 'sealed-retention' for every tenant held here.
import * as maintenance from './maintenance.js';
import { TENANT_ID } from './authz.js';
import { fail, obj } from './util.js';

const lc = v => String(v ?? '').trim().toLowerCase();

export function hasTenantCopy(lib, tenant) {
  try { return lib.rows('SELECT 1 AS x FROM migration_runs WHERE tenant = ? LIMIT 1', lc(tenant)).length > 0; } catch { return false; }
}

export async function rightsSystemRoutes({ lib, method, parts, body, user, env }, { storage = null } = {}) {
  const action = parts[1];
  if (method !== 'POST' || parts.length !== 2) throw fail(404, 'Not found.');
  if (action === 'targets') {
    const tenant = lc(obj(body).tenant);
    if (!TENANT_ID.test(tenant)) throw fail(403, 'A verified tenant is required.');
    if (user.tenantEnforced === true && tenant !== lc(user.tenant)) throw fail(403, 'The tenant named in the body is not the verified tenant.');
    return { body: { tenantCopy: hasTenantCopy(lib, tenant) } };
  }
  if (action === 'retention') {
    maintenance.kick(lib, 'sealed-retention', user);
    if (maintenance.alarmCapable(storage)) { await maintenance.ensureAlarm(storage, { at: maintenance.nextDue(lib, env) ?? 0 }); return { body: { queued: true } }; }
    const { errors } = await maintenance.drain(lib, user, { env, names: ['sealed-retention'] }); // no alarms (Node tests, local dev): runs now, slice by slice
    return { body: { queued: true, ran: true, errors: errors.map(e => e.code) } };
  }
  throw fail(404, 'Not found.');
}
