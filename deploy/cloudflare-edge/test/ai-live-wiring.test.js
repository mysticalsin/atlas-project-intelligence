// ATL-130 integration: the live showcase routes through the real Worker (app.js handle) with a real Library behind a fake Durable Object
// namespace. Access (admin role AND operator tenant), Origin + CSRF on the ticket, the `ai-live` budget, the subprotocol ticket, fleet-wide
// single use in the operator store (fail closed), the session summary in the security log, and the admin's data rights over the ai_keys
// rows they set. No network: the provider socket is a fake returned by a stubbed fetch. Every key is an obviously fake test value.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library, sqlOf } from './hold.js';
import { memorySql } from './sqlite.js';
import { libraryRoutes } from '../src/library-routes.js';
import { limitRoute, LIMITS } from '../src/ratelimit.js';
import { FakeStorage } from './reconnect-harness.js';
import { ORIGIN, TEAM, session, ns } from './security-harness.js';
import { handle } from '../src/app.js';
import { useLiveTicket, TICKET_SWEEP_GRACE_MS } from '../src/ai-keys.js';
import { secEvent } from '../src/security-log.js';

const TID = 'aaaaaaaa-0000-4000-8000-000000000001', OTHER = 'dddddddd-0000-4000-8000-000000000004';
const OID = 'bbbbbbbb-0000-4000-8000-000000000002', OID2 = 'cccccccc-0000-4000-8000-000000000003';
const SECRET = 'test-ai-keys-secret-not-real-0123456789abcdef', KEY = 'sk-test-not-real-LIVEWIRING-AAAAAAAAQ2f7';
const TICKET = '/api/admin/ai/live/ticket', LIVE = '/api/admin/ai/live', P = '/api/admin/ai/providers';
const tick = () => new Promise(r => setImmediate(r));

function world(extra = {}) {
  const stores = new Map(), stFor = n => stores.get(n) || stores.set(n, new FakeStorage()).get(n);
  const libs = new Map(), libFor = n => libs.get(n) || libs.set(n, new Library(memorySql(), { auditKey: 'synthetic-log-salt' })).get(n);
  const itv = ns(async (r, name) => (new URL(r.url).pathname === '/api/limit' ? limitRoute(r, stFor(name)) : new Response('{}')));
  const env = { ORIGIN, ACCESS_AUD: 'aud-123', ACCESS_TEAM_DOMAIN: TEAM, CSRF_SECRET: 'test-secret', LOG_SALT: 'synthetic-log-salt', ATLAS_SYSTEM_TENANT: TID,
    ATLAS_ADMIN_ROLES: 'ATLAS.Admin', ATLAS_PRESALES_ROLES: 'ATLAS.Presales', ATLAS_REVIEWER_ROLES: 'ATLAS.Reviewer', AI_KEYS_SECRET: SECRET, INTERVIEW: itv, ...extra };
  const state = { down: false };
  env.LIBRARY = ns(async (r, name) => { if (state.down) throw new Error('store unreachable'); return libraryRoutes(r, libFor(name), { env }); });
  return { env, libs, libFor, state };
}
const as = (env, role, tid = TID, oid = OID) => session(env, { sub: `${tid}:${oid}`, custom: { roles: role ? [role] : [] } });
const lib = w => sqlOf(w.libFor('global'));
const tableRows = (w, table) => lib(w).exec(`SELECT name FROM sqlite_master WHERE name = '${table}'`).toArray().length ? lib(w).exec(`SELECT * FROM ${table}`).toArray() : [];
const askTicket = (me, body = { engine: 'openai-live' }, extra = {}) => me.go(TICKET, { method: 'POST', body: JSON.stringify(body), ...extra });

function fakeSocket() {
  const L = {}, s = { sent: [], closes: [] };
  s.send = d => s.sent.push(d); s.accept = () => {};
  s.addEventListener = (t, fn) => { (L[t] ||= []).push(fn); };
  s.emit = (t, e = {}) => (L[t] || []).forEach(fn => fn(e));
  s.close = (code, reason) => { s.closes.push([code, reason]); s.emit('close', { code, reason }); };
  s.json = () => s.sent.filter(d => typeof d === 'string').map(d => JSON.parse(d));
  return s;
}
// The upgrade through the real handle, with the WebSocketPair seam (Node cannot build a 101 Response) and the provider socket from fetch.
async function open(w, me, protocols, { url = LIVE } = {}) {
  const got = { browser: null, headers: null, provider: null, calls: [], held: [] };
  const prev = globalThis.fetch;
  globalThis.fetch = async (u, init = {}) => {
    if (String(u).startsWith(`https://${TEAM}/`)) return prev(u, init);
    got.calls.push({ url: String(u), headers: Object.fromEntries(new Headers(init.headers || {})) });
    got.provider = fakeSocket();
    return { status: 101, webSocket: got.provider };
  };
  try {
    const res = await handle(new Request(ORIGIN + url, { headers: { 'cf-access-jwt-assertion': me.token, Origin: ORIGIN, Upgrade: 'websocket', ...(protocols ? { 'Sec-WebSocket-Protocol': protocols } : {}) } }),
      w.env, '<html></html>', { log: line => me.logs.push(JSON.parse(line)), waitUntil: p => got.held.push(p),
        livePair: headers => { got.browser = fakeSocket(); got.headers = headers; return { server: got.browser, response: { status: 101, webSocket: got.browser } }; } });
    for (let i = 0; i < 20 && got.browser && !got.provider; i++) await tick();
    return { res, ...got };
  } finally { globalThis.fetch = prev; }
}

test('ticket route: non-admin 403, admin of another tenant 403, missing CSRF or foreign Origin 403, the operator admin gets a ticket', async () => {
  assert.equal(LIMITS.AI_LIVE_HOUR, 10);
  const w = world();
  for (const role of ['ATLAS.Presales', 'ATLAS.Reviewer', null]) {
    const me = await as(w.env, role);
    assert.equal((await askTicket(me)).status, 403, String(role));
    assert.equal((await open(w, me, 'atlas-live, ticket.x.y')).res.status, 403, 'and the upgrade, ' + role);
  }
  const foreign = await as(w.env, 'ATLAS.Admin', OTHER);
  assert.equal((await askTicket(foreign)).status, 403, 'an admin who is not in the operator tenant');
  assert.ok(foreign.logs.some(l => l.event === 'access_denied'));
  const me = await as(w.env, 'ATLAS.Admin');
  const noCsrf = await askTicket(me, undefined, { csrf: false });
  assert.equal(noCsrf.status, 403); assert.ok(me.logs.some(l => l.event === 'csrf_fail'));
  assert.equal((await askTicket(me, undefined, { csrf: 'x'.repeat(64) })).status, 403);
  assert.equal((await askTicket(me, undefined, { origin: 'https://evil.example' })).status, 403);
  const ok = await askTicket(me);
  assert.equal(ok.status, 200); assert.equal(ok.headers.get('cache-control'), 'no-store');
  const body = await ok.json();
  assert.equal(body.expiresIn, 60); assert.match('ticket.' + body.ticket, /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/);
  // the AI kill switch stops the showcase like every other model call
  const off = await askTicket(await as({ ...w.env, ATLAS_AI_OFF: '1' }, 'ATLAS.Admin'));
  assert.equal(off.status, 503); assert.equal((await off.json()).code, 'AI_OFF');
});

test('ticket route: the per-admin ai-live budget (RL_AI_LIVE_HOUR) is spent, then 429, logged with bucket ai-live', async () => {
  const w = world({ RL_AI_LIVE_HOUR: '2' });
  const me = await as(w.env, 'ATLAS.Admin');
  assert.equal((await askTicket(me)).status, 200);
  assert.equal((await askTicket(me)).status, 200);
  const third = await askTicket(me);
  assert.equal(third.status, 429); assert.ok(Number(third.headers.get('retry-after')) >= 1);
  assert.ok(me.logs.some(l => l.event === 'rate_limited' && l.bucket === 'ai-live'), 'the bucket survives the security-log whitelist');
});

test('upgrade through the Worker: subprotocol ticket, atlas-live answered, vault key used, single use recorded in the operator store; URL ticket 400', async () => {
  const w = world();
  const me = await as(w.env, 'ATLAS.Admin');
  assert.equal((await me.go(`${P}/openai/key`, { method: 'PUT', body: JSON.stringify({ key: KEY }) })).status, 200);
  const { ticket } = await (await askTicket(me, { engine: 'openai-live', voice: 'pearl' })).json();
  const inUrl = await open(w, me, 'atlas-live', { url: LIVE + '?ticket=' + ticket });
  assert.equal(inUrl.res.status, 400); assert.equal((await inUrl.res.json()).code, 'ticket_in_url');
  assert.deepEqual(tableRows(w, 'ai_live_tickets'), [], 'a URL ticket is never consumed');
  const s = await open(w, me, 'atlas-live, ticket.' + ticket);
  assert.equal(s.res.status, 101);
  assert.deepEqual(s.headers, { 'Sec-WebSocket-Protocol': 'atlas-live' });
  assert.deepEqual(s.calls, [{ url: 'https://api.openai.com/v1/live/sessions', headers: { authorization: 'Bearer ' + KEY, upgrade: 'websocket' } }], 'the admin vault key, in the header only');
  const used = tableRows(w, 'ai_live_tickets');
  assert.equal(used.length, 1); assert.match(used[0].id, /^[A-Za-z0-9_-]{22}$/); assert.ok(used[0].exp > Date.now());
  const start = JSON.parse(s.provider.sent[0]);
  assert.equal(start.type, 'session.start'); assert.ok(start.session.instructions.startsWith('SANDBOX DEMONSTRATION'));
  s.provider.emit('message', { data: JSON.stringify({ type: 'session.started' }) });
  await tick();
  const before = s.held.length;
  s.browser.emit('message', { data: JSON.stringify({ type: 'stop' }) });
  assert.deepEqual(s.browser.json(), [{ type: 'ready' }, { type: 'end', reason: 'client_stop' }]);
  assert.equal(s.held.length, before + 1, 'the summary write after the response is registered with ctx.waitUntil');
  await Promise.all(s.held);
  const summary = me.logs.filter(l => l.event === 'ai_live_session');
  assert.equal(summary.length, 1);
  assert.equal(summary[0].reason, 'AI_LIVE:CLIENT_STOP'); assert.equal(summary[0].engine, 'openai-live'); assert.equal(summary[0].model, 'gpt-live-1.1');
  assert.ok(Number.isInteger(summary[0].ms));
  const replay = await open(w, me, 'atlas-live, ticket.' + ticket);
  assert.equal(replay.res.status, 403); assert.equal((await replay.res.json()).code, 'bad_ticket');
  assert.equal(JSON.stringify(me.logs).includes(KEY), false);
});

test('upgrade through the Worker: an operator store that cannot answer refuses the upgrade (503 unavailable) and opens nothing', async () => {
  const w = world();
  const me = await as(w.env, 'ATLAS.Admin');
  const { ticket } = await (await askTicket(me)).json();
  w.state.down = true;
  const s = await open(w, me, 'atlas-live, ticket.' + ticket);
  assert.equal(s.res.status, 503); assert.equal((await s.res.json()).code, 'unavailable');
  assert.equal(s.browser, null); assert.deepEqual(s.calls, []);
  const noLib = { ...w.env, LIBRARY: undefined };
  await assert.rejects(useLiveTicket(noLib, 'A'.repeat(22), Date.now() + 30000), 'no store binding fails closed');
});

test('the ai-keys store word ticket-use: fresh once, 409 after, expired refused, malformed 400, expired rows purged; never from a browser', async () => {
  const w = world();
  const now = Date.now(), id = 'n'.repeat(22);
  assert.equal(await useLiveTicket(w.env, id, now + 30000), true);
  assert.equal(await useLiveTicket(w.env, id, now + 30000), false, 'a second isolate sees the same row');
  assert.equal(await useLiveTicket(w.env, 'e'.repeat(22), now - 1), false, 'an expired ticket is never fresh');
  for (const [bad, exp] of [['short', now + 1000], ['x'.repeat(22) + '!', now + 1000], ['y'.repeat(22), now + 3600000], ['z'.repeat(22), 'soon']]) {
    await assert.rejects(useLiveTicket(w.env, bad, exp), String(bad));
  }
  // swarm/once: a used nonce stays TICKET_SWEEP_GRACE_MS past its expiry (clock skew between the Worker and the store, or a moved store, must
  // not make a spent ticket fresh again); past that it is purged on the next use.
  lib(w).exec('UPDATE ai_live_tickets SET exp = ?', now - 5);
  assert.equal(await useLiveTicket(w.env, 'f'.repeat(22), now + 30000), true);
  assert.deepEqual(tableRows(w, 'ai_live_tickets').map(r => r.id).sort(), ['f'.repeat(22), id].sort(), 'a nonce expired by less than the grace is kept');
  lib(w).exec('UPDATE ai_live_tickets SET exp = ?', now - TICKET_SWEEP_GRACE_MS - 5);
  assert.equal(await useLiveTicket(w.env, 'h'.repeat(22), now + 30000), true);
  assert.deepEqual(tableRows(w, 'ai_live_tickets').map(r => r.id), ['h'.repeat(22)], 'expired rows past the grace are purged on the next use');
  const me = await as(w.env, 'ATLAS.Admin');
  const r = await me.go('/api/library/ai-keys/ticket-use', { method: 'POST', body: JSON.stringify({ id: 'g'.repeat(22), exp: now + 30000 }), headers: { 'x-atlas-role': 'system', 'x-atlas-user': 'ai-keys' } });
  assert.ok(r.status >= 400); assert.equal(tableRows(w, 'ai_live_tickets').length, 1);
});

test('security log: the ai-live bucket and the ai_live_session fields pass the whitelist; anything else in them is dropped', async () => {
  const lines = [];
  const rec = await secEvent({}, 'ai_live_session', { reason: 'AI_LIVE:IDLE', status: 101, engine: 'openai-live', model: 'gpt-realtime-2.1-mini', ms: 1234.7 }, l => lines.push(l));
  assert.equal(rec.event, 'ai_live_session');
  assert.deepEqual([rec.engine, rec.model, rec.ms], ['openai-live', 'gpt-realtime-2.1-mini', 1234]);
  const bad = await secEvent({}, 'ai_live_session', { engine: 'Open AI <x>', model: 'Tony Smith said hello', ms: 'long' }, () => {});
  assert.equal(bad.engine, undefined); assert.equal(bad.model, undefined); assert.equal(bad.ms, undefined);
  assert.equal((await secEvent({}, 'rate_limited', { bucket: 'ai-live' }, () => {})).bucket, 'ai-live');
});

test('data rights: the admin export lists the ai_keys rows they set (provider, setAt, never last4); erasure clears set_by; audit rows untouched', async () => {
  const w = world();
  const me = await as(w.env, 'ATLAS.Admin'), other = await as(w.env, 'ATLAS.Admin', TID, OID2);
  assert.equal((await me.go(`${P}/openai/key`, { method: 'PUT', body: JSON.stringify({ key: KEY }) })).status, 200);
  assert.equal((await other.go(`${P}/google/key`, { method: 'PUT', body: JSON.stringify({ key: 'test-google-not-real-BBBBBBBBBBBBBBBBBBB' }) })).status, 200);
  const exportOf = async who => (await who.go('/api/me/export', { headers: { Origin: ORIGIN, 'X-Atlas-CSRF': who.csrf } })).json();
  const mine = await exportOf(me);
  assert.deepEqual(mine.aiProviderKeys.map(k => k.provider), ['openai']);
  assert.deepEqual(Object.keys(mine.aiProviderKeys[0]).sort(), ['provider', 'setAt']);
  assert.ok(Number.isFinite(mine.aiProviderKeys[0].setAt));
  assert.equal(JSON.stringify(mine).includes('Q2f7'), false, 'last4 is not personal data and is not exported');
  assert.deepEqual((await exportOf(other)).aiProviderKeys.map(k => k.provider), ['google']);
  const before = lib(w).exec("SELECT seq, actor, action, detail, hash FROM audit WHERE id = 'ai-keys' ORDER BY seq").toArray();
  const mineBy = tableRows(w, 'ai_keys').find(r => r.provider === 'openai').set_by;
  assert.match(mineBy, /^[0-9a-f]{32}$/);
  assert.ok(before.length >= 2 && before.some(a => a.actor === mineBy && a.action === 'ai key set'), 'the audit trail names the setter by pseudonym');
  const erased = await me.go('/api/me/erase', { method: 'POST', body: JSON.stringify({ confirmed: true }) });
  assert.equal(erased.status, 200, await erased.clone().text());
  assert.equal((await erased.json()).counts.aiProviderKeys, 1);
  const after = tableRows(w, 'ai_keys');
  assert.equal(after.find(r => r.provider === 'openai').set_by, '', 'their pseudonym is cleared from the key row');
  assert.ok(after.find(r => r.provider === 'openai').ct, 'the key itself stays: it is the deployment\'s, not the person\'s');
  assert.match(after.find(r => r.provider === 'google').set_by, /^[0-9a-f]{32}$/, 'another admin\'s row is not touched');
  assert.deepEqual(lib(w).exec("SELECT seq, actor, action, detail, hash FROM audit WHERE id = 'ai-keys' ORDER BY seq").toArray(), before, 'the hash-chained audit rows are untouched');
  assert.deepEqual((await exportOf(me)).aiProviderKeys, []);
});

// ATL-46 review L1: the poll of a running session refreshes the stored switches through the Worker's own wiring (app.js passes `refresh` to liveRoutes). Removing that
// wiring leaves a session that never sees a stored ai-off while no other request arrives on the isolate.
test('ATL-46 L1: through handle, a STORED ai-off flipped during a live session ends it at the next poll, with no other request', async () => {
  const { resetSwitchCache, tuning, SWITCH_TTL_MS } = await import('../src/switches.js');
  resetSwitchCache();
  const w = world(), me = await as(w.env, 'ATLAS.Admin'), polls = [], realInterval = globalThis.setInterval, t0 = tuning.now;
  assert.equal((await me.go(`${P}/openai/key`, { method: 'PUT', body: JSON.stringify({ key: KEY }) })).status, 200);
  const { ticket } = await (await askTicket(me, { engine: 'openai-live' })).json();
  globalThis.setInterval = (fn, ms, ...rest) => { if (ms === 5000) { polls.push(fn); return { unref() {} }; } return realInterval(fn, ms, ...rest); }; // the ai-off poll, run by hand
  try {
    const s = await open(w, me, 'atlas-live, ticket.' + ticket);
    assert.equal(s.res.status, 101); assert.equal(polls.length, 1, 'the session started its ai-off poll');
    s.provider.emit('message', { data: JSON.stringify({ type: 'session.started' }) }); await tick();
    for (const fn of polls) fn(); for (let i = 0; i < 20; i++) await tick();
    assert.equal(s.browser.json().some(f => f.type === 'end'), false, 'still live while nothing is stored');
    // an admin of another isolate stores ai-off; this isolate's cache is older than its TTL
    const res = await libraryRoutes(new Request('https://atlas.internal/api/library/kill-switches/set', { method: 'POST', headers: { 'x-atlas-user': 'kill-switches', 'x-atlas-role': 'system', 'x-atlas-email': '', 'x-atlas-tenant': TID, 'x-atlas-tenant-enforced': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ by: 'abcdef0123456789abcdef0123456789', patch: { ai_off: true } }) }), w.libFor('global'), { env: w.env });
    assert.equal(res.status, 200);
    tuning.now = () => t0() + SWITCH_TTL_MS + 1;
    for (const fn of polls) fn(); for (let i = 0; i < 20; i++) await tick();
    assert.deepEqual(s.browser.json().at(-1), { type: 'end', reason: 'ai_off' }, 'the poll refreshed the stored switches and ended the session');
  } finally { globalThis.setInterval = realInterval; tuning.now = t0; resetSwitchCache(); }
});
