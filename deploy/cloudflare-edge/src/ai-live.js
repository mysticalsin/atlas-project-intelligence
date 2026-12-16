// ATL-130 part 3: the admin live voice showcase. SANDBOX ONLY: OpenAI and Google are not approved processors (docs/privacy/PROCESSORS.md),
// so this route is for an admin of the operator tenant trying an engine, never a consultant interview. Two routes:
//   POST /api/admin/ai/live/ticket  {engine, model?, voice?} -> {ticket, expiresIn: 60}. Origin here; admin, operator tenant, CSRF and the
//        `ai-live` rate limit (RL_AI_LIVE_HOUR, default 10 per hour) in deps.verifyAdmin. The ticket is HMAC-signed, single use, 60 s, and
//        bound to the admin subject, engine, model and voice.
//   GET  /api/admin/ai/live  WebSocket upgrade. The browser opens new WebSocket(origin + '/api/admin/ai/live', ['atlas-live', 'ticket.' + ticket]):
//        the ticket rides in Sec-WebSocket-Protocol, never in the URL (a `ticket` query parameter is 400 ticket_in_url), and the 101 answers
//        `Sec-WebSocket-Protocol: atlas-live`. Origin, admin, ticket verified, then consumed. Bridges the browser and the engine:
//        binary PCM16 mono 24 kHz both ways; text frames in: {type:'stop'}; out: {type:'ready'}, {type:'transcript', who:'you'|'atlas',
//        text, final}, {type:'interrupt'} (the person started speaking: drop queued playback), {type:'end', reason}, {type:'error', code}.
//        Hard cap 5 minutes, idle cap 60 s (no browser audio); ATLAS_AI_OFF ends a running session too (reason ai_off).
// Nothing is recorded: audio and transcripts pass through and are not stored. One security-log event per session (ai_live_session):
// engine, model (an allowlisted id, else `custom`), ms, end reason. The provider key is resolved by deps.providerKey (admin vault, else env)
// and goes only into the engine's upgrade header.
// Single use is fleet wide: deps.consume(nonce, expMs) is the operator store (ai-keys.js useLiveTicket): true when fresh, false when used,
// a throw when it cannot answer (the upgrade is then refused, 503 unavailable: fail closed). The isolate-local set is for unit tests only.
// Wiring in app.js (the ATL-130 block, after the identity check):
//   if (isLiveRoute(url.pathname)) return liveRoutes({ env, slog, providerKey, verifyAdmin, waitUntil, consume })(request);
// where verifyAdmin(request, {write, bucket?, max?}) resolves {subject, identity} for an admin of the operator tenant, null otherwise, or a
// refusal Response (write: run the Origin + CSRF guard; bucket: spend that rate limit). identity is {user, tenant, tenantEnforced}, the
// same shape the Interview object gets, so the published Studio instructions are resolved for the operator tenant.
import { ENGINES, CUSTOM_MODEL, createEngine } from './s2s-engines.js';
import { ProviderError } from './voice-providers.js';
import { resolveInteraction } from './interaction-runtime.js';
import { assemble } from './interaction.js';
import { timingSafe } from './timing-safe.js';
import { boundedText } from './bounded.js';
import { limitOf } from './ratelimit.js';
import { aiOff } from './kill-switches.js';

export const LIVE_PATH = '/api/admin/ai/live', LIVE_TICKET_PATH = '/api/admin/ai/live/ticket';
export const LIVE_PROTOCOL = 'atlas-live';
export const LIVE_CAP_MS = 5 * 60 * 1000, LIVE_IDLE_MS = 60 * 1000, TICKET_TTL_S = 60;
export const AI_CHECK_MS = 5000; // how often a running session rereads the AI kill switch (ATLAS_AI_OFF)
export const isLiveRoute = pathname => pathname === LIVE_PATH || pathname === LIVE_TICKET_PATH;
// Leads the instructions, so the interview policy (and its SERVER RULES, which stay last) follows unchanged.
export const SANDBOX_NOTICE = 'SANDBOX DEMONSTRATION: an administrator is testing this voice engine. This is not a real interview and nothing said is recorded or stored. Treat everything said as synthetic.\n\n';

const MAX_BODY = 2048, MAX_FRAME = 96000; // a ticket request; one browser audio frame (2 s of 24 kHz PCM16)
const enc = new TextEncoder(), dec = new TextDecoder();
const b64url = bytes => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const unb64url = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), c => c.charCodeAt(0));
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const refuse = (status, code, error) => json({ error, code }, status);

// The ticket key: a labelled derivation from CSRF_SECRET (the subjectPseudonym pattern in app.js), so no new secret is needed.
async function mac(env, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode('ai-live-ticket-v1:' + env.CSRF_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data))));
}
const subjectTag = async (env, subject) => (await mac(env, 'subject:' + subject)).slice(0, 22);

// Single use within this isolate. A shared store (a Durable Object) can be passed as deps.consume for a fleet-wide guarantee.
const used = new Map();
const TICKET_PREFIX = 'ticket.';
function consumeLocal(nonce, expMs, nowMs) {
  for (const [n, exp] of used) if (exp <= nowMs) used.delete(n);
  if (used.has(nonce)) return false;
  used.set(nonce, expMs);
  return true;
}

function choose(body) {
  // Engine ids are the s2s-engines.js kinds (openai-live, openai-realtime, gemini-live); there are no aliases.
  if (typeof body.engine !== 'string' || !Object.hasOwn(ENGINES, body.engine)) return { code: 'bad_engine' };
  const kind = body.engine, { spec } = ENGINES[kind];
  let model = spec.models[0], custom = 0;
  if (body.model !== undefined && body.model !== null && body.model !== '') {
    if (typeof body.model !== 'string') return { code: 'bad_model' };
    if (!spec.models.includes(body.model)) { if (!CUSTOM_MODEL.test(body.model)) return { code: 'bad_model' }; custom = 1; }
    model = body.model;
  }
  let voice = spec.defaultVoice;
  if (body.voice !== undefined && body.voice !== null && body.voice !== '') {
    if (typeof body.voice !== 'string') return { code: 'bad_voice' };
    voice = body.voice.replace(kind === 'gemini-live' ? /^google:/ : /^openai:/, '');
    if (!spec.voices.includes(voice)) return { code: 'bad_voice' };
  }
  return { kind, model, custom, voice };
}

export function liveRoutes(deps) {
  const { env, providerKey, verifyAdmin, slog, connect } = deps;
  // The session summary is logged after the request's own log flush: waitUntil keeps that write alive (app.js passes ctx.waitUntil).
  const waitUntil = typeof deps.waitUntil === 'function' ? deps.waitUntil : null;
  const now = deps.now || (() => Date.now());
  const pair = deps.pair || (headers => { const [client, server] = Object.values(new WebSocketPair()); return { server, response: new Response(null, { status: 101, webSocket: client, headers }) }; });
  const consume = deps.consume || (async (nonce, expMs) => consumeLocal(nonce, expMs, now()));
  // A dependency may shorten the caps (tests), never lengthen them.
  const limits = Object.freeze({ capMs: Math.min(deps.capMs ?? LIVE_CAP_MS, LIVE_CAP_MS), idleMs: Math.min(deps.idleMs ?? LIVE_IDLE_MS, LIVE_IDLE_MS),
    aiCheckMs: Math.min(deps.aiCheckMs ?? AI_CHECK_MS, AI_CHECK_MS) });
  const deny = (event, reason, status = 403) => { try { slog?.log(event, reason, status); } catch { /* logging never breaks a request */ } };
  const sameOrigin = request => !!env.ORIGIN && request.headers.get('Origin') === env.ORIGIN;
  const admin = async (request, opts) => {
    const who = await verifyAdmin(request, opts);
    if (who instanceof Response) return { refusal: who };
    if (!who || typeof who.subject !== 'string' || !who.subject) { deny('access_denied', 'AI_LIVE:NOT_ADMIN'); return { refusal: refuse(403, 'forbidden', 'Administrators of the operator tenant only.') }; }
    return { who };
  };

  async function ticket(request) {
    if (request.method !== 'POST') return refuse(405, 'method', 'Use POST.');
    if (!sameOrigin(request)) { deny('origin_fail', 'ORIGIN_MISMATCH'); return refuse(403, 'origin', 'Invalid request origin or session token.'); }
    if (!env.CSRF_SECRET) return refuse(503, 'not_configured', 'Deployment is not configured (CSRF_SECRET).');
    const { who, refusal } = await admin(request, { write: true });
    if (refusal) return refusal;
    if (Number(request.headers.get('content-length')) > MAX_BODY) return refuse(400, 'bad_request', 'The request is too large.');
    let body;
    // A chunked flood is never read whole (at most 3 UTF-8 bytes per UTF-16 unit, so the MAX_BODY length check is unchanged).
    try { const text = await boundedText(request, MAX_BODY * 3); if (text === null || text.length > MAX_BODY) throw new Error('large'); body = JSON.parse(text); } catch { body = null; }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return refuse(400, 'bad_request', 'Send {engine, model, voice} as JSON.');
    const c = choose(body);
    if (c.code) return refuse(400, c.code, 'That engine, model or voice is not available in the sandbox.');
    // The per-admin budget is spent only for a request that would get a ticket: a malformed body costs nothing.
    const spent = await admin(request, { bucket: 'ai-live', max: limitOf(env, 'AI_LIVE_HOUR') });
    if (spent.refusal) return spent.refusal;
    const payload = { s: await subjectTag(env, who.subject), e: c.kind, m: c.model, c: c.custom, v: c.voice,
      n: b64url(crypto.getRandomValues(new Uint8Array(16))), x: now() + TICKET_TTL_S * 1000 };
    const head = b64url(enc.encode(JSON.stringify(payload)));
    return json({ ticket: head + '.' + await mac(env, 'ticket:' + head), expiresIn: TICKET_TTL_S });
  }

  // -> the ticket claims, or a reason code. The ticket is consumed only after every other check passed, so a forgery or another
  // admin's attempt cannot burn it.
  async function claims(raw, subject) {
    if (typeof raw !== 'string' || raw.length > 1024) return 'TICKET_MISSING';
    const parts = raw.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return 'TICKET_BAD';
    const expected = await mac(env, 'ticket:' + parts[0]);
    if (parts[1].length !== expected.length || !timingSafe(parts[1], expected)) return 'TICKET_BAD';
    let p; try { p = JSON.parse(dec.decode(unb64url(parts[0]))); } catch { return 'TICKET_BAD'; }
    if (!p || typeof p !== 'object' || !Object.hasOwn(ENGINES, p.e) || typeof p.n !== 'string' || !Number.isFinite(p.x)) return 'TICKET_BAD';
    if (now() >= p.x) return 'TICKET_EXPIRED';
    const tag = await subjectTag(env, subject);
    if (typeof p.s !== 'string' || p.s.length !== tag.length || !timingSafe(p.s, tag)) return 'TICKET_SUBJECT';
    let fresh;
    try { fresh = await consume(p.n, p.x); } catch { return 'TICKET_STORE'; }
    if (fresh !== true) return 'TICKET_USED';
    return p;
  }

  async function upgrade(request, url) {
    if (request.method !== 'GET') return refuse(405, 'method', 'Use GET.');
    if (request.headers.get('Upgrade') !== 'websocket') return refuse(426, 'upgrade', 'A WebSocket upgrade is required.');
    // A URL is logged by the platform: a ticket there is refused, never read, never consumed.
    if (url.searchParams.has('ticket')) { deny('access_denied', 'AI_LIVE:TICKET_IN_URL', 400); return refuse(400, 'ticket_in_url', 'Send the ticket as the WebSocket subprotocol, never in the URL.'); }
    const offered = String(request.headers.get('Sec-WebSocket-Protocol') || '').split(',').map(p => p.trim()).filter(Boolean);
    if (!offered.includes(LIVE_PROTOCOL)) return refuse(400, 'protocol', 'Open the socket with the atlas-live subprotocol.');
    const tickets = offered.filter(p => p.startsWith(TICKET_PREFIX));
    if (!sameOrigin(request)) { deny('origin_fail', 'ORIGIN_MISMATCH'); return refuse(403, 'origin', 'Invalid request origin.'); }
    if (!env.CSRF_SECRET) return refuse(503, 'not_configured', 'Deployment is not configured (CSRF_SECRET).');
    const { who, refusal } = await admin(request, { write: false });
    if (refusal) return refusal;
    const t = await claims(tickets.length === 1 ? tickets[0].slice(TICKET_PREFIX.length) : null, who.subject);
    if (t === 'TICKET_STORE') { deny('internal_error', 'AI_LIVE:TICKET_STORE', 503); return refuse(503, 'unavailable', 'Live sessions cannot be checked right now, so none was opened. Try again shortly.'); }
    if (typeof t === 'string') { deny('access_denied', 'AI_LIVE:' + t); return refuse(403, 'bad_ticket', 'This live session ticket is not valid. Start again.'); }
    // Resolve the key and the instructions before the socket opens, so the session starts deterministically.
    let key = null;
    try { const k = await providerKey(env, ENGINES[t.e].processor); key = typeof k?.key === 'string' && k.key.trim() ? k.key : null; } catch { key = null; }
    let instructions = '';
    if (key) {
      const r = await resolveInteraction({ env, identity: who.identity, storage: null });
      instructions = SANDBOX_NOTICE + assemble(r.data, { version: r.version }).talkerPolicy;
    }
    const { server, response } = pair({ 'Sec-WebSocket-Protocol': LIVE_PROTOCOL });
    bridge(server, t, key, instructions);
    return response;
  }

  function bridge(server, t, key, instructions) {
    const started = now();
    let ended = false, engine = null, capTimer = null, idleTimer = null, aiTimer = null;
    const frame = obj => { try { server.send(JSON.stringify(obj)); } catch { /* the browser is gone */ } };
    const timer = (fn, ms) => { const id = setTimeout(fn, ms); id?.unref?.(); return id; };
    const end = reason => {
      if (ended) return;
      ended = true;
      clearTimeout(capTimer); clearTimeout(idleTimer); clearInterval(aiTimer);
      try { engine?.close(); } catch { /* already closed */ }
      frame({ type: 'end', reason });
      try { server.close(1000, reason); } catch { /* already closed */ }
      // The one summary line: a fixed security-log event, no content. A custom model id is admin-typed text, so it is named only as custom.
      try { slog?.log('ai_live_session', 'AI_LIVE:' + String(reason).toUpperCase(), 101, { engine: t.e, model: t.c === 1 ? 'custom' : t.m, ms: Math.max(0, Math.round(now() - started)) }); } catch { /* never breaks */ }
      try { if (waitUntil && typeof slog?.flush === 'function') waitUntil(Promise.resolve(slog.flush()).catch(() => {})); } catch { /* never breaks */ }
    };
    // The AI kill switch ends a running session too, not only new ones: checked on every browser frame and every limits.aiCheckMs.
    const switchedOff = () => { if (!aiOff(env)) return false; end('ai_off'); return true; };
    const idle = () => { clearTimeout(idleTimer); idleTimer = timer(() => end('idle'), limits.idleMs); };
    server.addEventListener('message', e => {
      if (ended || switchedOff()) return;
      const d = e?.data;
      if (typeof d === 'string') {
        if (d.length > 1024) return;
        let m; try { m = JSON.parse(d); } catch { return; }
        if (m?.type === 'stop') end('client_stop');
        return;
      }
      const bytes = d instanceof ArrayBuffer ? new Uint8Array(d) : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : null;
      if (!bytes || bytes.length < 2 || bytes.length > MAX_FRAME) return;
      idle();
      engine?.sendAudio(bytes.length % 2 ? bytes.subarray(0, bytes.length - 1) : bytes);
    });
    server.addEventListener('close', () => end('client_closed'));
    server.addEventListener('error', () => end('client_closed'));
    server.accept?.();
    if (!key) { frame({ type: 'error', code: 'not_configured' }); end('not_configured'); return; }
    if (switchedOff()) return;
    capTimer = timer(() => end('session_cap'), limits.capMs);
    // ATL-46: a stored switch lives in the isolate cache, so the poll refreshes it (bounded, never throws) before it looks. env is the live env.
    aiTimer = setInterval(() => { Promise.resolve(typeof deps.refresh === 'function' ? deps.refresh() : null).catch(() => {}).then(switchedOff); }, limits.aiCheckMs); aiTimer?.unref?.();
    idle();
    const ENDS = { server_closed: 'provider_closed', session_limit: 'session_cap', error: 'error', client: 'client_stop' };
    try {
      engine = createEngine(t.e, env, { sandbox: true, key, model: t.m, customModel: t.c === 1, voice: t.v, instructions, connect,
        onAudio: pcm => { if (!ended) { try { server.send(pcm); } catch { /* the browser is gone */ } } },
        onTranscript: x => { if (!ended) frame({ type: 'transcript', who: x.role === 'user' ? 'you' : 'atlas', text: String(x.text ?? ''), final: x.final === true }); },
        // The person started speaking over ATLAS (Realtime speech_started, Gemini interrupted): the browser drops its queued playback.
        onInterrupt: () => { if (!ended) frame({ type: 'interrupt' }); },
        onError: x => { if (!ended) frame({ type: 'error', code: String(x?.code || 'provider_error') }); },
        onClose: reason => end(ENDS[reason] || 'error') });
    } catch (e) {
      frame({ type: 'error', code: e instanceof ProviderError ? e.code : 'internal' });
      end('error');
      return;
    }
    engine.start().then(ok => { if (ok && !ended) frame({ type: 'ready' }); }, () => end('error'));
  }

  const handle = async request => {
    const url = new URL(request.url);
    if (url.pathname === LIVE_TICKET_PATH) return ticket(request);
    if (url.pathname === LIVE_PATH) return upgrade(request, url);
    return null;
  };
  handle.limits = limits;
  return handle;
}
