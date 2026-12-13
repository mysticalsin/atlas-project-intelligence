// ATL-68: the real worker.js Interview object over fakes (the same two stubs as swarm-session-lease: cloudflare:workers and the built page),
// plus a fake LibraryStore that serves a draft runtime. Import this file FIRST in a test: it installs the module hooks and the socket fakes.
import { registerHooks } from 'node:module';
import { DEFAULT_V0, hashConfig } from '../src/interaction.js';

registerHooks({
  resolve(spec, ctx, next) {
    if (spec === 'cloudflare:workers') return { url: 'data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }', shortCircuit: true };
    if (spec.endsWith('.html')) return { url: 'data:text/javascript,export default "";', shortCircuit: true };
    return next(spec, ctx);
  },
});
export const { Interview } = await import('../src/worker.js');
export const { VoiceGate } = await import('../src/worker.js');
const RealResponse = globalThis.Response, RealRequest = globalThis.Request;
globalThis.Response = Object.setPrototypeOf(function Response(body, init = {}) {
  return init.status === 101 ? { status: 101, ok: false, webSocket: init.webSocket } : new RealResponse(body, init);
}, RealResponse);
export class Sock {
  constructor() { this.listeners = {}; this.sent = []; this.closed = false; }
  accept() {}
  addEventListener(type, f) { (this.listeners[type] ||= []).push(f); }
  send(x) { if (this.closed) throw new Error('closed'); this.sent.push(x); }
  close() { if (this.closed) return; this.closed = true; queueMicrotask(() => this.fire('close')); }
  fire(type, e = {}) { for (const f of this.listeners[type] || []) f(e); }
}
globalThis.WebSocketPair = class { constructor() { const client = new Sock(), server = new Sock(); client.peer = server; Object.assign(this, { 0: client, 1: server }); } };
const metricLog = console.log; console.log = line => { if (!String(line).includes('atlas_metric')) metricLog(line); };

export const clone = x => JSON.parse(JSON.stringify(x));
export const DRAFT = 'd'.repeat(32);
export const memStorage = () => {
  const m = new Map();
  return { m, get: async k => structuredClone(m.get(k)), put: async (k, v) => { m.set(k, structuredClone(v)); }, delete: async k => m.delete(k) };
};
export const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(r => setImmediate(r)); };
export const draftOf = async edit => { const data = clone(DEFAULT_V0); edit?.(data); return { version: 'draft', hash: await hashConfig(data), data }; };
// A fake library: draft id -> runtime body (or a function returning a Response). `published` is what studio/runtime would answer.
export function fakeLibrary({ drafts = {}, published = null } = {}) {
  const calls = [];
  const fetch = async req => {
    const url = new URL(req.url); calls.push({ method: req.method, path: url.pathname, role: req.headers.get('x-atlas-role'), user: req.headers.get('x-atlas-user'), tenant: req.headers.get('x-atlas-tenant'), body: req.method === 'POST' ? await req.text() : null });
    const m = /^\/api\/library\/studio\/drafts\/([0-9a-f]{32})\/runtime$/.exec(url.pathname);
    if (m) { const d = drafts[m[1]]; if (!d || req.headers.get('x-atlas-role') !== 'admin') return new RealResponse(JSON.stringify({ error: 'Draft not found.' }), { status: 404 }); return typeof d === 'function' ? d() : new RealResponse(JSON.stringify(d), { headers: { 'content-type': 'application/json' } }); }
    if (url.pathname === '/api/library/studio/runtime') return new RealResponse(JSON.stringify(published || { version: 0, hash: '0'.repeat(64), data: DEFAULT_V0, source: 'fallback' }), { headers: { 'content-type': 'application/json' } });
    return new RealResponse(JSON.stringify({ stored: true }), { headers: { 'content-type': 'application/json' } });
  };
  return { calls, env: { idFromName: n => n, get: () => ({ fetch }) } };
}
// One person's Interview object. connect(headers) -> the 101 response; its socket's peer is the server side that the object listens on.
export function world({ library = fakeLibrary(), extraEnv = {} } = {}) {
  const waits = [], env = { LIBRARY: library.env, TALKER_MODEL: 'env-talker', ...extraEnv };
  const io = new Interview({ storage: memStorage(), waitUntil: p => waits.push(Promise.resolve(p).catch(() => {})) }, env);
  const connect = (headers = {}) => io.fetch(new RealRequest('https://atlas.internal/api/voice', { headers: { 'x-atlas-user': 'admin-sub', 'x-atlas-role': 'admin', 'x-atlas-email': 'boss@example.test', 'x-atlas-tenant': '', 'x-atlas-admin': '1', 'x-atlas-csrf': 'tok', ...headers } }));
  const events = res => res.webSocket.peer.sent.filter(x => typeof x === 'string').map(x => JSON.parse(x));
  return { io, env, library, connect, events, waits, session: () => io.slot.session, settle: async () => { await settle(); await Promise.all(waits.splice(0)); await settle(); } };
}
