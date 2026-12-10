// ATL-121: Dynamics 365 Sales through the Dataverse Web API v9.2. Server to server: Entra client credentials, one Dataverse
// application user with a custom security role (no paid licence). Settings: DYNAMICS_URL (https://<org>.crm*.dynamics.com),
// DYNAMICS_TENANT_ID, DYNAMICS_CLIENT_ID and the secret DYNAMICS_CLIENT_SECRET.
// Verified (design note ATL-120): Web API v9.2, scope `<env-url>/.default`, `accounts` and `annotations` (`notetext`).
// UNVERIFIED: the `opportunities` entity set name (a Sales table, not in the base entity reference): confirm on the customer's
// /api/data/v9.2/. Also UNVERIFIED because they were not read from an official page: the opportunity columns (statecode 0 open,
// 1 won, 2 lost; stepname; estimatedclosedate; actualclosedate; estimatedvalue; _parentaccountid_value), the expands
// `owninguser($select=internalemailaddress)`, `transactioncurrencyid($select=isocurrencycode)` and `parentaccountid($select=name)` (the
// account name on an opportunity: the navigation property name is UNVERIFIED), the annotation bind name
// `objectid_opportunity@odata.bind` and the main.aspx record link.
import { connectorFetch, getToken, dropToken, baseUrl, requireWrite, notConfigured, notFound, listOf, urlOk, val, qs, form } from './http.js';
import { normaliseAccount, normaliseOpportunity, clampLimit, GUID, noteText } from './model.js';
import { str } from '../util.js';

const P = 'dynamics', API = '/api/data/v9.2', FORMATTED = 'OData.Community.Display.V1.FormattedValue';
const ACCOUNT = { $select: 'accountid,name,websiteurl,address1_country,industrycode', $expand: 'owninguser($select=internalemailaddress)' };
const OPP = { $select: 'opportunityid,name,statecode,stepname,estimatedclosedate,actualclosedate,estimatedvalue,description,_parentaccountid_value', $expand: 'transactioncurrencyid($select=isocurrencycode),parentaccountid($select=name)' };
const STATE = { 1: 'won', 2: 'lost' };
const lit = s => s.replace(/'/g, "''"); // OData: a single quote inside a string literal is doubled

export default {
  id: P, label: 'Dynamics 365 Sales',
  validId: id => GUID.test(String(id ?? '')),
  needs(env) {
    return [!urlOk(P, val(env, 'DYNAMICS_URL')) && 'DYNAMICS_URL', !GUID.test(val(env, 'DYNAMICS_TENANT_ID')) && 'DYNAMICS_TENANT_ID',
      !val(env, 'DYNAMICS_CLIENT_ID') && 'DYNAMICS_CLIENT_ID', !val(env, 'DYNAMICS_CLIENT_SECRET') && 'DYNAMICS_CLIENT_SECRET'].filter(Boolean);
  },
  client(env, deps) {
    if (!val(env, 'DYNAMICS_URL')) throw notConfigured(P, this.needs(env));
    const base = baseUrl(P, val(env, 'DYNAMICS_URL')); // host_refused outside *.crm*.dynamics.com
    const missing = this.needs(env).filter(n => n !== 'DYNAMICS_URL');
    if (missing.length) throw notConfigured(P, missing);
    const tenant = val(env, 'DYNAMICS_TENANT_ID');
    const mint = async () => {
      const j = await connectorFetch(deps, { provider: P, op: 'token', rule: 'dynamics-token', url: `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`,
        init: { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: form({ grant_type: 'client_credentials', client_id: val(env, 'DYNAMICS_CLIENT_ID'), client_secret: val(env, 'DYNAMICS_CLIENT_SECRET'), scope: base + '/.default' }) } });
      return { token: j?.access_token, expiresIn: j?.expires_in };
    };
    const call = async (op, path, query, init = {}) => {
      const token = await getToken(deps, { provider: P, tenant, mint });
      const headers = { Authorization: `Bearer ${token}`, 'OData-Version': '4.0', 'OData-MaxVersion': '4.0', Accept: 'application/json', Prefer: `odata.include-annotations="${FORMATTED}"`, ...init.headers };
      try { return await connectorFetch(deps, { provider: P, op, url: base + API + path + (query ? '?' + query : ''), init: { ...init, headers } }); }
      catch (e) { if (e.code === 'auth') dropToken(deps, P, tenant); throw e; }
    };
    const link = (etn, id) => `${base}/main.aspx?etn=${etn}&id=${id}&pagetype=entityrecord`;
    const account = r => r && normaliseAccount(P, { id: r.accountid, name: r.name, domain: r.websiteurl, industry: r[`industrycode@${FORMATTED}`], country: r.address1_country, ownerEmail: r.owninguser?.internalemailaddress, url: r.accountid && link('account', r.accountid) });
    const opportunity = r => r && normaliseOpportunity(P, { id: r.opportunityid, accountRef: r._parentaccountid_value, accountName: r.parentaccountid?.name, name: r.name, stage: r.stepname, status: STATE[r.statecode] || 'open',
      closeDate: r.actualclosedate || r.estimatedclosedate, amount: r.estimatedvalue, currency: r.transactioncurrencyid?.isocurrencycode, description: r.description, url: r.opportunityid && link('opportunity', r.opportunityid) });
    const need = (id, op) => { if (!GUID.test(String(id ?? ''))) throw notFound(P, op); return String(id); };

    return {
      async searchAccounts(q, { limit } = {}) {
        const text = str(q, 100);
        const j = await call('accounts.search', '/accounts', qs({ ...ACCOUNT, $top: clampLimit(limit), $filter: text && `contains(name,'${lit(text)}')` }));
        return listOf(j?.value, P, 'accounts.search').map(account).filter(Boolean);
      },
      async getAccount(id) {
        const a = account(await call('accounts.get', `/accounts(${need(id, 'accounts.get')})`, qs(ACCOUNT)));
        if (!a) throw notFound(P, 'accounts.get');
        return a;
      },
      async searchOpportunities({ q, accountId, limit } = {}) {
        const parts = [], text = str(q, 100);
        if (text) parts.push(`contains(name,'${lit(text)}')`);
        if (accountId !== undefined && accountId !== '') parts.push(`_parentaccountid_value eq ${need(accountId, 'opportunities.search')}`);
        const j = await call('opportunities.search', '/opportunities', qs({ ...OPP, $top: clampLimit(limit), $filter: parts.join(' and ') }));
        return listOf(j?.value, P, 'opportunities.search').map(opportunity).filter(Boolean);
      },
      async getOpportunity(id) {
        const o = opportunity(await call('opportunities.get', `/opportunities(${need(id, 'opportunities.get')})`, qs(OPP)));
        if (!o) throw notFound(P, 'opportunities.get');
        return o;
      },
      // Not wired to any route in ATL-120/121. A note on the opportunity: subject and notetext, bound to the opportunity.
      async addOpportunityNote(id, text) {
        requireWrite(env, P, 'notes.write');
        const oid = need(id, 'notes.write');
        await call('notes.write', '/annotations', '', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subject: 'ATLAS', notetext: noteText(text), 'objectid_opportunity@odata.bind': `/opportunities(${oid})` }) });
        return { ok: true };
      },
    };
  },
};
