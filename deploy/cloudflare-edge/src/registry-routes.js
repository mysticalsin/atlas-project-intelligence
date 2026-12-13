// ATL-107: the registry object's system routes (POST registry/touch, POST registry/walk, GET registry). Called from library-routes.js inside the
// system-role branch only: the Worker's cron and the tenant objects reach them; a browser never does.
import * as registry from './tenant-registry.js';
import * as maintenance from './maintenance.js';
import { TENANT_ID } from './authz.js';
import { fail, obj } from './util.js';

export async function registryRoutes({ lib, method, parts, body, user, env }, { storage = null } = {}) {
  const [, action] = parts;
  if (method === 'POST' && action === 'touch' && parts.length === 2) {
    const named = String(obj(body).tenant || '').trim().toLowerCase();
    if (!TENANT_ID.test(named)) throw fail(403, 'A verified tenant is required.');
    if (user.tenantEnforced === true && named !== String(user.tenant || '').toLowerCase()) throw fail(403, 'The tenant named in the body is not the verified tenant.');
    return { body: registry.touch(lib, named) };
  }
  if (method === 'POST' && action === 'walk' && parts.length === 2) {
    maintenance.kick(lib, 'registry-walk', user);
    if (maintenance.alarmCapable(storage)) await maintenance.ensureAlarm(storage, { at: maintenance.nextDue(lib, env) ?? 0 });
    else await maintenance.drain(lib, user, { env, names: ['registry-walk'] }); // no alarms (Node tests, dev/local-edge.mjs): the walk runs now, slice by slice
    return { body: { queued: true, tenants: registry.count(lib), jobs: maintenance.status(lib) } };
  }
  // ATL-112: the restore ledger (system role only, reached from the object being restored). The name is the object's own name, chosen by the caller.
  if (method === 'POST' && action === 'restore' && parts.length === 2) {
    const b = obj(body), key = String(b.key ?? '');
    if (!key) throw fail(400, 'key is required.');
    if (b.op === 'put') return { body: registry.ledgerPut(lib, key, obj(b.record)) };
    if (b.op === 'claim') return { body: registry.ledgerClaim(lib, key, obj(b)) };
    if (b.op === 'record') return { body: registry.ledgerRecord(lib, key, obj(b)) };
    if (b.op === 'release') return { body: registry.ledgerRelease(lib, key) };
    throw fail(400, 'op must be put, claim, record or release.');
  }
  if (method === 'GET' && !action) return { body: { tenants: registry.count(lib), items: registry.page(lib, '', 50) } };
  throw fail(404, 'Not found.');
}
