// ATL-121: a generic, READ-ONLY REST adapter for a CRM none of the others cover. The admin supplies the shape; ATLAS never
// writes. Settings: CRM_REST_BASE (https), CRM_REST_ACCOUNTS_PATH, optionally CRM_REST_OPPORTUNITIES_PATH, the secret
// CRM_REST_TOKEN, optionally CRM_REST_AUTH_HEADER (default Authorization), and CRM_REST_FIELD_MAP.
//   Requests: GET <base><path>?q=<text>&limit=<n> (opportunities also &accountId=<id>); GET <base><path>/<id> for one record.
//   Auth: with Authorization the token is sent as `Bearer <token>` unless it already starts with Bearer or Basic; any other
//   header name carries the raw token.
//   CRM_REST_FIELD_MAP, JSON: { "accounts": { "root": "data.items", "id": "uid", "name": "title", ... },
//                               "opportunities": { "root": "data.items", "id": "uid", "accountId": "org.uid", ... } }
//   Only dotted paths ([A-Za-z0-9_$-] segments, at most 8, never __proto__, constructor or prototype). `root` is where the list
//   sits in a search response (omit it when the response is the list). A get response is read as one record, unwrapped.
//   accounts keys: id, name (required) domain industry country ownerEmail url. opportunities keys: id, name (required), accountId, accountName,
//   stage, status, closeDate, amount, currency, description, url. A status reads won/closed won and lost/closed lost; anything else is open.
// UNVERIFIED: this is an ATLAS-defined contract (q, limit, accountId query names), not any vendor's; the target API must
// accept it, or sit behind a thin shim IT provides.
import { connectorFetch, ConnectorError, baseUrl, notConfigured, notFound, listOf, urlOk, val, qs } from './http.js';
import { normaliseAccount, normaliseOpportunity, clampLimit } from './model.js';
import { str } from '../util.js';

const P = 'rest';
const PATH = /^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+){0,7}$/, UNSAFE = new Set(['__proto__', 'constructor', 'prototype']);
const ACCOUNT_KEYS = ['root', 'id', 'name', 'domain', 'industry', 'country', 'ownerEmail', 'url'];
const OPP_KEYS = ['root', 'id', 'accountId', 'accountName', 'name', 'stage', 'status', 'closeDate', 'amount', 'currency', 'description', 'url'];
const HEADER = /^[A-Za-z0-9-]{1,64}$/, HEADER_REFUSED = new Set(['host', 'content-length', 'content-type', 'accept', 'cookie', 'set-cookie', 'transfer-encoding', 'connection', 'upgrade', 'expect', 'te']);
const REC_ID = /^[A-Za-z0-9._~:-]{1,128}$/;

const okPath = p => typeof p === 'string' && PATH.test(p) && !p.split('.').some(s => UNSAFE.has(s));
function section(s, keys, required) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
  if (Object.keys(s).some(x => !keys.includes(x) || !okPath(s[x])) || required.some(x => !s[x])) return null;
  return { ...s };
}
function fieldMap(raw, needOpps) {
  let m; try { m = JSON.parse(String(raw || '')); } catch { return null; }
  if (!m || typeof m !== 'object' || Array.isArray(m) || Object.keys(m).some(k => k !== 'accounts' && k !== 'opportunities')) return null;
  const accounts = section(m.accounts, ACCOUNT_KEYS, ['id', 'name']);
  const opportunities = m.opportunities === undefined && !needOpps ? null : section(m.opportunities, OPP_KEYS, ['id', 'name']);
  return accounts && (opportunities || !needOpps) ? { accounts, opportunities } : null;
}
const okUrlPath = p => typeof p === 'string' && /^\/[A-Za-z0-9._~/-]*$/.test(p) && !/(^|\/)\.\.?(\/|$)/.test(p) && !p.includes('//');
const pick = (obj, path) => { let v = obj; for (const k of String(path).split('.')) { if (v === null || typeof v !== 'object' || !Object.hasOwn(v, k)) return undefined; v = v[k]; } return v; };
const statusOf = v => { const s = String(v ?? '').trim().toLowerCase().replace(/[\s_-]+/g, ' '); return ['won', 'closed won', 'closedwon'].includes(s) ? 'won' : ['lost', 'closed lost', 'closedlost'].includes(s) ? 'lost' : 'open'; };

export default {
  id: P, label: 'Generic REST (read only)',
  validId: id => typeof id === 'string' && REC_ID.test(id) && id !== '.' && id !== '..',
  capabilities: env => ['accounts.read', ...(val(env, 'CRM_REST_OPPORTUNITIES_PATH') ? ['opportunities.read'] : [])], // never notes.write
  needs(env) {
    const opp = val(env, 'CRM_REST_OPPORTUNITIES_PATH'), header = val(env, 'CRM_REST_AUTH_HEADER');
    return [!urlOk(P, val(env, 'CRM_REST_BASE')) && 'CRM_REST_BASE', !okUrlPath(val(env, 'CRM_REST_ACCOUNTS_PATH')) && 'CRM_REST_ACCOUNTS_PATH', opp && !okUrlPath(opp) && 'CRM_REST_OPPORTUNITIES_PATH',
      !val(env, 'CRM_REST_TOKEN') && 'CRM_REST_TOKEN', header && (!HEADER.test(header) || HEADER_REFUSED.has(header.toLowerCase())) && 'CRM_REST_AUTH_HEADER',
      !fieldMap(val(env, 'CRM_REST_FIELD_MAP'), !!opp) && 'CRM_REST_FIELD_MAP'].filter(Boolean);
  },
  client(env, deps) {
    if (!val(env, 'CRM_REST_BASE')) throw notConfigured(P, this.needs(env));
    const base = baseUrl(P, val(env, 'CRM_REST_BASE')); // host_refused for http or a private, loopback or link-local host
    const missing = this.needs(env).filter(n => n !== 'CRM_REST_BASE');
    if (missing.length) throw notConfigured(P, missing);
    const oppPath = val(env, 'CRM_REST_OPPORTUNITIES_PATH'), accPath = val(env, 'CRM_REST_ACCOUNTS_PATH'), map = fieldMap(val(env, 'CRM_REST_FIELD_MAP'), !!oppPath);
    const name = val(env, 'CRM_REST_AUTH_HEADER') || 'Authorization', token = val(env, 'CRM_REST_TOKEN');
    const auth = name.toLowerCase() === 'authorization' && !/^(bearer|basic)\s/i.test(token) ? `Bearer ${token}` : token;
    const get = (op, path, query) => connectorFetch(deps, { provider: P, op, url: base + path + (query ? '?' + query : ''), init: { method: 'GET', headers: { [name]: auth, Accept: 'application/json' } } });
    const items = (j, m, op) => listOf(m.root ? pick(j, m.root) : j, P, op);
    const f = (r, m, k) => (m[k] ? pick(r, m[k]) : undefined);
    const account = r => r && typeof r === 'object' && normaliseAccount(P, { id: f(r, map.accounts, 'id'), name: f(r, map.accounts, 'name'), domain: f(r, map.accounts, 'domain'), industry: f(r, map.accounts, 'industry'),
      country: f(r, map.accounts, 'country'), ownerEmail: f(r, map.accounts, 'ownerEmail'), url: f(r, map.accounts, 'url') });
    const opportunity = r => { const m = map.opportunities; return r && typeof r === 'object' && normaliseOpportunity(P, { id: f(r, m, 'id'), accountRef: f(r, m, 'accountId'), accountName: f(r, m, 'accountName'), name: f(r, m, 'name'), stage: f(r, m, 'stage'), status: statusOf(f(r, m, 'status')),
      closeDate: f(r, m, 'closeDate'), amount: f(r, m, 'amount'), currency: f(r, m, 'currency'), description: f(r, m, 'description'), url: f(r, m, 'url') }); };
    const needId = (id, op) => { if (!REC_ID.test(String(id ?? '')) || id === '.' || id === '..') throw notFound(P, op); return String(id); };
    const needOpps = () => { if (!oppPath) throw notConfigured(P, ['CRM_REST_OPPORTUNITIES_PATH']); };

    return {
      async searchAccounts(q, { limit } = {}) {
        const n = clampLimit(limit);
        return items(await get('accounts.search', accPath, qs({ q: str(q, 100), limit: n })), map.accounts, 'accounts.search').slice(0, n).map(account).filter(Boolean);
      },
      async getAccount(id) {
        const a = account(await get('accounts.get', `${accPath}/${encodeURIComponent(needId(id, 'accounts.get'))}`));
        if (!a) throw notFound(P, 'accounts.get');
        return a;
      },
      async searchOpportunities({ q, accountId, limit } = {}) {
        needOpps();
        const n = clampLimit(limit), aid = accountId !== undefined && accountId !== '' ? needId(accountId, 'opportunities.search') : '';
        return items(await get('opportunities.search', oppPath, qs({ q: str(q, 100), accountId: aid, limit: n })), map.opportunities, 'opportunities.search').slice(0, n).map(opportunity).filter(Boolean);
      },
      async getOpportunity(id) {
        needOpps();
        const o = opportunity(await get('opportunities.get', `${oppPath}/${encodeURIComponent(needId(id, 'opportunities.get'))}`));
        if (!o) throw notFound(P, 'opportunities.get');
        return o;
      },
      // Read only by design: there is no write, whatever CRM_WRITE_ENABLED says.
      async addOpportunityNote() { throw new ConnectorError('forbidden', { provider: P, op: 'notes.write' }); },
    };
  },
};
