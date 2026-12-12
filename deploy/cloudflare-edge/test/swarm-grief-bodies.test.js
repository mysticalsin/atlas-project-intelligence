// Grief swarm: a request body sent chunked (no Content-Length, or a lying one) must never be read past the route's cap. A Worker isolate
// has 128 MB; the platform lets a request body through up to 100 MB (more on larger plans), and request.text() of that is the bytes plus
// a UTF-16 string. Found by dev/grief-fuzz.mjs (memory blow-up on the local target), then pinned here route by route against the real code:
// the handler pulls from a counting stream and the property is "bytes pulled <= cap + slack" for every flood size above the cap. The API, MCP
// and live-ticket caps are 3 x their character limit (UTF-8 bytes per UTF-16 unit), so their existing length checks stay as they were.
// Seeds: test/fixtures/swarm-seeds/grief/body-*.json (replayed below through the same property).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { forAll } from './prop.js';
import { session, ENV as BASE, ORIGIN, ns } from './security-harness.js';
import { handle } from '../src/app.js';
import { handleApiV1 } from '../src/api-v1.js';
import { handleMcp } from '../src/mcp.js';
import { liveRoutes, LIVE_TICKET_PATH } from '../src/ai-live.js';
import { makeVerifier, delegated, limiter, seededLibrary, ENV as API_ENV, ORIGIN as API_ORIGIN, NOW } from './api-helpers.js';

const SEEDS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/swarm-seeds/grief');
const T = '11111111-1111-4111-8111-111111111111', OID = '22222222-2222-4222-8222-222222222222';
const SLACK = 4 * 65536; // a stream may have a few chunks queued ahead of the reader

// A body that is `total` bytes of JSON-ish text, produced lazily `chunk` bytes at a time; `pulled()` is how much the reader asked for.
function flood(total, chunk) {
  let pulled = 0; const piece = new TextEncoder().encode('{"a":"' + 'x'.repeat(Math.max(0, chunk - 6)));
  const stream = new ReadableStream({ pull(c) { if (pulled >= total) { c.close(); return; } pulled += piece.length; c.enqueue(piece.slice()); } }, { highWaterMark: 0 });
  return { stream, pulled: () => pulled };
}
const sink = async r => { try { await r.arrayBuffer(); } catch { /* cancelled */ } return new Response('{}', { headers: { 'Content-Type': 'application/json' } }); };
// Durable Object stand-ins that read what they are sent, as the real ones do (worker.js request.json(), memory-routes request.json()).
const env = { ...BASE, ATLAS_TENANT_ISOLATION: 'enforced', ATLAS_SYSTEM_TENANT: T, TRIGGER_SECRET: 's'.repeat(32), INTERVIEW: ns(sink), LIBRARY: ns(sink) };
const me = await session(env, { sub: `${T}:${OID}` });
const lib = await seededLibrary();
const tok = await delegated();
const live = liveRoutes({ env: { ORIGIN, CSRF_SECRET: 'c'.repeat(32) }, providerKey: async () => ({ key: null, source: 'none' }),
  verifyAdmin: async () => ({ subject: `${T}:${OID}`, identity: { user: `${T}:${OID}`, tenant: T, tenantEnforced: true } }), slog: { log() {} }, now: () => NOW,
  connect: async () => { throw new Error('no provider'); }, pair: () => { throw new Error('no socket'); } });

const post = (base, p, body, headers) => new Request(base + p, { method: 'POST', headers, body, duplex: 'half' });
// route -> (stream, lie) => Promise<Response>. `lie`: send a small Content-Length that the body does not keep to.
const ROUTES = {
  consent: { cap: 16384, go: (s, lie) => me.go('/api/consent', { method: 'POST', body: s, headers: { 'Content-Type': 'application/json', ...lie } }) },
  'me-erase': { cap: 16384, go: (s, lie) => me.go('/api/me/erase', { method: 'POST', body: s, headers: { 'Content-Type': 'application/json', ...lie } }) },
  memory: { cap: 131072, go: (s, lie) => me.go('/api/memory/forget', { method: 'POST', body: s, headers: { 'Content-Type': 'application/json', ...lie } }) },
  triggers: { cap: 16384, go: (s, lie) => handle(post(ORIGIN, '/api/triggers', s, { Authorization: 'Bearer ' + 's'.repeat(32), 'Content-Type': 'application/json', ...lie }), env, '<html></html>') },
  'api-v1-match': { cap: 16384 * 3, go: (s, lie) => handleApiV1(post(API_ORIGIN, '/api/v1/match', s, { authorization: 'Bearer ' + tok, 'content-type': 'application/json', ...lie }), { verifier: makeVerifier(), env: API_ENV, lib, rateLimit: limiter(), now: () => NOW }) },
  mcp: { cap: 65536 * 3, go: (s, lie) => handleMcp(post(API_ORIGIN, '/mcp', s, { authorization: 'Bearer ' + tok, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...lie }), { verifier: makeVerifier(), env: API_ENV, lib, rateLimit: limiter(), now: () => NOW }) },
  'ai-live-ticket': { cap: 2048 * 3, go: (s, lie) => live(post(ORIGIN, LIVE_TICKET_PATH, s, { Origin: ORIGIN, 'Content-Type': 'application/json', ...lie })) },
};

async function check({ route, total, chunk, lie }) {
  const { cap, go } = ROUTES[route], f = flood(total, chunk);
  const res = await go(f.stream, lie ? { 'Content-Length': '100' } : {});
  await res.arrayBuffer().catch(() => {});
  assert.ok(res.status >= 400 && res.status < 500, `${route}: an over-cap body is refused with a 4xx (got ${res.status})`);
  assert.ok(f.pulled() <= cap + SLACK, `${route}: pulled ${f.pulled()} bytes of a ${total}-byte body; cap ${cap}`);
}

test('every edge body reader stops at its cap, whatever the flood size (property, chunked bodies)', { timeout: 240000 }, async () => {
  await forAll('bounded body reads', r => ({ route: r.pick(Object.keys(ROUTES)), total: r.pick([ROUTES.mcp.cap * 2, 3 << 20, 24 << 20]), chunk: r.pick([1024, 16384, 65536]), lie: r.bool(0.3) }), check, { seed: 4242, runs: 42 });
});

test('grief body seeds replay clean', { timeout: 120000 }, async () => {
  const files = fs.readdirSync(SEEDS).filter(f => f.startsWith('body-') && f.endsWith('.json'));
  assert.ok(files.length >= 1);
  const broken = [];
  for (const f of files) for (const c of JSON.parse(fs.readFileSync(path.join(SEEDS, f), 'utf8')).cases) { try { await check(c); } catch (e) { broken.push(e.message); } }
  assert.deepEqual(broken, []);
});

test('a body under the cap still reaches the handler (no regression for real callers)', async () => {
  const ok = await me.go('/api/consent', { method: 'POST', body: JSON.stringify({ memory: false }), headers: { 'Content-Type': 'application/json' } });
  assert.equal(ok.status, 200);
  const erase = await me.go('/api/me/erase', { method: 'POST', body: JSON.stringify({ confirmed: false }), headers: { 'Content-Type': 'application/json' } });
  assert.equal(erase.status, 400, 'the confirmation check still runs on the bounded body');
  const trig = await handle(post(ORIGIN, '/api/triggers', '{', { Authorization: 'Bearer ' + 's'.repeat(32), 'Content-Type': 'application/json' }), env, '<html></html>');
  assert.notEqual(trig.status, 413);
});
