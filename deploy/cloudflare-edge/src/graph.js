// ATL-125b: Microsoft Graph as a directory source (profile basics and the manager), for estates without the DNA push.
// Selected by DIRECTORY_SOURCE=graph; unset leaves the DNA path exactly as it was. Server to server: Entra client credentials,
// application permission User.Read.All (admin consent; least privilege; UNVERIFIED whether User.ReadBasic.All is enough for /manager).
// Settings (names only ever leave this module): GRAPH_TENANT (a GUID that is also in ENTRA_TENANTS), GRAPH_CLIENT_ID and the secret
// GRAPH_CLIENT_SECRET.
// Exactly two reads exist, both for one oid that must be a GUID, both with a fixed $select; nothing else is ever requested:
//   GET https://graph.microsoft.com/v1.0/users/{oid}?$select=id,displayName,givenName,jobTitle,mail,userPrincipalName
//   GET https://graph.microsoft.com/v1.0/users/{oid}/manager?$select=displayName,mail,userPrincipalName
// Errors are codes only: auth, not_found, rate_limited, upstream (and not_configured, which names settings). Graph data is directory
// data: it fills the people directory rows and nothing else. It is never evidence and never a customer claim.
import { connectorFetch, getToken, dropToken, ConnectorError, notConfigured, val, form } from './connectors/http.js';
import { GUID } from './connectors/model.js';
import { str, email as validEmail } from './util.js';

const P = 'graph', USER_SELECT = 'id,displayName,givenName,jobTitle,mail,userPrincipalName', MANAGER_SELECT = 'displayName,mail,userPrincipalName';
const BASE = 'https://graph.microsoft.com/v1.0/users/';
export const GRAPH_REFRESH_HOURS_DEFAULT = 24;

export const graphSelected = env => env?.DIRECTORY_SOURCE === 'graph';
export const graphTenantOf = env => val(env, 'GRAPH_TENANT').toLowerCase();
const tenantsOf = env => String(env?.ENTRA_TENANTS || '').toLowerCase().split(',').map(t => t.trim()).filter(Boolean);

// { status: 'off' | 'BLOCKED_EXTERNAL' | 'on', needs: [setting NAMES] }
export function graphConfig(env = {}) {
  if (!graphSelected(env)) return { status: 'off', needs: [] };
  const t = graphTenantOf(env);
  const needs = [!(GUID.test(t) && tenantsOf(env).includes(t)) && 'GRAPH_TENANT', !val(env, 'GRAPH_CLIENT_ID') && 'GRAPH_CLIENT_ID',
    !val(env, 'GRAPH_CLIENT_SECRET') && 'GRAPH_CLIENT_SECRET'].filter(Boolean);
  return needs.length ? { status: 'BLOCKED_EXTERNAL', needs } : { status: 'on', needs: [] };
}
export function graphRefreshMs(env = {}) {
  const h = Number(env.GRAPH_REFRESH_HOURS);
  return (Number.isFinite(h) && h >= 1 && h <= 24 * 30 ? h : GRAPH_REFRESH_HOURS_DEFAULT) * 36e5;
}

// Only these outward codes (switched_off and circuit_open: a refusal before any request). A ConnectorError of another kind (forbidden, timeout, bad_response, host_refused) is folded in.
const CODE = { auth: 'auth', forbidden: 'auth', not_found: 'not_found', rate_limited: 'rate_limited', not_configured: 'not_configured', switched_off: 'switched_off', circuit_open: 'circuit_open' };
const outward = e => {
  if (e instanceof ConnectorError && e.code === 'not_configured') return e;
  const code = e instanceof ConnectorError ? CODE[e.code] || 'upstream' : 'upstream';
  return new ConnectorError(code, { status: e?.status || 0, provider: P, op: e?.op || '' });
};
const object = (v, op) => { if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ConnectorError('bad_response', { provider: P, op }); return v; };

export function graphClient(env = {}, deps = {}) {
  const cfg = graphConfig({ ...env, DIRECTORY_SOURCE: 'graph' }); // the client itself never depends on the selector
  if (cfg.status !== 'on') throw notConfigured(P, cfg.needs);
  const tenant = graphTenantOf(env), d = { env, ...deps }; // env names the egress switches (ATLAS_EGRESS_OFF=graph)
  const mint = async () => {
    const j = await connectorFetch(d, { provider: P, op: 'token', rule: 'dynamics-token', maxRetries: 1, url: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
      init: { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: form({ grant_type: 'client_credentials', client_id: val(env, 'GRAPH_CLIENT_ID'), client_secret: val(env, 'GRAPH_CLIENT_SECRET'), scope: 'https://graph.microsoft.com/.default' }) } });
    return { token: j?.access_token, expiresIn: j?.expires_in };
  };
  const call = async (op, path, select) => {
    const token = await getToken(d, { provider: P, tenant, mint });
    try { return await connectorFetch(d, { provider: P, op, rule: 'graph', maxRetries: 1, url: `${BASE}${path}?$select=${select}`, init: { method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } } }); }
    catch (e) { if (e.code === 'auth') dropToken(d, P, tenant); throw e; }
  };
  const need = (oid, op) => { if (typeof oid !== 'string' || !GUID.test(oid)) throw new ConnectorError('not_found', { provider: P, op }); return oid.toLowerCase(); };
  const run = async f => { try { return await f(); } catch (e) { throw outward(e); } };
  return {
    // The person's own record: the admin connection test and the first half of lookup.
    getUser: oid => run(async () => {
      const u = object(await call('users.get', need(oid, 'users.get'), USER_SELECT), 'users.get');
      // upn: kept apart so a caller can check that this oid owns an address (mail or userPrincipalName), as the directory row key needs.
      return { name: str(u.displayName, 100), givenName: str(u.givenName, 40), title: str(u.jobTitle, 100), mail: validEmail(u.mail) || validEmail(u.userPrincipalName) || '',
        upn: validEmail(u.userPrincipalName) };
    }),
    // The person's manager, or null when there is none (Graph answers 404 for a user without one).
    getManager: oid => run(async () => {
      let m; try { m = object(await call('users.manager', need(oid, 'users.manager') + '/manager', MANAGER_SELECT), 'users.manager'); }
      catch (e) { if (e.code === 'not_found') return null; throw e; }
      return { name: str(m.displayName, 100), email: validEmail(m.mail) || validEmail(m.userPrincipalName) || '' };
    }),
    async lookup(oid) {
      const user = await this.getUser(oid), mgr = await this.getManager(oid);
      return { ...user, managerName: mgr?.name || '', managerEmail: mgr?.email || '' };
    },
  };
}

// The admin "Test connection": one token fetch and one read of the admin's own record. { refuse } or { run(deps) } like crmTestPlan.
export function graphTestPlan(env = {}, subject = '') {
  const cfg = graphConfig(env);
  if (cfg.status !== 'on') return { refuse: { status: 503, body: { error: 'Microsoft Graph is not connected.', status: 'BLOCKED_EXTERNAL', needs: cfg.status === 'off' ? ['DIRECTORY_SOURCE'] : cfg.needs } } };
  const m = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(String(subject || ''));
  if (!m || m[1].toLowerCase() !== graphTenantOf(env)) return { refuse: { status: 403, body: { error: 'The Graph test reads the signed-in admin from the Graph tenant.', code: 'graph_tenant' } } };
  return { async run(deps) {
    const t0 = Date.now();
    try { await graphClient(env, deps).getUser(m[2].toLowerCase()); return { status: 200, body: { ok: true, ms: Date.now() - t0 }, headers: {} }; }
    catch (e) { return { status: 200, body: { ok: false, code: outward(e).code }, headers: {} }; }
  } };
}
