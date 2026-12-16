// ATL-120: the shared plumbing every CRM adapter uses. Nothing here knows a vendor.
//   connectorFetch  bounded fetch through egress.js (ATL-15): timeout, at most 2 retries on 429/503 (Retry-After honoured, capped at 10 s; none for a
//                   `.write` op), typed errors, one metric line per call, redirects never followed. ATLAS_EGRESS_OFF=crm (or a provider name) stops it.
//   ConnectorError  a code and a status. The message never carries a response body, a URL, a query or a token.
//   checkUrl        the SSRF guard: https only, no credentials or port, a per-provider host rule
//   getToken        client-credentials token cache keyed by provider + tenant, refreshed 60 s before expiry, never logged
// Every outbound address goes through checkUrl, so a configured base URL, a token endpoint and a path built from user input
// are all held to the same rule. A server-supplied URL (a redirect, an `instance_url`) is never followed.

import { egress, TARGETS } from '../egress.js';

export class ConnectorError extends Error {
  constructor(code, { status = 0, provider = '', op = '', needs } = {}) {
    super(`CRM connector ${provider || 'unknown'} ${op || 'call'}: ${code}${status ? ` (HTTP ${status})` : ''}`);
    this.name = 'ConnectorError'; this.code = code; this.status = status; this.provider = provider; this.op = op;
    if (needs) this.needs = needs; // setting NAMES only
  }
}

export const DEFAULT_TIMEOUT_MS = 8000, MAX_RETRIES = 2, TOKEN_SKEW_MS = 60000, MAX_BODY_CHARS = 1048576;
const SHARED_TOKENS = new Map();

export function withDefaults(deps = {}) {
  return {
    fetch: deps.fetch, // undefined: egress.js resolves the global fetch at call time, never captured at import
    env: deps.env, // names the switches (ATLAS_EGRESS_OFF) egress reads; absent in a bare deps object
    sleep: deps.sleep || (ms => new Promise(r => setTimeout(r, ms))),
    log: deps.log || (() => {}), now: deps.now || Date.now, tokens: deps.tokens || SHARED_TOKENS, timeoutMs: deps.timeoutMs,
  };
}

// ---- host allow-list --------------------------------------------------------------------------------------------------
// Odoo and Generic REST accept any https host an admin configured, except private, loopback, link-local and similar targets.
// A bracketed IPv6 literal is always refused (no reliable way to tell a public one from a mapped private one here).
const privateV4 = ([a, b, c]) => a === 0 || a === 10 || a >= 224 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
  || (a === 192 && b === 0 && c === 0) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19));
const INTERNAL_SUFFIX = ['.localhost', '.local', '.internal', '.localdomain', '.lan', '.home.arpa'];
function publicHost(h) {
  if (h.startsWith('[')) return false;
  const name = h.replace(/\.$/, '');
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(name);
  if (v4) return !privateV4(v4.slice(1).map(Number));
  return name.includes('.') && name !== 'localhost' && !INTERNAL_SUFFIX.some(s => name.endsWith(s)) && /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(name);
}
const HOSTS = {
  dynamics: h => /^[a-z0-9][a-z0-9-]*\.crm\d*\.dynamics\.com$/.test(h),
  'dynamics-token': h => h === 'login.microsoftonline.com',
  salesforce: h => /^[a-z0-9][a-z0-9-]*(\.[a-z0-9-]+)*\.my\.salesforce\.com$/.test(h),
  hubspot: h => h === 'api.hubapi.com',
  graph: h => h === 'graph.microsoft.com', // ATL-125b
  odoo: publicHost, rest: publicHost,
};
const FIXED_PATH = new Set(['dynamics', 'dynamics-token', 'salesforce', 'hubspot', 'graph']);

const refused = (provider = '', op = '') => new ConnectorError('host_refused', { provider, op });

// A full URL for a rule. Returns the parsed URL or throws host_refused. The message never names the address.
export function checkUrl(rule, raw, { provider = rule, op = 'check' } = {}) {
  let u;
  try { u = new URL(String(raw)); } catch { throw refused(provider, op); }
  const rule_ = HOSTS[rule];
  if (!rule_ || u.protocol !== 'https:' || u.username || u.password || u.port || !rule_(u.hostname.toLowerCase())) throw refused(provider, op);
  return u;
}

// A configured base URL: a clean https origin plus, for Odoo and REST only, a simple path prefix. Returns it without a trailing slash.
export function baseUrl(rule, raw, { provider = rule, op = 'config' } = {}) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text || /[\s\\%]/.test(text) || /\/\.\.?(\/|$)/.test(text)) throw refused(provider, op);
  const u = checkUrl(rule, text, { provider, op });
  if (u.search || u.hash) throw refused(provider, op);
  const path = u.pathname.replace(/\/+$/, '');
  if (FIXED_PATH.has(rule) ? u.pathname !== '/' : path && !path.slice(1).split('/').every(s => /^[A-Za-z0-9._~-]+$/.test(s) && s !== '.' && s !== '..')) throw refused(provider, op);
  return u.origin + path;
}

// ---- fetch --------------------------------------------------------------------------------------------------------------
const STATUS_CODE = { 401: 'auth', 403: 'forbidden', 404: 'not_found', 429: 'rate_limited' };

export async function connectorFetch(deps, { provider, op, url, init = {}, timeoutMs, rule = provider, maxRetries = MAX_RETRIES }) {
  const d = withDefaults(deps), start = d.now(), where = { provider, op }, trace = { status: 0, retries: 0 };
  const retryCap = /\.write$/.test(String(op)) ? 0 : maxRetries; // a write is never retried automatically: a person decides whether to send again
  const run = async () => {
    checkUrl(rule, url, where);
    let res, text;
    try {
      // egress.js owns the attempt loop: the per-attempt timeout, 429 and 503 retried up to retryCap with Retry-After (seconds or an HTTP date, capped at 10 s) or 500 ms * n.
      res = await egress(TARGETS[provider]?.family === 'crm' ? provider : 'crm', op, url, { ...init, redirect: 'manual' }, { env: d.env, fetch: d.fetch, sleep: d.sleep, now: d.now, timeoutMs: timeoutMs ?? d.timeoutMs ?? DEFAULT_TIMEOUT_MS, retries: retryCap, trace, log: false });
      text = await res.text();
    } catch (e) {
      if (e instanceof ConnectorError) throw e;
      // The original error is dropped on purpose: it can quote the URL. A timeout, whether in the headers or in the body, is `timeout`.
      // A refusal by an operator switch or a breaker sent nothing: its own code, so a caller never reads it as an upstream failure.
      const refused = e?.code === 'AI_OFF' || e?.code === 'EGRESS_OFF' ? 'switched_off' : e?.code === 'EGRESS_OPEN' ? 'circuit_open' : '';
      throw new ConnectorError(refused || (e?.code === 'EGRESS_TIMEOUT' || e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'timeout' : 'upstream'), where);
    }
    const status = trace.status;
    // A 400 from a token endpoint is a rejected credential (invalid_client, invalid_grant): an admin fixes it as an auth problem.
    if (status >= 300) throw new ConnectorError(STATUS_CODE[status] || (op === 'token' && status === 400 ? 'auth' : 'upstream'), { ...where, status });
    if (text.length > MAX_BODY_CHARS) throw new ConnectorError('bad_response', { ...where, status });
    if (!text.trim()) return null;
    try { return JSON.parse(text); } catch { throw new ConnectorError('bad_response', { ...where, status }); }
  };
  try { return await run(); }
  finally { try { d.log({ atlas_metric: 'connector', provider, op, status: trace.status, ms: d.now() - start, retries: trace.retries }); } catch { /* a logger must not break a call */ } }
}

// ---- client-credentials token cache -------------------------------------------------------------------------------------
// mint() returns { token, expiresIn (seconds) }. Concurrent callers share one mint; a failed mint is not cached.
const tokenKey = (provider, tenant) => provider + '|' + tenant;
export async function getToken(deps, { provider, tenant, mint }) {
  const d = withDefaults(deps), key = tokenKey(provider, tenant), hit = d.tokens.get(key);
  if (hit?.token && d.now() < hit.exp - TOKEN_SKEW_MS) return hit.token;
  if (hit?.pending) return hit.pending;
  const pending = (async () => {
    const got = await mint();
    if (!got || typeof got.token !== 'string' || !got.token) throw new ConnectorError('auth', { provider, op: 'token' });
    const secs = Number(got.expiresIn);
    d.tokens.set(key, { token: got.token, exp: d.now() + (secs > 0 ? secs : 300) * 1000 });
    return got.token;
  })();
  d.tokens.set(key, { pending });
  try { return await pending; }
  catch (e) { if (d.tokens.get(key)?.pending === pending) d.tokens.delete(key); throw e; }
}
export function dropToken(deps, provider, tenant) { withDefaults(deps).tokens.delete(tokenKey(provider, tenant)); }

// ---- small helpers shared by the adapters ------------------------------------------------------------------------------
export function requireWrite(env, provider, op) {
  if (env?.CRM_WRITE_ENABLED !== '1') throw new ConnectorError('forbidden', { provider, op });
}
export const val = (env, k) => String(env?.[k] ?? '').trim();
export const urlOk = (rule, raw) => { try { baseUrl(rule, raw); return true; } catch { return false; } };
export const notConfigured = (provider, needs) => new ConnectorError('not_configured', { provider, op: 'client', needs });
export const notFound = (provider, op) => new ConnectorError('not_found', { provider, op });
// A list the provider promised: anything else is bad_response (never the body).
export const listOf = (v, provider, op) => { if (!Array.isArray(v)) throw new ConnectorError('bad_response', { provider, op }); return v; };
export const qs = o => Object.entries(o).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
export const form = o => new URLSearchParams(o).toString();
