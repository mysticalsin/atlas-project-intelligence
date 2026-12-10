// ATL-120: the normalised CRM model, the only shape the rest of ATLAS sees. A provider adapter hands in a plain object
// of already-mapped fields; this module bounds, trims and drops everything else. `ref` is { provider, id }: ATLAS stores
// the ref, never the provider's raw record.
import { str, para, email, https } from '../util.js';

export const DEFAULT_LIMIT = 10, MAX_LIMIT = 25;
// Default 10, maximum 25; anything that is not a positive number is the default.
export function clampLimit(v) {
  const n = Math.floor(Number(v));
  return n >= 1 ? Math.min(n, MAX_LIMIT) : DEFAULT_LIMIT;
}

// Record ids are checked before they are put in a URL, a filter or a query, so a crafted id is "not found", never an injection.
export const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SF_ID = /^[a-zA-Z0-9]{15,18}$/;
export const NUMERIC_ID = /^\d{1,18}$/;

// A note body: bounded, and for the HTML-bodied CRMs (Salesforce ContentNote, HubSpot, Odoo) escaped, newlines as <br>.
export const noteText = text => para(text, 8000);
export const noteHtml = text => noteText(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');

const idOf = v => (typeof v === 'string' || typeof v === 'number' ? str(String(v), 128) : '');
const refOf = (provider, id) => { const i = idOf(id); return i ? { provider, id: i } : null; };
const host = v => {
  const h = String(v ?? '').trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/^www\./, '').split(/[/?#:]/)[0];
  return /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(h) ? h : '';
};
const day = v => { const m = /^(\d{4}-\d{2}-\d{2})(?:$|[T ])/.exec(String(v ?? '').trim()); return m && !Number.isNaN(Date.parse(m[1])) ? m[1] : ''; };
const amountOf = v => { if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const url = v => { const u = https(v); return u.length <= 500 ? u : ''; };

export function normaliseAccount(provider, f) {
  if (!f || typeof f !== 'object') return null;
  const ref = refOf(provider, f.id), name = str(f.name, 200);
  if (!ref || !name) return null;
  return { ref, name, domain: host(f.domain), industry: str(f.industry, 100), country: str(f.country, 100), ownerEmail: email(f.ownerEmail), url: url(f.url) };
}

export function normaliseOpportunity(provider, f) {
  if (!f || typeof f !== 'object') return null;
  const ref = refOf(provider, f.id), name = str(f.name, 200);
  if (!ref || !name) return null;
  const currency = String(f.currency ?? '').trim().toUpperCase();
  return {
    ref, accountRef: refOf(provider, f.accountRef), accountName: str(f.accountName, 200), name, stage: str(f.stage, 100), status: ['open', 'won', 'lost'].includes(f.status) ? f.status : 'open',
    closeDate: day(f.closeDate), amount: amountOf(f.amount), currency: /^[A-Z]{3}$/.test(currency) ? currency : '', description: para(f.description, 2000), url: url(f.url),
  };
}
