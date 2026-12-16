// ATL-46 test world: the real operator store (Library + libraryRoutes) behind a fake Durable Object namespace, so a switch set through the store's own word is what the
// Worker, the cron and the Durable Objects read back. `setStored(patch)` writes it exactly as the admin route does (system word, hash-chained). No network, no Cloudflare resource.
import { resetSwitchCache } from '../src/switches.js';
import { Library } from './hold.js';
import { memorySql } from './sqlite.js';
import { libraryRoutes } from '../src/library-routes.js';
import { limitRoute } from '../src/ratelimit.js';
import { FakeStorage } from './reconnect-harness.js';
import { ORIGIN, TEAM, session, ns } from './security-harness.js';

export const TID = 'aaaaaaaa-0000-4000-8000-000000000001', OID = 'bbbbbbbb-0000-4000-8000-000000000002';
export const BY = 'abcdef0123456789abcdef0123456789';
export const SYS = (tenant = TID) => ({ 'x-atlas-user': 'kill-switches', 'x-atlas-role': 'system', 'x-atlas-email': '', 'x-atlas-tenant': tenant, 'x-atlas-tenant-enforced': '1', 'content-type': 'application/json' });

export function world(extra = {}) {
  resetSwitchCache(); // a new world is a new isolate: nothing cached from the last one
  const stores = new Map(), stFor = n => stores.get(n) || stores.set(n, new FakeStorage()).get(n);
  const libs = new Map(), libFor = n => libs.get(n) || libs.set(n, new Library(memorySql(), { auditKey: 'synthetic-log-salt' })).get(n);
  const itv = ns(async (r, name) => (new URL(r.url).pathname === '/api/limit' ? limitRoute(r, stFor(name)) : new Response('{}')));
  const env = { ORIGIN, ACCESS_AUD: 'aud-123', ACCESS_TEAM_DOMAIN: TEAM, CSRF_SECRET: 'test-secret', LOG_SALT: 'synthetic-log-salt', ATLAS_SYSTEM_TENANT: TID,
    ATLAS_ADMIN_ROLES: 'ATLAS.Admin', ATLAS_PRESALES_ROLES: 'ATLAS.Presales', ATLAS_REVIEWER_ROLES: 'ATLAS.Reviewer', AI_KEYS_SECRET: 'test-ai-keys-secret-not-real-0123456789abcdef', INTERVIEW: itv, ...extra };
  const calls = [], hooks = { switchRead: null };
  env.LIBRARY = { idFromName: n => n, get: name => ({ fetch: async r => {
    const path = new URL(r.url).pathname;
    calls.push({ name, path, method: r.method });
    if (path === '/api/library/kill-switches' && r.method === 'GET' && hooks.switchRead) return hooks.switchRead(r);
    return libraryRoutes(r, libFor(name), { env });
  } }) };
  const setStored = async (patch, by = BY) => {
    const res = await libraryRoutes(new Request('https://atlas.internal/api/library/kill-switches/set', { method: 'POST', headers: SYS(), body: JSON.stringify({ by, patch }) }), libFor('global'), { env });
    if (res.status !== 200) throw new Error('setStored ' + res.status);
  };
  return { env, libs, libFor, calls, hooks, setStored, switchReads: () => calls.filter(c => c.path === '/api/library/kill-switches' && c.method === 'GET').length };
}
export const as = (env, role, tid = TID) => session(env, { sub: `${tid}:${OID}`, custom: { roles: role ? [role] : [] } });
export { ORIGIN, session, ns };

// globalThis.fetch recorder for outbound calls; the Access certs endpoint is passed through to the harness stub.
export function setupNet() {
  const prev = globalThis.fetch, calls = [];
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).startsWith(`https://${TEAM}/`)) return prev(url, init);
    calls.push({ url: String(url), method: init.method || 'GET' });
    return new Response('{"data":[]}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { calls, restore() { globalThis.fetch = prev; } };
}
