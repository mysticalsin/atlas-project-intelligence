// ATL-107: the one place that decides which LibraryStore Durable Object a request goes to. Every call site asks libraryStub(env, tenant);
// nothing else in the Worker names an object (a source-scanning test enforces it).
//
//   LIBRARY_ROUTING   global (default, also when unset or blank) | tenant. Anything else is refused (fail closed, like SCORING_BACKEND).
//     global  every call goes to the object named 'global': exactly the behaviour before ATL-107, whatever the tenant is.
//     tenant  the object is named 'tenant:<verified tenant id, lower case>'. The tenant argument must be the one the Worker verified from the
//             Entra token (or ATLAS_SYSTEM_TENANT for the bearer ingresses and the cron); no call site passes anything a browser controls.
//             No verified tenant: refused (403 TENANT_REQUIRED), except in the existing no-Entra sandbox configuration
//             (ATLAS_TENANT_ISOLATION=local-synthetic, the local demo), where a tenantless request goes to 'global'.
//
// The registry object ('registry', same class) lists the tenant objects that exist, for the daily cron. VoiceGate ('gate') and the Interview
// objects (one per person) are not touched by this module.
import { TENANT_ID, tenantEnforced } from './authz.js';

export const GLOBAL_NAME = 'global';
export const REGISTRY_NAME = 'registry';
export const TENANT_PREFIX = 'tenant:';

export class LibraryRoutingError extends Error {
  constructor(status, code, message) { super(message); this.name = 'LibraryRoutingError'; this.status = status; this.code = code; }
}

// 'global' | 'tenant'. Throws LibraryRoutingError(503, 'LIBRARY_ROUTING') for any other value.
export function libraryRouting(env) {
  const raw = String(env?.LIBRARY_ROUTING ?? '').trim().toLowerCase();
  if (raw === '' || raw === 'global') return 'global';
  if (raw === 'tenant') return 'tenant';
  throw new LibraryRoutingError(503, 'LIBRARY_ROUTING', 'LIBRARY_ROUTING must be global or tenant. The library was not opened.');
}

const verified = tenant => (typeof tenant === 'string' && TENANT_ID.test(tenant.trim()) ? tenant.trim().toLowerCase() : '');

// The object name for a verified tenant under this deployment's routing (see the table at the top). Throws LibraryRoutingError.
export function libraryObjectName(env, tenant) {
  if (libraryRouting(env) === 'global') return GLOBAL_NAME;
  const tid = verified(tenant);
  if (tid) return TENANT_PREFIX + tid;
  if (!tenantEnforced(env)) return GLOBAL_NAME; // the no-Entra sandbox: one blank tenant
  throw new LibraryRoutingError(403, 'TENANT_REQUIRED', 'A verified tenant is required.');
}

// The id (not the stub) of the object a verified tenant's calls go to, so a store object can tell whether it is that object (ATL-46: the operator store reads its own table).
export function libraryObjectId(env, tenant) {
  return env.LIBRARY.idFromName(libraryObjectName(env, tenant));
}
export function libraryStub(env, tenant) {
  return env.LIBRARY.get(env.LIBRARY.idFromName(libraryObjectName(env, tenant)));
}
// The registry object (cron walk and tenant list). Only the Worker and the store objects call it, always as the system role.
export function registryStub(env) {
  return env.LIBRARY.get(env.LIBRARY.idFromName(REGISTRY_NAME));
}
// The object of one named tenant, for the registry walk and the migration (the caller already holds a verified tenant id from the registry
// or from the migration request). In global routing the walk still targets the tenant object only when asked by name.
export function tenantObjectStub(env, tenant) {
  const tid = verified(tenant);
  if (!tid) throw new LibraryRoutingError(403, 'TENANT_REQUIRED', 'A verified tenant is required.');
  return env.LIBRARY.get(env.LIBRARY.idFromName(TENANT_PREFIX + tid));
}
export function globalStub(env) { return env.LIBRARY.get(env.LIBRARY.idFromName(GLOBAL_NAME)); }
