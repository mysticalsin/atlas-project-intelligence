// ATL-121: Odoo 19+ through the JSON-2 API: POST ${ODOO_URL}/json/2/<model>/<method>, `Authorization: bearer <key>`, optional
// `X-Odoo-Database`. Named arguments only (the JSON body is the keyword arguments). Settings: ODOO_URL, the secret ODOO_API_KEY
// and optionally ODOO_DATABASE. The customer needs the Custom plan, and API keys expire within 3 months (rotate the secret).
// No XML-RPC and no JSON-RPC: both are removed on Odoo Online 21.1 and Odoo 22.
// Verified (design note ATL-120): the JSON-2 path and bearer key. UNVERIFIED: `message_post` for a note (forum); the
// `subtype_xmlid: mail.mt_note` internal-note subtype; plan gating on-premise; won = probability 100 (stage_id.is_won is not a
// readable field, so a won stage that leaves probability below 100 reads as open); lost = an archived lead (active false, which
// is why the search adds ['active','in',[true,false]]); `ilike` wildcard handling of % and _ inside the query (the domain is data,
// never parsed as SQL by ATLAS); the record links /odoo/res.partner/<id> and /odoo/crm.lead/<id>; company_currency as a
// many2one to res.currency whose name is the ISO code; the owner email (user_id gives a name only) is left empty. The account name is partner_id's display name (it can carry a
// parent company or contact depending on the Odoo setup: UNVERIFIED).
import { connectorFetch, baseUrl, requireWrite, notConfigured, notFound, listOf, urlOk, val } from './http.js';
import { normaliseAccount, normaliseOpportunity, clampLimit, NUMERIC_ID, noteHtml } from './model.js';
import { str } from '../util.js';

const P = 'odoo', DB = /^[A-Za-z0-9_.-]{1,64}$/;
const PARTNER_FIELDS = ['id', 'name', 'website', 'industry_id', 'country_id'];
const LEAD_FIELDS = ['id', 'name', 'partner_id', 'stage_id', 'probability', 'active', 'date_deadline', 'expected_revenue', 'company_currency', 'description'];
const m2o = v => (Array.isArray(v) ? v : []); // [id, display name] or false
const text = v => (typeof v === 'string' ? v.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() : '');

export default {
  id: P, label: 'Odoo',
  validId: id => NUMERIC_ID.test(String(id ?? '')),
  needs(env) {
    return [!urlOk(P, val(env, 'ODOO_URL')) && 'ODOO_URL', !val(env, 'ODOO_API_KEY') && 'ODOO_API_KEY', val(env, 'ODOO_DATABASE') && !DB.test(val(env, 'ODOO_DATABASE')) && 'ODOO_DATABASE'].filter(Boolean);
  },
  client(env, deps) {
    if (!val(env, 'ODOO_URL')) throw notConfigured(P, this.needs(env));
    const base = baseUrl(P, val(env, 'ODOO_URL')); // host_refused for http, credentials, a port, or a private, loopback or link-local host
    const missing = this.needs(env).filter(n => n !== 'ODOO_URL');
    if (missing.length) throw notConfigured(P, missing);
    const headers = { Authorization: `bearer ${val(env, 'ODOO_API_KEY')}`, 'Content-Type': 'application/json; charset=utf-8', Accept: 'application/json', ...(val(env, 'ODOO_DATABASE') && { 'X-Odoo-Database': val(env, 'ODOO_DATABASE') }) };
    const rpc = (op, model, method, args) => connectorFetch(deps, { provider: P, op, url: `${base}/json/2/${model}/${method}`, init: { method: 'POST', headers, body: JSON.stringify(args) } });
    const rows = async (...a) => listOf(await rpc(...a), P, a[0]);
    const account = r => r && normaliseAccount(P, { id: r.id, name: r.name, domain: r.website || '', industry: m2o(r.industry_id)[1], country: m2o(r.country_id)[1], url: r.id && `${base}/odoo/res.partner/${r.id}` });
    const opportunity = r => r && normaliseOpportunity(P, { id: r.id, accountRef: m2o(r.partner_id)[0], accountName: m2o(r.partner_id)[1], name: r.name, stage: m2o(r.stage_id)[1], status: r.active === false ? 'lost' : Number(r.probability) >= 100 ? 'won' : 'open',
      closeDate: r.date_deadline || '', amount: r.expected_revenue, currency: m2o(r.company_currency)[1], description: text(r.description), url: r.id && `${base}/odoo/crm.lead/${r.id}` });
    const need = (id, op) => { if (!NUMERIC_ID.test(String(id ?? ''))) throw notFound(P, op); return Number(id); };
    const one = async (op, model, id, fields, map) => { const r = map((await rows(op, model, 'read', { ids: [need(id, op)], fields }))[0]); if (!r) throw notFound(P, op); return r; };

    return {
      async searchAccounts(q, { limit } = {}) {
        const name = str(q, 100);
        return (await rows('accounts.search', 'res.partner', 'search_read', { domain: [['is_company', '=', true], ...(name ? [['name', 'ilike', name]] : [])], fields: PARTNER_FIELDS, limit: clampLimit(limit), order: 'name asc' })).map(account).filter(Boolean);
      },
      getAccount: async id => one('accounts.get', 'res.partner', id, PARTNER_FIELDS, account),
      async searchOpportunities({ q, accountId, limit } = {}) {
        const name = str(q, 100), domain = [['type', '=', 'opportunity'], ['active', 'in', [true, false]]];
        if (name) domain.push(['name', 'ilike', name]);
        if (accountId !== undefined && accountId !== '') domain.push(['partner_id', '=', need(accountId, 'opportunities.search')]);
        return (await rows('opportunities.search', 'crm.lead', 'search_read', { domain, fields: LEAD_FIELDS, limit: clampLimit(limit), order: 'id desc' })).map(opportunity).filter(Boolean);
      },
      getOpportunity: async id => one('opportunities.get', 'crm.lead', id, LEAD_FIELDS, opportunity),
      // Not wired to any route in ATL-120/121. message_post on the lead, as an internal note.
      async addOpportunityNote(id, body) {
        requireWrite(env, P, 'notes.write');
        await rpc('notes.write', 'crm.lead', 'message_post', { ids: [need(id, 'notes.write')], body: noteHtml(body), message_type: 'comment', subtype_xmlid: 'mail.mt_note' });
        return { ok: true };
      },
    };
  },
};
