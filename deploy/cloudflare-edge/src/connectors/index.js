// ATL-120: the connector registry. One CRM per deployment, chosen by CRM_PROVIDER (dynamics | salesforce | hubspot | odoo | rest).
// There is no automatic fallback: a provider that is configured but not selected is ignored, and a selected one that is not
// ready is BLOCKED_EXTERNAL with the setting NAMES still missing (never a value), the same shape as the Teams and DNA connectors.
import dynamics from './dynamics.js';
import salesforce from './salesforce.js';
import hubspot from './hubspot.js';
import odoo from './odoo.js';
import rest from './rest.js';
import { ConnectorError, notConfigured, val, withDefaults } from './http.js';
import { GUID, SF_ID, NUMERIC_ID } from './model.js';

export const PROVIDERS = Object.freeze({ dynamics, salesforce, hubspot, odoo, rest });
const NAMES = Object.keys(PROVIDERS).join(', ');

// Read capabilities always; notes.write only when CRM_WRITE_ENABLED is exactly 1 and the provider can write. The only route that writes is the approved CRM note (ATL-123, app.js, crmNoteSendPlan).
const capabilitiesOf = (p, env) => p.capabilities ? p.capabilities(env) : ['accounts.read', 'opportunities.read', ...(env?.CRM_WRITE_ENABLED === '1' ? ['notes.write'] : [])];

// One CRM per deployment. When several Entra tenants are allowed, CRM_TENANT must name the one the CRM belongs to; otherwise a person in
// any allowed tenant could read another tenant's accounts and opportunities (review M2).
const tenantsOf = env => String(env.ENTRA_TENANTS || '').toLowerCase().split(',').map(t => t.trim()).filter(Boolean);
export function crmTenantNeeds(env = {}) { return tenantsOf(env).length > 1 && !String(env.CRM_TENANT || '').trim() ? ['CRM_TENANT'] : []; }

export function crmStatus(env = {}) {
  const id = val(env, 'CRM_PROVIDER').toLowerCase();
  if (!id) return { provider: '', status: 'off', reason: 'CRM_PROVIDER is not set.', needs: [], capabilities: [] };
  const p = Object.hasOwn(PROVIDERS, id) ? PROVIDERS[id] : null;
  if (!p) return { provider: id.slice(0, 32), status: 'BLOCKED_EXTERNAL', reason: `CRM_PROVIDER must be one of ${NAMES}.`, needs: ['CRM_PROVIDER'], capabilities: [] };
  const needs = [...p.needs(env), ...crmTenantNeeds(env)];
  if (needs.length) return { provider: id, status: 'BLOCKED_EXTERNAL', reason: `Not configured or not accepted: ${needs.join(', ')}.`, needs, capabilities: [] };
  return { provider: id, status: 'on', reason: '', needs: [], capabilities: capabilitiesOf(p, env) };
}

// The selected adapter's client, or a not_configured ConnectorError whose `needs` lists the setting names.
export function crmClient(env = {}, deps = {}) {
  const s = crmStatus(env);
  if (s.status !== 'on') throw notConfigured(s.provider, s.needs);
  return PROVIDERS[s.provider].client(env, withDefaults({ env, ...deps })); // env names the egress switches (ATLAS_EGRESS_OFF)
}

// ATL-122: a stored CRM account reference ({ provider, id }) is checked against the adapter's own id shape, so a crafted id never
// reaches a later URL or query. Pure: no settings, no network, and a provider that is not the selected one is still known. The
// generic REST adapter has no fixed id shape; it takes the same bounded printable text the normalised model keeps.
const ID_SHAPE = { dynamics: v => GUID.test(v), salesforce: v => SF_ID.test(v), hubspot: v => NUMERIC_ID.test(v), odoo: v => NUMERIC_ID.test(v),
  rest: v => v.length >= 1 && v.length <= 128 && !/[\u0000-\u001f\u007f]/.test(v) && v === v.trim() };
export function validCrmRef(ref) {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref) || typeof ref.provider !== 'string' || typeof ref.id !== 'string') return null;
  if (!Object.hasOwn(PROVIDERS, ref.provider) || !ID_SHAPE[ref.provider](ref.id)) return null;
  return { provider: ref.provider, id: ref.id };
}

export { ConnectorError };
