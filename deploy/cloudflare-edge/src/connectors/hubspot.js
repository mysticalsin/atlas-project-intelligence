// ATL-121: HubSpot through a service key (legacy private apps are gone for existing accounts since 26 Oct 2026). One secret,
// HUBSPOT_SERVICE_KEY, sent as `Authorization: Bearer`, with per-object scopes granted by the HubSpot admin. REST only.
// Verified (design note ATL-120): date-versioned API, latest 2026-09 (v1 to v4 lose support September 2027), search at
// POST /crm/objects/{version}/{object}/search, 5 search requests per second, 200 per page.
// UNVERIFIED (not on a page the research agent confirmed): CONTAINS_TOKEN with `*word*` wildcards matching a name fragment; the
// `hs_object_id GT 0` list-everything filter; the `associations.company` search filter; that `?associations=companies` on a GET
// returns associations.companies.results[].id; association type id 214 (note to deal, HUBSPOT_DEFINED) instead of the default
// association; that closedwon and closedlost are the stage ids of the account's pipeline (custom pipelines use other ids, those
// deals read as open). No portal id is configured, so a record url is empty. The account name is omitted on purpose: it would cost a second read (the
// company by association id) on every search, so a HubSpot opportunity prefills without a prospect name.
import { connectorFetch, withDefaults, requireWrite, notConfigured, notFound, listOf, val } from './http.js';
import { normaliseAccount, normaliseOpportunity, clampLimit, NUMERIC_ID, noteHtml } from './model.js';
import { str } from '../util.js';

const P = 'hubspot', V = '2026-09', BASE = 'https://api.hubapi.com', OBJ = `/crm/objects/${V}`;
const COMPANY_PROPS = ['name', 'domain', 'industry', 'country'];
const DEAL_PROPS = ['dealname', 'dealstage', 'closedate', 'amount', 'deal_currency_code', 'description'];
const NOTE_TO_DEAL = 214;

const contains = (property, q) => str(q, 100).split(' ').map(w => w.replace(/\*/g, '')).filter(Boolean).slice(0, 5).map(w => ({ propertyName: property, operator: 'CONTAINS_TOKEN', value: `*${w}*` }));
const filterGroups = filters => [{ filters: filters.length ? filters : [{ propertyName: 'hs_object_id', operator: 'GT', value: '0' }] }];

export default {
  id: P, label: 'HubSpot',
  validId: id => NUMERIC_ID.test(String(id ?? '')),
  needs: env => (val(env, 'HUBSPOT_SERVICE_KEY') ? [] : ['HUBSPOT_SERVICE_KEY']),
  client(env, deps) {
    const key = val(env, 'HUBSPOT_SERVICE_KEY');
    if (!key) throw notConfigured(P, ['HUBSPOT_SERVICE_KEY']);
    const call = (op, path, init = {}) => connectorFetch(deps, { provider: P, op, url: BASE + path, init: { ...init, headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', ...init.headers } } });
    const search = (op, object, body) => call(op, `${OBJ}/${object}/search`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(j => listOf(j?.results, P, op));
    const account = r => r && normaliseAccount(P, { id: r.id, name: r.properties?.name, domain: r.properties?.domain, industry: r.properties?.industry, country: r.properties?.country });
    const opportunity = r => r && normaliseOpportunity(P, { id: r.id, accountRef: r.associations?.companies?.results?.[0]?.id, name: r.properties?.dealname, stage: r.properties?.dealstage,
      status: r.properties?.dealstage === 'closedwon' ? 'won' : r.properties?.dealstage === 'closedlost' ? 'lost' : 'open', closeDate: r.properties?.closedate, amount: r.properties?.amount,
      currency: r.properties?.deal_currency_code, description: r.properties?.description });
    const need = (id, op) => { if (!NUMERIC_ID.test(String(id ?? ''))) throw notFound(P, op); return String(id); };
    const get = (op, object, id, query) => call(op, `${OBJ}/${object}/${need(id, op)}?${query}`);

    return {
      async searchAccounts(q, { limit } = {}) {
        const rows = await search('accounts.search', 'companies', { filterGroups: filterGroups(contains('name', q)), properties: COMPANY_PROPS, limit: clampLimit(limit) });
        return rows.map(account).filter(Boolean);
      },
      async getAccount(id) {
        const a = account(await get('accounts.get', 'companies', id, 'properties=' + COMPANY_PROPS.join(',')));
        if (!a) throw notFound(P, 'accounts.get');
        return a;
      },
      async searchOpportunities({ q, accountId, limit } = {}) {
        const filters = contains('dealname', q);
        if (accountId !== undefined && accountId !== '') filters.push({ propertyName: 'associations.company', operator: 'EQ', value: need(accountId, 'opportunities.search') });
        const rows = await search('opportunities.search', 'deals', { filterGroups: filterGroups(filters), properties: DEAL_PROPS, limit: clampLimit(limit) });
        return rows.map(opportunity).filter(Boolean);
      },
      async getOpportunity(id) {
        const o = opportunity(await get('opportunities.get', 'deals', id, 'properties=' + DEAL_PROPS.join(',') + '&associations=companies'));
        if (!o) throw notFound(P, 'opportunities.get');
        return o;
      },
      // Not wired to any route in ATL-120/121. A note (object 0-46) associated to the deal.
      async addOpportunityNote(id, text) {
        requireWrite(env, P, 'notes.write');
        const did = need(id, 'notes.write');
        await call('notes.write', `${OBJ}/notes`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
          properties: { hs_note_body: noteHtml(text), hs_timestamp: new Date(withDefaults(deps).now()).toISOString() },
          associations: [{ to: { id: did }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: NOTE_TO_DEAL }] }] }) });
        return { ok: true };
      },
    };
  },
};
