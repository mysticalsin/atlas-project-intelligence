// Pseudonymous security-event log (blue review G2). One JSON line per event on the Worker log (`atlas_sec`), for a log sink or
// `wrangler tail`. It records WHAT happened and WHERE, never WHO: no email, name, token, path parameter, query string or
// request content ever reaches it. The person appears only as `subj` (the first 16 characters of the same HMAC subject key
// the page already holds, so an operator can put it into ATLAS_BLOCKED_SUBS) and the network address only as `ip_h`
// (a keyed hash). Fields outside the whitelist below are dropped, so a caller cannot leak by accident.
const enc = new TextEncoder();
export const EVENTS = Object.freeze(['authn_fail', 'csrf_fail', 'origin_fail', 'external_denied', 'bearer_fail', 'access_denied', 'rate_limited', 'body_too_large',
  'header_spoof', 'kill_switch', 'subject_blocked', 'flag_state', 'audit_chain_break', 'audit_chain_ok', 'audit_chain_witness', 'internal_error', 'inbound_off', 'inbound_reject', 'privacy_export', 'privacy_erase', 'privacy_flags', 'consent_change', 'csp_violation', 'voice_settings', 'audit_restore', 'audit_crm_write', 'audit_ai_keys', 'admin_subject_rights',
  'ai_live_session']); // ATL-130: one line per admin live showcase session (engine, model, ms, end reason); never audio or a transcript
const FIELDS = ['route', 'method', 'status', 'reason', 'subj', 'role', 'ip_h', 'colo', 'ray', 'n', 'legacy', 'bucket', 'head', 'prev', 'directive', 'blocked', 'fp', 'tenant', 'bookmark', 'undo', 'from', 'ref', 'ids', 'digest', 'engine', 'model', 'ms'];
// Limiter names only. A free-text bucket was stored with the punctuation stripped, so an email became a log field.
const BUCKETS = new Set(['upsert', 'review', 'insights', 'recommend', 'slides', 'export', 'import', 'inbound', 'me-export', 'me-export-page', 'me-erase', 'flags', 'consent', 'submit', 'onepager', 'ask', 'bid-create', 'bid-edit', 'bid-match', 'people', 'sheet', 'classify', 'transcribe', 'translate', 'studio', 'csp-report', 'restore', 'interview-hour', 'interview-day', 'crm', 'crm-test', 'crm-write', 'ai-keys', 'switches', 'ai-live', 'admin-dsar', 'admin-dsar-page']);
const FLAG = '(?:READ_ONLY|AI_OFF|EXTERNAL_OFF|INBOUND_OFF|EGRESS_OFF|BLOCKED_SUBS|CSP:report-only|CSRF_BIND:sub|REPLY_GUARD:off|ADAPTERS:live|ADAPTERS:mock)';
const FLAG_BUCKET = new RegExp('^' + FLAG + '(?:-' + FLAG + ')*$');
const bucketOf = v => { const s = String(v); return BUCKETS.has(s) || FLAG_BUCKET.test(s) ? s : undefined; };

// An http(s) or ws(s) value keeps its origin. A path, query, fragment, or userinfo is dropped, so deleting ? or @
// cannot glue a token or a password into the stored field. A fixed keyword, or a data, blob, about, or javascript
// scheme, stays as that word. Anything else is unknown.
function blockedField(value) {
  const s = String(value ?? '').trim();
  if (/^(inline|eval|wasm-eval|trusted-types-policy|trusted-types-sink|data|blob|about|self)$/i.test(s)) return s.toLowerCase();
  try {
    const u = new URL(s);
    if (/^(data|blob|about|javascript):$/.test(u.protocol)) return u.protocol.slice(0, -1);
    if (/^https?:$/.test(u.protocol) || /^wss?:$/.test(u.protocol)) {
      const origin = u.origin;
      return origin && origin !== 'null' ? origin.slice(0, 80) : 'unknown';
    }
  } catch { /* not a URL */ }
  return 'unknown';
}

// '/api/library/<32 hex>/validate' -> '/api/library/:id/validate'. Only short lower-case words survive; everything else (ids,
// e-mail addresses, encoded text) becomes ':id', and at most six segments are kept. The query string is never read.
export function routeTemplate(pathname) {
  const segs = String(pathname || '').split('?')[0].split('/').filter(Boolean).slice(0, 6);
  return '/' + segs.map(s => (/^[a-z][a-z-]{0,23}$/.test(s) ? s : ':id')).join('/');
}
const code = v => (/^[A-Z0-9_:.-]{1,48}$/.test(String(v ?? '')) ? String(v) : 'UNSPECIFIED');
// Uncaught exceptions (ATL-03). The MESSAGE can hold client or personal data, so it never reaches the log and never influences the
// fingerprint. The reason is the error class only (UNCAUGHT:TYPEERROR, from an allowlist of known names, else OTHER). The fingerprint
// hashes the class plus the first 12 stack FRAMES (function and file:line, no column, no absolute path). The stack header
// ("Name: message") is sliced off first when it matches the error's own name and message, then only short lines that start with "at "
// count, so a multi-line message cannot add frames, and the regex never sees a huge line. Limits: the fp is stable per deployed
// version (bundle line numbers change between deploys), and one throw site reached by two call paths gives two fingerprints.
const NAMES = new Set(['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'URIError', 'EvalError', 'AggregateError', 'DOMException', 'AbortError', 'TimeoutError', 'RatingError']);
export const errorReason = e => {
  try {
    if (typeof e?.name !== 'string') return 'UNCAUGHT:UNKNOWN';
    return NAMES.has(e.name) ? 'UNCAUGHT:' + e.name.toUpperCase() : 'UNCAUGHT:OTHER';
  } catch { return 'UNCAUGHT:UNKNOWN'; }
};
export function errorFingerprint(e) {
  let h = 0x811c9dc5; // FNV-1a 32-bit, synchronous so the catch-all needs no async crypto
  try {
    let stack = typeof e?.stack === 'string' ? e.stack : '';
    const name = String(e?.name), message = String(e?.message ?? '');
    const header = message ? name + ': ' + message : name;
    if (stack.startsWith(header)) stack = stack.slice(header.length);
    // V8 prints the (possibly multi-line) message first and the frames last. After the header is cut, only the trailing run of
    // frame lines counts, so a frame-looking line in a message that no longer matches the message field is not read either.
    const lines = stack.split('\n');
    let first = lines.length;
    while (first > 0 && /^\s*at /.test(lines[first - 1])) first--;
    const frames = lines.slice(first).filter(l => l.length < 300).slice(0, 12).map(l => {
      const m = /^\s*at (?:async )?(?:(.*?) \()?(.*?):(\d+):\d+\)?$/.exec(l);
      return m ? (m[1] || '') + '@' + m[2].replace(/^.*\/src\//, 'src/').replace(/^.*\//, '') + ':' + m[3] : '';
    });
    for (const ch of errorReason(e) + '|' + frames.join('|')) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193); }
  } catch { /* fall through to the hash of what was read */ }
  return (h >>> 0).toString(16).padStart(8, '0');
}
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
async function keyedHash(secret, value) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(value)));
}
// LOG_SALT when set. Production without it returns null: the CSP report route answers 503 and other events omit ip_h.
// Outside production, a labelled derivation of CSRF_SECRET still works, so a local run can hash an address. No IP means ''.
export async function ipHash(env, ip) {
  if (!ip) return '';
  if (env?.LOG_SALT) return (await keyedHash(env.LOG_SALT, 'ip:' + ip)).slice(0, 16);
  if (String(env?.DATA_MODE || '').toLowerCase() === 'production') return null;
  if (env?.CSRF_SECRET) return (await keyedHash('atlas-log-v1:' + env.CSRF_SECRET, 'ip:' + ip)).slice(0, 16);
  return '';
}

// Builds the record (also returned, for tests) and writes it. `f` may carry: route (a template), method, status, reason (a code),
// subj (a subject key), role, ip (raw, hashed here and dropped), colo, ray, n, bucket, head.
export async function secEvent(env, event, f = {}, write = line => console.log(line)) {
  if (!EVENTS.includes(event)) event = 'internal_error';
  const rec = { atlas_sec: 1, v: 1, ts: new Date().toISOString(), event };
  const src = { ...f, ip_h: f.ip ? await ipHash(env, f.ip) : f.ip_h };
  for (const k of FIELDS) {
    let v = src[k];
    if (v === undefined || v === null || v === '') continue;
    if (k === 'reason') v = code(v);
    else if (k === 'route') v = routeTemplate(v);
    else if (k === 'subj') v = String(v).toLowerCase().replace(/[^0-9a-f]/g, '').slice(0, 16);
    else if (k === 'status' || k === 'n' || k === 'legacy') v = Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : undefined;
    else if (k === 'directive') v = /^[a-z-]{3,40}$/.test(String(v)) ? String(v) : 'unknown';
    else if (k === 'blocked') v = blockedField(v); // an origin: scheme, host and a non-default port, never a path, query or password
    else if (k === 'tenant') v = /^[0-9a-f]{16}$/.test(String(v)) ? String(v) : undefined; // a hash of the tenant id, never the id
    else if (k === 'bookmark' || k === 'undo') v = /^[0-9a-f-]{8,80}$/.test(String(v)) ? String(v) : undefined; // a platform recovery bookmark: hex and dashes only
    else if (k === 'ref') v = /^[a-z]{2,16}:[A-Za-z0-9._~:-]{1,128}$/.test(String(v)) ? String(v) : undefined; // ATL-123: a CRM opportunity reference (provider:id), never a name
    else if (k === 'ids') v = /^[A-Za-z0-9_-]{1,64}(,[A-Za-z0-9_-]{1,64}){0,9}$/.test(String(v)) ? String(v) : undefined; // ATL-123: story ids, comma separated, never a title or text
    else if (k === 'digest') v = /^[0-9a-f]{64}$/.test(String(v)) ? String(v) : undefined; // ATL-123: the SHA-256 the approval was bound to
    else if (k === 'engine') v = /^[a-z0-9-]{1,32}$/.test(String(v)) ? String(v) : undefined; // ATL-130: an engine kind (s2s-engines.js)
    else if (k === 'model') v = /^[a-z0-9][a-z0-9._:-]{1,80}$/.test(String(v)) ? String(v) : undefined; // ATL-130: an allowlisted model id or 'custom'
    else if (k === 'ms') v = Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.trunc(Number(v)) : undefined;
    else if (k === 'fp') v = /^[0-9a-f]{8}$/.test(String(v)) ? String(v) : undefined;
    else if (k === 'role') v = ['user', 'presales', 'reviewer', 'admin', 'external', 'system'].includes(v) ? v : undefined;
    else if (k === 'method') v = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(String(v).toUpperCase()) ? String(v).toUpperCase() : undefined;
    else if (k === 'bucket') v = bucketOf(v);
    else v = String(v).replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 40);
    if (v !== undefined && v !== '') rec[k] = v;
  }
  try { write(JSON.stringify(rec)); } catch { /* logging must never break a request */ }
  return rec;
}

// A per-request logger: remembers who the request is (set once the sign-in is verified) so every later event carries the
// pseudonym, and whether a specific event was already written (the catch-all in app.js only fills in the gaps).
export function requestLog(request, env, write) {
  const url = new URL(request.url), pending = [];
  const ctx = { write, logged: false, subj: '', role: '',
    identify(subj, role) { ctx.subj = subj; ctx.role = role; },
    log(event, reason, status, extra = {}) {
      ctx.logged = true;
      pending.push(secEvent(env, event, { route: url.pathname, method: request.method, status, reason, subj: ctx.subj, role: ctx.role, ip: request.headers.get('cf-connecting-ip') || '',
        colo: request.cf?.colo, ray: request.headers.get('cf-ray'), ...extra }, write));
    },
    async flush() { await Promise.all(pending.splice(0)); } };
  return ctx;
}

// Logged once per isolate: a security switch is not in its default state (names only, never values).
let announced = '';
export async function announceFlags(env, names, write) {
  const key = names.join(',');
  if (!key || key === announced) return;
  announced = key;
  await secEvent(env, 'flag_state', { reason: 'FLAGS_ACTIVE', n: names.length, bucket: key.replace(/ATLAS_/g, '').replace(/,/g, '-') }, write);
}
export const resetAnnounced = () => { announced = ''; };
