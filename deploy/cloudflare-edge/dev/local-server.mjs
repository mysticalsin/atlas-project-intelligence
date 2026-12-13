// DEV ONLY. Load-test target for tools/loadgen: the real edge Worker (handle(): Access JWT check, Origin and CSRF, kill switches,
// routing), the real Library over a FILE-backed node:sqlite database, and the real voice Session behind a WebSocket, with a FAKE
// AI that has realistic latencies. No network, no Cloudflare account, no paid provider: every fetch except the local key
// directory is refused, and the Workers AI binding throws. Bound to 127.0.0.1 only; never deploy this file.
//
//   node dev/local-server.mjs [--port 8799] [--db /path/atlas.sqlite] [--seed 0] [--tenant <uuid> [--tenants N]] [--backlog 4096]
//
// Tenant mode (--tenant, or LOADGEN_TENANT): the Worker env is a production-style tenant-enforced deployment (ATLAS_TENANT_ISOLATION
// is not local-synthetic), so Library gets tenantEnforced:true and the indexed ATL-103/104 paths run instead of the whole-library
// fallback. The tenant is NOT a header: the local Access token is signed with sub "<tid>:<oid>" and handle() derives the tenant from
// the verified token (authz.tenantOf), exactly like Entra. --tenants N spreads virtual users over N tenant ids, deterministically by
// email (tenant 0 is --tenant, the rest differ only in the last group). Default stays local-synthetic (blank tenant, legacy scan).
//
// Identity (dev only, trusted ONLY here): the request carries x-atlas-dev-user (an email) and optional x-atlas-dev-role
// (user|admin). This server signs a local Access token for it and runs the real handle(), so the production verification path runs
// for every request. The server refuses to start unless it is bound to loopback.
//
// Topology matches production on purpose: ONE LibraryStore (a single Library, so every library call is serialized on this
// thread, exactly the Durable Object ceiling), and one Interview object per signed-in person with the real SessionSlot.
// Extra endpoints for the load generator (loopback only): GET /__loadgen/stats (event-loop delay, CPU, memory, counters; resets
// the interval window on each read) and POST /__loadgen/reset.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { handle } from '../src/app.js';
import { TENANT_ID } from '../src/authz.js';
import { Library } from '../src/library.js';
import { FakeVectorize } from '../test/fake-vectorize.js';
import { maybeRegister } from '../src/tenant-registry.js';
import { libraryRoutes } from '../src/library-routes.js';
import { memorySql } from '../test/sqlite.js';
import { Session } from '../src/session.js';
import { SessionSlot } from '../src/session-slot.js';
import { limitRoute } from '../src/ratelimit.js';
import { postRun } from '../src/voice-runs.js';
const DEV_AUDIT_SALT = 'atlas-dev-audit-salt'; // same dev value as dev/local-edge.mjs

const argv = process.argv.slice(2), arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const HOST = '127.0.0.1', PORT = Number(arg('--port', process.env.LOCAL_SERVER_PORT || 8799));
const BACKLOG = Number(arg('--backlog', 4096)); // accept queue asked of the kernel (see the listen() note below)
const DB = arg('--db', path.join(process.env.TMPDIR || os.tmpdir(), `atlas-loadgen-${process.pid}.sqlite`));
const TENANT_ARG = String(arg('--tenant', process.env.LOADGEN_TENANT || '')).trim().toLowerCase();
if (TENANT_ARG && !TENANT_ID.test(TENANT_ARG)) throw new Error('local-server: --tenant must be a tenant UUID.');
const TENANT_COUNT = TENANT_ARG ? Math.max(1, Math.min(1000, Number(arg('--tenants', process.env.LOADGEN_TENANTS || 1)) || 1)) : 0;
const TENANTS = Array.from({ length: TENANT_COUNT }, (_, i) => i === 0 ? TENANT_ARG : TENANT_ARG.slice(0, 24) + (parseInt(TENANT_ARG.slice(24), 16) + i).toString(16).padStart(12, '0').slice(-12));
const emailDigest = email => crypto.createHash('sha256').update(email).digest();
const tenantFor = email => TENANT_COUNT ? TENANTS[emailDigest(email).readUInt32BE(0) % TENANT_COUNT] : '';
const oidFor = email => { const h = emailDigest(email).toString('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`; }; // a stable v4-shaped object id
const ORIGIN = `http://${HOST}:${PORT}`, TEAM = 'local.invalid', AUD = 'local-aud';
// Fake AI latencies in ms (a Workers AI round trip is slower and noisier; these are deliberately modest). Override by env.
const LAT = { stt: Number(process.env.FAKE_STT_MS || 250), first: Number(process.env.FAKE_TALKER_FIRST_MS || 350), chunk: Number(process.env.FAKE_TALKER_CHUNK_MS || 150),
  tts: Number(process.env.FAKE_TTS_MS || 120), analyst: Number(process.env.FAKE_ANALYST_MS || 500), report: Number(process.env.FAKE_REPORT_MS || 800) };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- the same-process stand-ins ----------------------------------------------------------------------------------------------
const { publicKey, privateKey } = await crypto.webcrypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...(await crypto.webcrypto.subtle.exportKey('jwk', publicKey)), kid: 'local' };
globalThis.fetch = async url => { // the only fetch this process answers is the local key directory; a paid provider is unreachable by construction
  const u = String(url instanceof Request ? url.url : url);
  if (u === `https://${TEAM}/cdn-cgi/access/certs`) return new Response(JSON.stringify({ keys: [jwk] }));
  throw new TypeError('local-server: outbound fetch is refused (' + new URL(u).host + ').');
};
const b64u = b => Buffer.from(b).toString('base64url');
const tokens = new Map(); // "email|role" -> { token, exp }; a token lives an hour, like Access
async function tokenFor(email, role) {
  const key = email + '|' + role, now = Math.floor(Date.now() / 1000), hit = tokens.get(key);
  if (hit && hit.exp - now > 600) return hit.token;
  const body = { aud: [AUD], iss: `https://${TEAM}`, sub: TENANT_COUNT ? `${tenantFor(email)}:${oidFor(email)}` : 'local:' + email, email, exp: now + 3600, iat: now, ...(role === 'admin' ? { custom: { roles: ['ATLAS.Admin'] } } : {}) };
  const input = b64u(JSON.stringify({ alg: 'RS256', kid: 'local' })) + '.' + b64u(JSON.stringify(body));
  const token = input + '.' + b64u(await crypto.webcrypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(input)));
  if (tokens.size > 200000) tokens.clear();
  tokens.set(key, { token, exp: now + 3600 });
  return token;
}

// ---- fake voice AI (STT/TTS/talker/analyst), same contract as the Session's ai object (see dev/voice-bench.mjs) -----------------
const MS_PER_CHAR = 50, BYTES_PER_MS = 48; // 24 kHz PCM16 mono: the fake synthesiser returns 50 ms of audio per character
const pcmCache = new Map();
const pcmFor = text => { const n = Math.round(text.length * MS_PER_CHAR * BYTES_PER_MS); if (!pcmCache.has(n)) pcmCache.set(n, new Uint8Array(n).fill(1)); return pcmCache.get(n); };
const REPLIES = ['Thanks, that helps me place it. ', 'What was the number before the change, and where did it come from?',
  'Understood. Who on the client side adopted it first? ', 'Could you give one concrete example from that month?'];
let turn = 0;
const fakeAi = {
  async transcribe() { await sleep(LAT.stt); return 'We rebuilt the routing step and the queue time fell from forty to twelve minutes.'; },
  async *chatStream() { await sleep(LAT.first); const n = turn++; yield REPLIES[n % 4]; await sleep(LAT.chunk); yield REPLIES[(n + 1) % 4]; },
  async synthesize(text) { await sleep(LAT.tts); return pcmFor(text); },
  async analyst() { await sleep(LAT.analyst); return []; },
  async report() { await sleep(LAT.report); return 'Candidate summary (synthetic).'; },
};

// ---- Durable Object stand-ins ------------------------------------------------------------------------------------------------
function objectStorage() {
  const m = new Map();
  return {
    async get(keys) { if (Array.isArray(keys)) { const out = new Map(); for (const k of keys) if (m.has(k)) out.set(k, m.get(k)); return out; } return m.get(keys); },
    async put(a, v) { if (arguments.length === 1 && a && typeof a === 'object') { for (const [k, x] of Object.entries(a)) m.set(k, x); return; } m.set(a, v); },
    async delete(keys) { for (const k of [].concat(keys)) m.delete(k); },
    async list({ prefix } = {}) { const out = new Map(); for (const [k, v] of m) if (!prefix || String(k).startsWith(prefix)) out.set(k, v); return out; },
  };
}
const interviews = new Map(); // object name -> { storage, slot }, one per signed-in person like production
const interviewOf = name => { let o = interviews.get(name); if (!o) interviews.set(name, o = { storage: objectStorage(), slot: new SessionSlot() }); return o; };
const conns = new Map(); // connection id -> the socket wrapper waiting for its handshake
const stats = { http: { total: 0, s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0 }, ws: { opened: 0, open: 0, refused: 0, closed: 0, bytesOut: 0, bytesIn: 0, sessionsEnded: {} }, metrics: {} };

const pending = new Set();
const waitUntil = p => { const q = Promise.resolve(p); pending.add(q); q.finally(() => pending.delete(q)).catch(() => {}); };
// ATL-107: one Library per object name (LIBRARY_ROUTING=tenant gives each tenant its own; the file-backed DB is the 'global' object). No complete/embed/rater: no model is ever called.
const libMeter = { statements: 0, rows: 0 }; // ATL-113 meter shared by every Library: SQL statements and rows handed back, read through /__loadgen/stats
const libs = new Map(), regMemos = new Map();
const libFor = name => { if (!libs.has(name)) libs.set(name, new Library(memorySql(name === 'global' ? DB : ':memory:'), { auditKey: DEV_AUDIT_SALT, services: { teams: null }, vectors: new FakeVectorize({ dimensions: 1024 }) })); libs.get(name).observe(libMeter); return libs.get(name); };
const lib = libFor('global');
const env = { ORIGIN, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, CSRF_SECRET: 'local-only', LOG_SALT: DEV_AUDIT_SALT, TALKER_MODEL: 'local-fake', TTS_VOICE: 'local-fake',
  TRIGGER_SECRET: 'local-trigger-secret',
  ...(TENANT_COUNT ? { ATLAS_TENANT_ISOLATION: 'enforced', ATLAS_SYSTEM_TENANT: TENANTS[0] } : { ATLAS_TENANT_ISOLATION: 'local-synthetic', ATLAS_DEV_IDENTITY: '1' }),
  ATLAS_ADMIN_ROLES: 'ATLAS.Admin', ATLAS_PRESALES_ROLES: 'ATLAS.Presales,ATLAS.Publish', ATLAS_REVIEWER_ROLES: 'ATLAS.Reviewer,ATLAS.Review',
  AI: { run: async () => { throw new Error('local-server: no AI provider is reachable from the load-test target.'); }, toMarkdown: async () => { throw new Error('no AI'); } },
  INTERVIEW: { idFromName: n => n, get: name => ({ fetch: request => interviewFetch(name, request) }) },
  ...(process.env.LIBRARY_ROUTING ? { LIBRARY_ROUTING: process.env.LIBRARY_ROUTING } : {}),
  LIBRARY: { idFromName: n => n, get: name => ({ fetch: r => { if (!regMemos.has(name)) regMemos.set(name, { day: '' }); maybeRegister(env, r, regMemos.get(name), waitUntil); return libraryRoutes(r, libFor(name), { waitUntil, env, log: () => {} }); } }) } };
if (!/^127\./.test(HOST)) throw new Error('local-server binds loopback only.');

async function interviewFetch(name, request) {
  const url = new URL(request.url), obj = interviewOf(name);
  if (url.pathname === '/api/limit') return limitRoute(request, obj.storage);
  if (url.pathname !== '/api/voice') return new Response(JSON.stringify({ error: 'Not available on the load-test target.' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
  const conn = conns.get(request.headers.get('x-loadgen-conn') || '');
  if (!conn) return new Response('No socket.', { status: 400 });
  const identity = { user: request.headers.get('x-atlas-user') || '', role: request.headers.get('x-atlas-role') || 'user', mail: request.headers.get('x-atlas-email') || '', tenant: request.headers.get('x-atlas-tenant') || '', tenantEnforced: request.headers.get('x-atlas-tenant-enforced') === '1' };
  const REPLACED = 'This interview continued in another window. Nothing was approved.';
  const session = await obj.slot.install(() => new Session({
    io: { send: e => conn.send(JSON.stringify(e)), sendBytes: b => conn.send(b), close: () => conn.close(1000, 'ended') },
    ai: fakeAi, csrf: request.headers.get('x-atlas-csrf') || '', voice: 'atlas', captureRequired: true, model: env.TALKER_MODEL, admin: request.headers.get('x-atlas-admin') === '1', memory: null,
    metric: (n, v) => { if (n === 'session_end') stats.ws.sessionsEnded[v.reason] = (stats.ws.sessionsEnded[v.reason] || 0) + 1; stats.metrics[n] = (stats.metrics[n] || 0) + 1; },
    sttModel: 'fake', onRun: summary => waitUntil(postRun(env, identity, summary)),
  }), REPLACED);
  if (!session) { conn.send(JSON.stringify({ type: 'error', message: REPLACED, code: 'voice-contract' })); conn.close(1000, 'ended'); conn.session = null; }
  else conn.session = session;
  return new Response(null, { status: 200, headers: { 'x-loadgen-ws': 'ok' } });
}

// ---- WebSocket (RFC 6455, server side, just enough: no extensions; the generator is the only client) -----------------------------
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
function frame(op, payload) {
  const n = payload.length, head = n < 126 ? Buffer.from([0x80 | op, n]) : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 255]) : (() => { const h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); return h; })();
  return Buffer.concat([head, payload]);
}
class Conn {
  constructor(socket) { this.socket = socket; this.buf = Buffer.alloc(0); this.frag = null; this.closed = false; this.session = null; this.ready = false; this.early = []; }
  send(data) {
    if (!this.ready) { this.early.push(() => this.send(data)); return; } // a reply to the very first connect (replaced window) waits for the handshake
    if (this.closed) return;
    const isText = typeof data === 'string', payload = isText ? Buffer.from(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    stats.ws.bytesOut += payload.length;
    try { this.socket.write(frame(isText ? 1 : 2, payload)); } catch { /* closed */ }
  }
  close(code = 1000, reason = '') {
    if (!this.ready) { this.early.push(() => this.close(code, reason)); return; }
    if (this.closed) return; this.closed = true;
    const r = Buffer.from(reason); const p = Buffer.alloc(2 + r.length); p.writeUInt16BE(code); r.copy(p, 2);
    try { this.socket.write(frame(8, p)); this.socket.end(); } catch { /* closed */ }
  }
  onData(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      const b = this.buf; if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0, op = b[0] & 15, masked = (b[1] & 0x80) !== 0; let len = b[1] & 127, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; } else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
      if (len > 1 << 20) { this.socket.destroy(); return; }
      if (b.length < off + (masked ? 4 : 0) + len) return;
      const mask = masked ? b.subarray(off, off + 4) : null; if (masked) off += 4;
      const payload = Buffer.from(b.subarray(off, off + len)); if (mask) for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
      this.buf = b.subarray(off + len);
      if (op === 8) { this.close(1000, ''); return; }
      if (op === 9) { try { this.socket.write(frame(10, payload)); } catch { /* closed */ } continue; }
      if (op === 10) continue;
      let o = op, data = payload;
      if (op === 0) { if (!this.frag) continue; this.frag.parts.push(payload); if (!fin) continue; o = this.frag.op; data = Buffer.concat(this.frag.parts); this.frag = null; }
      else if (!fin) { this.frag = { op, parts: [payload] }; continue; }
      stats.ws.bytesIn += data.length;
      this.message(o === 1 ? data.toString() : new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    }
  }
  message(data) {
    const s = this.session; if (!s) return;
    try { if (typeof data === 'string') s.onText(data); else s.onBinary(data); }
    catch { s.fail('The session stopped safely. No story was approved.', 'voice-failed', 'exception'); }
  }
}

// ---- HTTP ------------------------------------------------------------------------------------------------------------------
const PAGE = '<!doctype html><title>ATLAS load-test target</title>';
const loop = monitorEventLoopDelay({ resolution: 5 }); loop.enable();
let cpuMark = process.cpuUsage(), wallMark = process.hrtime.bigint();
function dbBytes() { let n = 0; for (const s of ['', '-wal']) { try { n += fs.statSync(DB + s).size; } catch { /* absent */ } } return n; }
function statsSnapshot(reset) {
  const cpu = process.cpuUsage(cpuMark), wall = Number(process.hrtime.bigint() - wallMark) / 1000, mem = process.memoryUsage();
  const out = { at: Date.now(), windowMs: Math.round(wall / 1000), cpuPct: Math.round(((cpu.user + cpu.system) / wall) * 1000) / 10,
    loopMs: { p50: loop.percentile(50) / 1e6, p99: loop.percentile(99) / 1e6, max: loop.max / 1e6, mean: loop.mean / 1e6 },
    rssMB: Math.round(mem.rss / 1048576), heapMB: Math.round(mem.heapUsed / 1048576), dbMB: Math.round(dbBytes() / 1048576 * 10) / 10,
    mode: TENANT_COUNT ? { tenantEnforced: true, tenants: TENANT_COUNT } : { tenantEnforced: false }, library: { ...libMeter },
    http: stats.http, ws: stats.ws, interviewObjects: interviews.size, metrics: stats.metrics };
  if (reset) { libMeter.statements = 0; libMeter.rows = 0; loop.reset(); cpuMark = process.cpuUsage(); wallMark = process.hrtime.bigint(); }
  return JSON.parse(JSON.stringify(out));
}
const klass = s => s >= 500 ? 's5xx' : s >= 400 ? 's4xx' : s >= 300 ? 's3xx' : 's2xx';
const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };

// The request line is a path: it is appended to the origin, never resolved against it. new URL('//x', ORIGIN) is a scheme-relative URL
// (host 'x'), and new URL('//', ORIGIN) throws.
const targetUrl = raw => new URL(String(raw || '/').startsWith('/') ? ORIGIN + raw : String(raw), ORIGIN);
async function toRequest(req, body) {
  const url = targetUrl(req.url), headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && !k.startsWith('x-atlas-dev-')) headers.set(k, v);
  const user = String(req.headers['x-atlas-dev-user'] || ''), role = req.headers['x-atlas-dev-role'] === 'admin' ? 'admin' : 'user';
  headers.delete('cf-access-jwt-assertion');
  if (user) headers.set('cf-access-jwt-assertion', await tokenFor(user, role));
  // A GET or HEAD body is dropped: the Request constructor refuses one (it would otherwise be a 500 before handle() runs).
  const bodyless = req.method === 'GET' || req.method === 'HEAD';
  return new Request(url, { method: req.method, headers, ...(!bodyless && body ? { body, duplex: 'half' } : {}) });
}
// The request body as a stream, the way the Workers runtime hands it over, so the Worker's own bounded readers decide how much is read
// (buffering it here first held every flood whole in this process). Backpressure pauses the socket; drain() discards whatever the Worker
// did not read, so node:http can answer without resetting a client that is still sending. null when the request carries no body.
function bodyStream(req) {
  if (req.method === 'GET' || req.method === 'HEAD' || !(Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding'])) return { stream: null, drain: async () => { req.resume(); } };
  let dropped = false;
  const ended = new Promise(r => { req.once('end', r); req.once('close', r); });
  const stream = new ReadableStream({
    start(c) {
      req.on('data', d => { if (dropped) return; c.enqueue(new Uint8Array(d.buffer, d.byteOffset, d.byteLength)); if (c.desiredSize <= 0) req.pause(); });
      req.once('end', () => { if (!dropped) try { c.close(); } catch { /* cancelled */ } });
      req.once('error', e => { if (!dropped) try { c.error(e); } catch { /* cancelled */ } });
    },
    pull() { req.resume(); },
    cancel() { dropped = true; req.resume(); },
  }, { highWaterMark: 1 << 16, size: c => c.byteLength });
  return { stream, drain: async () => { dropped = true; req.resume(); await ended; } };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = targetUrl(req.url);
    if (url.pathname === '/__loadgen/stats') return json(res, 200, statsSnapshot(url.searchParams.get('reset') === '1'));
    if (url.pathname === '/__loadgen/exit' && req.method === 'POST') { json(res, 200, { ok: true }); setTimeout(() => process.exit(0), 50); return; } // lets a runner stop the server without signalling it
    if (url.pathname === '/__loadgen/reset' && req.method === 'POST') { stats.http = { total: 0, s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0 }; stats.metrics = {}; stats.ws.sessionsEnded = {}; return json(res, 200, { ok: true }); }
    // CONNECT, TRACE and TRACK cannot be a WHATWG Request (the constructor throws), so they cannot reach handle(): a 405 here, never a 500.
    // The body is read first: answering before it is consumed makes node:http reset the connection under a client still writing.
    if (/^(CONNECT|TRACE|TRACK)$/i.test(req.method)) { for await (const _ of req) { /* drain */ } stats.http.total++; stats.http.s4xx++; return json(res, 405, { error: 'Method not allowed.' }); }
    const body = bodyStream(req);
    const response = await handle(await toRequest(req, body.stream), env, PAGE, { waitUntil, log: () => {} });
    await body.drain();
    stats.http.total++; stats.http[klass(response.status)]++;
    const out = {}; response.headers.forEach((v, k) => { out[k] = v; });
    res.writeHead(response.status, out); res.end(Buffer.from(await response.arrayBuffer()));
  } catch (e) { stats.http.total++; stats.http.s5xx++; if (!res.headersSent) json(res, 500, { error: 'local-server: ' + (e?.name || 'Error') }); else res.end(); }
});
server.keepAliveTimeout = 120000; server.headersTimeout = 125000; server.requestTimeout = 0;

server.on('upgrade', async (req, socket) => {
  socket.on('error', () => {});
  const refuse = (status, text) => { stats.ws.refused++; try { socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { /* closed */ } };
  const url = targetUrl(req.url), key = req.headers['sec-websocket-key'];
  if (url.pathname !== '/api/voice' || String(req.headers.upgrade).toLowerCase() !== 'websocket' || !key) return refuse(400, 'Bad Request');
  const id = crypto.randomUUID(), conn = new Conn(socket); conns.set(id, conn);
  try {
    const request = await toRequest(req, null); request.headers.set('x-loadgen-conn', id);
    const response = await handle(request, env, PAGE, { waitUntil, log: () => {} });
    stats.http.total++; stats.http[klass(response.status)]++;
    if (response.status !== 200 || response.headers.get('x-loadgen-ws') !== 'ok') { await response.arrayBuffer().catch(() => {}); return refuse(response.status, 'Refused'); }
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    stats.ws.opened++; stats.ws.open++; conn.ready = true; for (const f of conn.early.splice(0)) f();
    socket.on('data', c => conn.onData(c));
    const gone = () => { if (conn.closed && conn.gone) return; conn.gone = true; conn.closed = true; stats.ws.open--; stats.ws.closed++; const s = conn.session; if (s && !s.finished) s.end(false, 'socket_close'); };
    socket.on('close', gone); socket.on('error', gone);
  } catch { refuse(500, 'Error'); }
  finally { conns.delete(id); }
});

// Accept queue: connections that arrive while the event loop is busy wait here. Node's implicit default is 511; the explicit
// --backlog (4096) lets a host whose kernel allows it (Linux 5.4+: net.core.somaxconn 4096) queue a whole arrival burst. macOS clamps
// it to kern.ipc.somaxconn (128 by default) and resets the rest (grief G7, test/local-server-backlog.test.js): on a Mac, load runs
// above about 200 arrivals/s need that system setting raised by the operator, or their net_reset errors are this queue, not the app.
server.listen({ port: PORT, host: HOST, backlog: BACKLOG }, () => console.log(`ATLAS load-test target on ${ORIGIN}  db=${DB}  (DEV ONLY: x-atlas-dev-user identity, fake AI, loopback)`));
const stop = () => { server.close(); try { fs.rmSync(DB, { force: true }); fs.rmSync(DB + '-wal', { force: true }); fs.rmSync(DB + '-shm', { force: true }); } catch { /* best effort */ } process.exit(0); };
if (!argv.includes('--keep-db')) { process.on('SIGINT', stop); process.on('SIGTERM', stop); }
