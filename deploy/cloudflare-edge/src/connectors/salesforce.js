// ATL-121: Salesforce through an External Client App (Connected App creation is disabled from Spring '26). OAuth client
// credentials run as one API-only integration user; no refresh token, so a token is simply minted again. Settings:
// SALESFORCE_DOMAIN (the My Domain host, e.g. acme.my.salesforce.com), SALESFORCE_CLIENT_ID and the secret SALESFORCE_CLIENT_SECRET.
// The token response's `instance_url` is never followed: every call goes to the configured domain (SSRF guard).
// Verified (design note ATL-120): External Client App, client credentials, API 68.0 (Winter '27), a ContentNote needs a
// ContentDocumentLink. UNVERIFIED (official page was blocked to the research fetcher): the REST paths
// /services/data/v68.0/query and /services/data/v68.0/sobjects/..., the token lifetime (a missing `expires_in` is treated as
// 5 minutes), that a ContentNote id is also its ContentDocumentId, that a ContentNote body is escaped HTML, and the record link
// https://<domain>/<id>. Account.Name (the relationship name on Opportunity) is UNVERIFIED. CurrencyIsoCode is not selected: it exists only in multi-currency orgs, so the currency stays empty.
import { connectorFetch, getToken, dropToken, baseUrl, requireWrite, notConfigured, notFound, listOf, urlOk, val, qs, form } from './http.js';
import { normaliseAccount, normaliseOpportunity, clampLimit, SF_ID, noteHtml } from './model.js';
import { str } from '../util.js';

const P = 'salesforce', API_VERSION = 'v68.0', API = `/services/data/${API_VERSION}`;
const ACCOUNT_SOQL = 'SELECT Id, Name, Website, Industry, BillingCountry, Owner.Email FROM Account';
const OPP_SOQL = 'SELECT Id, Name, AccountId, Account.Name, StageName, IsClosed, IsWon, CloseDate, Amount, Description FROM Opportunity';

// A SOQL string literal: backslash first, then the quote and the control characters. For LIKE, `%` and `_` are escaped too.
const ESC = { '\\': '\\\\', "'": "\\'", '"': '\\"', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\b': '\\b', '\f': '\\f' };
export const soqlString = s => String(s).replace(/[\\'"\n\r\t\b\f]/g, c => ESC[c]);
export const soqlLike = s => soqlString(s).replace(/[%_]/g, c => '\\' + c);

export default {
  id: P, label: 'Salesforce',
  validId: id => SF_ID.test(String(id ?? '')),
  needs(env) {
    return [!urlOk(P, 'https://' + val(env, 'SALESFORCE_DOMAIN')) && 'SALESFORCE_DOMAIN', !val(env, 'SALESFORCE_CLIENT_ID') && 'SALESFORCE_CLIENT_ID', !val(env, 'SALESFORCE_CLIENT_SECRET') && 'SALESFORCE_CLIENT_SECRET'].filter(Boolean);
  },
  client(env, deps) {
    const domain = val(env, 'SALESFORCE_DOMAIN');
    if (!domain) throw notConfigured(P, this.needs(env));
    const base = baseUrl(P, 'https://' + domain); // host_refused outside *.my.salesforce.com
    const missing = this.needs(env).filter(n => n !== 'SALESFORCE_DOMAIN');
    if (missing.length) throw notConfigured(P, missing);
    const mint = async () => {
      const j = await connectorFetch(deps, { provider: P, op: 'token', url: base + '/services/oauth2/token',
        init: { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: form({ grant_type: 'client_credentials', client_id: val(env, 'SALESFORCE_CLIENT_ID'), client_secret: val(env, 'SALESFORCE_CLIENT_SECRET') }) } });
      return { token: j?.access_token, expiresIn: j?.expires_in };
    };
    const call = async (op, path, init = {}) => {
      const token = await getToken(deps, { provider: P, tenant: domain, mint });
      try { return await connectorFetch(deps, { provider: P, op, url: base + path, init: { ...init, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...init.headers } } }); }
      catch (e) { if (e.code === 'auth') dropToken(deps, P, domain); throw e; }
    };
    const query = async (op, soql) => listOf((await call(op, `${API}/query?${qs({ q: soql })}`))?.records, P, op);
    const link = id => `${base}/${id}`;
    const account = r => r && normaliseAccount(P, { id: r.Id, name: r.Name, domain: r.Website, industry: r.Industry, country: r.BillingCountry, ownerEmail: r.Owner?.Email, url: r.Id && link(r.Id) });
    const opportunity = r => r && normaliseOpportunity(P, { id: r.Id, accountRef: r.AccountId, accountName: r.Account?.Name, name: r.Name, stage: r.StageName, status: r.IsWon ? 'won' : r.IsClosed ? 'lost' : 'open',
      closeDate: r.CloseDate, amount: r.Amount, description: r.Description, url: r.Id && link(r.Id) });
    const need = (id, op) => { if (!SF_ID.test(String(id ?? ''))) throw notFound(P, op); return String(id); }; // an id is alphanumeric, so it can never close a SOQL string
    const one = async (op, soql, map) => { const r = map((await query(op, soql))[0]); if (!r) throw notFound(P, op); return r; };

    return {
      async searchAccounts(q, { limit } = {}) {
        const text = str(q, 100);
        return (await query('accounts.search', `${ACCOUNT_SOQL}${text ? ` WHERE Name LIKE '%${soqlLike(text)}%'` : ''} ORDER BY Name LIMIT ${clampLimit(limit)}`)).map(account).filter(Boolean);
      },
      getAccount: async id => one('accounts.get', `${ACCOUNT_SOQL} WHERE Id = '${need(id, 'accounts.get')}' LIMIT 1`, account),
      async searchOpportunities({ q, accountId, limit } = {}) {
        const where = [], text = str(q, 100);
        if (text) where.push(`Name LIKE '%${soqlLike(text)}%'`);
        if (accountId !== undefined && accountId !== '') where.push(`AccountId = '${need(accountId, 'opportunities.search')}'`);
        return (await query('opportunities.search', `${OPP_SOQL}${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY CloseDate DESC LIMIT ${clampLimit(limit)}`)).map(opportunity).filter(Boolean);
      },
      getOpportunity: async id => one('opportunities.get', `${OPP_SOQL} WHERE Id = '${need(id, 'opportunities.get')}' LIMIT 1`, opportunity),
      // Not wired to any route in ATL-120/121. Two writes: a ContentNote (base64 Content), then a ContentDocumentLink to the opportunity.
      async addOpportunityNote(id, text) {
        requireWrite(env, P, 'notes.write');
        const oid = need(id, 'notes.write'), json = { 'Content-Type': 'application/json' };
        const note = await call('notes.write', `${API}/sobjects/ContentNote`, { method: 'POST', headers: json, body: JSON.stringify({ Title: 'ATLAS: matching stories', Content: btoa(Array.from(new TextEncoder().encode(noteHtml(text)), b => String.fromCharCode(b)).join('')) }) });
        if (typeof note?.id !== 'string' || !SF_ID.test(note.id)) throw notFound(P, 'notes.write');
        await call('notes.write', `${API}/sobjects/ContentDocumentLink`, { method: 'POST', headers: json, body: JSON.stringify({ ContentDocumentId: note.id, LinkedEntityId: oid, ShareType: 'V' }) });
        return { ok: true };
      },
    };
  },
};
