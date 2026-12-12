// ATL-120/121: the pure parts of the CRM routes. app.js owns identity, role, tenant, origin/CSRF and the rate limiter, and calls
// these for the rest. Nothing here reads the request body, writes anything or reaches the network except through `run`.
//   integrationsReport(env)   GET /api/admin/integrations: statuses only, no network call
//   crmTestPlan(env)          POST /api/admin/integrations/crm/test: one searchAccounts('', {limit: 1}) -> {ok, ms} | {ok: false, code}
//   crmReadPlan(kind, url, env)  GET /api/crm/accounts and /api/crm/opportunities: normalised items only
//   crmPublicStatus(env)      GET /api/crm/status: { status, provider, write } from config only (ATL-122)
//   crmOutcomePlan(ref, env)  GET /api/library/bids/:id/crm: one getOpportunity -> stage and won/lost/open (ATL-122)
//   crmNoteSendPlan(ref, text, env)  POST /api/library/bids/:id/crm-note: exactly one addOpportunityNote, never retried (ATL-123)
// A plan is { refuse: {status, body} } (nothing was spent) or { run(deps) } (the caller spends the rate limit, then runs it).
import { crmClient, crmStatus, crmTenantNeeds } from './index.js';
import { ConnectorError } from './http.js';
import { clampLimit } from './model.js';
import { pushConfig, dnaConfig } from '../profile.js';
import { teamsStatus } from '../teams.js';
import { graphConfig } from '../graph.js'; // ATL-125b
import { scimStatus } from '../scim.js';

const STATUS = { not_configured: 503, host_refused: 503, auth: 502, forbidden: 502, not_found: 404, rate_limited: 429, timeout: 504, upstream: 502, bad_response: 502 };
const MESSAGE = { not_found: 'That record was not found in the CRM.', rate_limited: 'The CRM asked ATLAS to slow down. Try again shortly.', timeout: 'The CRM did not answer in time.' };

// Only the code leaves: never a body, an address, a query or a key (ConnectorError carries none of them).
export function failure(e) {
  const code = e instanceof ConnectorError ? e.code : 'upstream';
  return { status: STATUS[code] || 502, body: { error: MESSAGE[code] || 'The CRM could not be read.', code }, headers: code === 'rate_limited' ? { 'Retry-After': '10' } : {} };
}

const blocked = s => ({ status: 503, body: { error: 'The CRM is not connected.', status: 'BLOCKED_EXTERNAL', provider: s.provider, reason: s.reason, needs: s.needs.length ? s.needs : ['CRM_PROVIDER'] } });

// The CRM serves exactly one tenant: CRM_TENANT when set, else the only allowed tenant. null when `tenant` may use it (review M2).
export function crmTenantRefusal(env = {}, tenant = '') {
  if (crmTenantNeeds(env).length) return { status: 503, body: { error: 'The CRM is not connected.', status: 'BLOCKED_EXTERNAL', reason: 'Several tenants are allowed; CRM_TENANT names the one the CRM belongs to.', needs: ['CRM_TENANT'] } };
  const owner = String(env.CRM_TENANT || '').trim().toLowerCase();
  if (owner && String(tenant || '').toLowerCase() !== owner) return { status: 403, body: { error: 'The CRM belongs to another tenant.', code: 'crm_tenant' } };
  return null;
}

export function integrationsReport(env = {}) {
  return {
    crm: crmStatus(env),
    teams: { status: teamsStatus(env) === 'connected' ? 'on' : 'BLOCKED_EXTERNAL', needs: ['TEAMS_APP_ID', 'TEAMS_TENANT_ID', 'TEAMS_BOT_SECRET'].filter(k => !env[k]) },
    directory: { push: pushConfig(env), pull: dnaConfig(env) },
    graph: graphConfig(env), // ATL-125b
    provisioning: scimStatus(env), // ATL-125b
  };
}

export function crmTestPlan(env = {}) {
  const s = crmStatus(env);
  if (s.status !== 'on') return { refuse: blocked(s) };
  return { async run(deps) {
    const t0 = Date.now();
    try { await crmClient(env, deps).searchAccounts('', { limit: 1 }); return { status: 200, body: { ok: true, ms: Date.now() - t0 }, headers: {} }; }
    catch (e) { return { status: 200, body: { ok: false, code: failure(e).body.code }, headers: {} }; }
  } };
}

export function crmReadPlan(kind, url, env = {}) {
  const s = crmStatus(env);
  if (s.status !== 'on') return { refuse: blocked(s) };
  const q = url.searchParams.get('q') ?? '';
  if (q.length > 100) return { refuse: { status: 400, body: { error: 'The search text is at most 100 characters.' } } };
  const limit = clampLimit(url.searchParams.get('limit')), accountId = url.searchParams.get('accountId') ?? undefined;
  return { async run(deps) {
    try {
      const c = crmClient(env, deps);
      return { status: 200, body: { items: kind === 'accounts' ? await c.searchAccounts(q, { limit }) : await c.searchOpportunities({ q, accountId, limit }) }, headers: {} };
    } catch (e) { return failure(e); }
  } };
}

// ---- ATL-122/123 ------------------------------------------------------------------------------------------------------------------------
// Config only: no CRM call and no rate-limit spend. `write` is 'approval' only when the CRM is on, CRM_WRITE_ENABLED is exactly 1 and the
// provider can write (the generic REST adapter never can); otherwise 'off'. `status` is on | off | BLOCKED_EXTERNAL, as in the admin report.
export function crmPublicStatus(env = {}) {
  const s = crmStatus(env);
  return { status: s.status, provider: s.provider, write: s.status === 'on' && s.capabilities.includes('notes.write') ? 'approval' : 'off' };
}

// A ref stored on a bid names the provider that was connected when it was saved: if the deployment now uses another CRM, it is not read or written.
const changed = (ref, s) => (ref?.provider !== s.provider ? { status: 409, body: { error: 'This bid points at a different CRM than the connected one.', code: 'crm_changed' } } : null);

export function crmOutcomePlan(ref, env = {}) {
  const s = crmStatus(env);
  if (s.status !== 'on') return { refuse: blocked(s) };
  const gone = changed(ref, s); if (gone) return { refuse: gone };
  return { async run(deps) {
    try {
      const o = await crmClient(env, deps).getOpportunity(ref.id);
      return { status: 200, body: { provider: o.ref.provider, id: o.ref.id, name: o.name, stage: o.stage, status: o.status, closeDate: o.closeDate, url: o.url }, headers: {} };
    } catch (e) { return failure(e); }
  } };
}

// The only caller of addOpportunityNote. The text is whatever the library built; the Worker route has already compared the approved digest to it.
// One call. A write is never retried (connectorFetch does not retry a `.write` op) and a failure is the code only.
// `stored` (swarm/once, never sent to the browser): 'yes' when the CRM accepted the note, 'no' when it certainly stored nothing, 'unknown' when the
// answer cannot tell. The Worker releases its send lock only on 'no', so an unknown outcome is never followed at once by a second copy.
export function crmNoteSendPlan(ref, text, env = {}) {
  const s = crmStatus(env);
  if (s.status !== 'on') return { refuse: blocked(s) };
  if (env.CRM_WRITE_ENABLED !== '1') return { refuse: writeOff() };
  if (!s.capabilities.includes('notes.write')) return { refuse: { status: 503, body: { error: 'The connected CRM is read only: ATLAS cannot add a note.', code: 'read_only' } } };
  const gone = changed(ref, s); if (gone) return { refuse: gone };
  return { async run(deps) {
    try { await crmClient(env, deps).addOpportunityNote(ref.id, text); return { status: 200, body: { ok: true, at: new Date(deps?.now ? deps.now() : Date.now()).toISOString() }, headers: {}, stored: 'yes' }; }
    catch (e) { const f = failure(e); return { ...f, body: { ok: false, ...f.body }, stored: noteMayBeStored(e) ? 'unknown' : 'no' }; }
  } };
}
// Could the CRM hold the note after this error? Only the write call itself can have reached it: an error before it (the token, the id check, the
// write switch, the host rule) stored nothing, and neither did an HTTP refusal (3xx: redirects are never followed; 4xx). No answer (a timeout, a
// dropped connection), a 5xx, or a 2xx whose body could not be read leave it unknown. Anything that is not a ConnectorError: unknown.
export function noteMayBeStored(e) {
  if (!(e instanceof ConnectorError)) return true;
  if (e.op !== 'notes.write') return false;
  if (!e.status) return e.code === 'timeout' || e.code === 'upstream';
  return e.status >= 500 || (e.status >= 200 && e.status < 300);
}
export const writeOff = () => ({ status: 503, body: { error: 'CRM write-back is off. The deployment setting CRM_WRITE_ENABLED must be 1.', setting: 'CRM_WRITE_ENABLED' } });
