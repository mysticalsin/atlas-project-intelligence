// ATL-120: the shared plumbing every CRM adapter uses. Nothing here knows a vendor.
//   connectorFetch  bounded fetch: timeout, at most 2 retries on 429/503 (Retry-After honoured, capped at 10 s; none for a `.write` op), typed errors,
//                   one metric line per call, redirects never followed
//   ConnectorError  a code and a status. The message never carries a response body, a URL, a query or a token.
//   checkUrl        the SSRF guard: https only, no credentials or port, a per-provider host rule
//   getToken        client-credentials token cache keyed by provider + tenant, refreshed 60 s before expiry, never logged
// Every outbound address goes through checkUrl, so a configured base URL, a token endpoint and a path built from user input
// are all held to the same rule. A server-supplied URL (a redirect, an `instance_url`) is never followed.

export class ConnectorError extends Error {
  constructor(code, { status = 0, provider = '', op = '', needs } = {}) {
    super(`CRM connector ${provider || 'unknown'} ${op || 'call'}: ${code}${status ? ` (HTTP ${status})` : ''}`);
    this.name = 'ConnectorError'; this.code = code; this.status = status; this.provider = provider; this.op = op;
    if (needs) this.needs = needs; // setting NAMES only
  }
}

export const DEFAULT_TIMEOUT_MS = 8000, MAX_RETRIES = 2, MAX_RETRY_WAIT_MS = 10000, TOKEN_SKEW_MS = 60000, MAX_BODY_CHARS = 1048576;
const RETRYABLE = new Set([429, 503]);
const SHARED_TOKENS = new Map();

export function withDefaults(deps = {}) {
  return {
    fetch: deps.fetch || ((...a) => globalThis.fetch(...a)), // resolved at call time, never captured at import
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
const waitOf = (res, now, attempt) => {
  const h = res.headers.get('retry-after');
  let ms = 500 * (attempt + 1);
  if (h && /^\d{1,9}$/.test(h.trim())) ms = Number(h) * 1000;
  else if (h && Number.isFinite(Date.parse(h))) ms = Math.max(0, Date.parse(h) - now);
  return Math.min(ms, MAX_RETRY_WAIT_MS);
};
const STATUS_CODE = { 401: 'auth', 403: 'forbidden', 404: 'not_found', 429: 'rate_limited' };

export async function connectorFetch(deps, { provider, op, url, init = {}, timeoutMs, rule = provider, maxRetries = MAX_RETRIES }) {
  const d = withDefaults(deps), start = d.now(), where = { provider, op };
  let status = 0, retries = 0;
  const retryCap = /\.write$/.test(String(op)) ? 0 : maxRetries; // a write is never retried automatically: a person decides whether to send again
  const run = async () => {
    checkUrl(rule, url, where);
    for (let attempt = 0; ; attempt++) {
      status = 0;
      const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), timeoutMs ?? d.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      let res, text;
      try {
        res = await d.fetch(url, { ...init, redirect: 'manual', signal: ctl.signal });
        status = res.status;
        if (RETRYABLE.has(status) && attempt < retryCap) { await res.text().catch(() => ''); }
        else text = await res.text();
      } catch (e) {
        if (e instanceof ConnectorError) throw e;
        throw new ConnectorError(ctl.signal.aborted ? 'timeout' : 'upstream', where); // the original error is dropped on purpose: it can quote the URL
      } finally { clearTimeout(timer); }
      if (text === undefined) { retries++; await d.sleep(waitOf(res, d.now(), attempt)); continue; }
      // A 400 from a token endpoint is a rejected credential (invalid_client, invalid_grant): an admin fixes it as an auth problem.
      if (status >= 300) throw new ConnectorError(STATUS_CODE[status] || (op === 'token' && status === 400 ? 'auth' : 'upstream'), { ...where, status });
      if (text.length > MAX_BODY_CHARS) throw new ConnectorError('bad_response', { ...where, status });
      if (!text.trim()) return null;
      try { return JSON.parse(text); } catch { throw new ConnectorError('bad_response', { ...where, status }); }
    }
  };
  try { return await run(); }
  finally { try { d.log({ atlas_metric: 'connector', provider, op, status, ms: d.now() - start, retries }); } catch { /* a logger must not break a call */ } }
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
