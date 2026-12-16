// ATL-130 part 3: the admin live voice showcase route (ticket + WebSocket bridge). Fake sockets on both sides, a fake clock, no
// network and no real key. The browser protocol is the one in the ATL-130 design note, section 3.
import test from 'node:test';
import assert from 'node:assert/strict';
import { liveRoutes, isLiveRoute, LIVE_PATH, LIVE_TICKET_PATH, LIVE_PROTOCOL, LIVE_CAP_MS, LIVE_IDLE_MS, SANDBOX_NOTICE } from '../src/ai-live.js';
import { b64encode, b64decode } from '../src/voice-providers.js';
import { assemble, DEFAULT_V0, hashConfig } from '../src/interaction.js';

const ORIGIN = 'https://atlas.example';
const KEY = 'sk-test-LIVE-ROUTE-SECRET-424242';
const ADMIN = { subject: 'tid-1:oid-admin', identity: { user: 'tid-1:oid-admin', tenant: 'tid-1', tenantEnforced: true } };
const OTHER = { subject: 'tid-1:oid-other', identity: { user: 'tid-1:oid-other', tenant: 'tid-1', tenantEnforced: true } };
const tick = () => new Promise(r => setImmediate(r));
const wait = ms => new Promise(r => setTimeout(r, ms));
const pcmOf = n => { const b = new Uint8Array(n * 2), v = new DataView(b.buffer); for (let i = 0; i < n; i++) v.setInt16(i * 2, (i % 90) * 40 - 1800, true); return b; };

function fakeSocket() { // both the provider socket and the browser-side server socket
  const L = {}, s = { sent: [], closes: [], accepted: 0 };
  s.send = d => s.sent.push(d);
  s.accept = () => { s.accepted++; };
  s.addEventListener = (t, fn) => { (L[t] ||= []).push(fn); };
  s.emit = (t, e = {}) => (L[t] || []).forEach(fn => fn(e));
  s.close = (code, reason) => { s.closes.push([code, reason]); s.emit('close', { code, reason }); };
  s.json = () => s.sent.filter(d => typeof d === 'string').map(d => JSON.parse(d));
  return s;
}

function rig({ who = ADMIN, key = KEY, env = {}, capMs, idleMs, consume, extra = {} } = {}) {
  let clock = 1_800_000_000_000;
  const log = { verify: [], keys: [], connects: [], sec: [], consumed: [] };
  const state = { who, provider: null, browser: null };
  const deps = {
    env: { ORIGIN, CSRF_SECRET: 'csrf-secret-for-tests-0123456789abcdef', ...env },
    providerKey: async (e, provider) => { log.keys.push(provider); return key ? { key, source: 'admin' } : { key: null, source: 'none' }; },
    verifyAdmin: async (request, o) => { log.verify.push(o); return typeof state.who === 'function' ? state.who(request, o) : state.who; },
    slog: { log: (event, reason, status, extra) => log.sec.push({ event, reason, status, ...extra }) },
    now: () => clock,
    connect: async (url, headers) => { log.connects.push({ url, headers }); state.provider = fakeSocket(); return state.provider; },
    pair: headers => { state.browser = fakeSocket(); state.upgradeHeaders = headers; return { server: state.browser, response: { status: 101, marker: 'upgrade' } }; },
    ...(capMs ? { capMs } : {}), ...(idleMs ? { idleMs } : {}), ...(consume ? { consume } : {}), ...extra,
  };
  const handle = liveRoutes(deps);
  const post = (body, headers = {}) => handle(new Request(ORIGIN + LIVE_TICKET_PATH, { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body) }));
  // The browser: new WebSocket(origin + LIVE_PATH, ['atlas-live', 'ticket.' + ticket]). Never a ticket in the URL.
  const upgrade = (ticket, headers = {}) => handle(new Request(ORIGIN + LIVE_PATH,
    { headers: { Upgrade: 'websocket', Origin: ORIGIN, 'Sec-WebSocket-Protocol': ticket === undefined ? 'atlas-live' : 'atlas-live, ticket.' + ticket, ...headers } }));
  const ticketFor = async body => { const r = await post(body); assert.equal(r.status, 200); return (await r.json()).ticket; };
  return { handle, post, upgrade, ticketFor, log, state, advance: ms => { clock += ms; }, deps };
}
// The one summary line of a session: a fixed security-log event (engine, model, ms, end reason), never content.
const sess = r => r.log.sec.filter(e => e.event === 'ai_live_session');
const allText = r => JSON.stringify([r.state.browser?.sent.map(d => (typeof d === 'string' ? d : '<bin>')), r.log.sec, r.state.provider?.sent]);

test('the route matcher names exactly the two paths', () => {
  assert.equal(isLiveRoute(LIVE_TICKET_PATH), true);
  assert.equal(isLiveRoute(LIVE_PATH), true);
  for (const p of ['/api/admin/ai/live/', '/api/admin/ai/livex', '/api/admin/ai/providers', '/api/admin/ai/live/ticket/x']) assert.equal(isLiveRoute(p), false, p);
  assert.equal(LIVE_PATH, '/api/admin/ai/live');
  assert.equal(LIVE_TICKET_PATH, '/api/admin/ai/live/ticket');
  assert.equal(LIVE_CAP_MS, 5 * 60 * 1000);
  assert.equal(LIVE_IDLE_MS, 60 * 1000);
});

test('ticket: POST only, Origin first, then the admin check with CSRF and the ai-live limit; refusals pass through', async () => {
  const r = rig();
  assert.equal((await r.handle(new Request(ORIGIN + LIVE_TICKET_PATH, { headers: { Origin: ORIGIN } }))).status, 405);
  const bad = await r.post({ engine: 'openai-live' }, { Origin: 'https://evil.example' });
  assert.equal(bad.status, 403);
  assert.equal(r.log.verify.length, 0, 'a cross-origin request never reaches the admin check');
  assert.equal(r.log.sec.at(-1).event, 'origin_fail');
  const ok = await r.post({ engine: 'openai-live' });
  assert.equal(ok.status, 200);
  assert.deepEqual(r.log.verify.slice(-2), [{ write: true }, { bucket: 'ai-live', max: 10 }], 'admin and CSRF first; the budget only after the body passed');
  const body = await ok.json();
  assert.equal(body.expiresIn, 60);
  assert.match(body.ticket, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.equal((await rig({ env: { RL_AI_LIVE_HOUR: '3' } }).post({ engine: 'openai-live' })).status, 200);
  const limited = rig({ env: { RL_AI_LIVE_HOUR: '3' } });
  await limited.post({ engine: 'openai-live' });
  assert.equal(limited.log.verify.at(-1).max, 3);
  r.state.who = null;
  assert.equal((await r.post({ engine: 'openai-live' })).status, 403, 'not an admin of the operator tenant');
  r.state.who = () => new Response('slow down', { status: 429 });
  assert.equal((await r.post({ engine: 'openai-live' })).status, 429, 'the CSRF or rate-limit refusal is returned as is');
});

test('ticket: engine, model and voice are validated against the allowlists or the custom model pattern', async () => {
  const r = rig();
  const status = async b => { const res = await r.post(b); return [res.status, res.status === 400 ? (await res.json()).code : 'ok']; };
  assert.deepEqual(await status({ engine: 'elevenlabs' }), [400, 'bad_engine']);
  assert.deepEqual(await status({ engine: '__proto__' }), [400, 'bad_engine']);
  assert.deepEqual(await status({}), [400, 'bad_engine']);
  for (const shortName of ['openai', 'gemini', 'OPENAI-LIVE']) assert.deepEqual(await status({ engine: shortName }), [400, 'bad_engine'], 'only the engine kinds, no aliases');
  assert.deepEqual(await status({ engine: 'openai-live', model: 'gpt-realtime-2.1' }), [200, 'ok'], 'a well formed id is a custom sandbox model');
  assert.deepEqual(await status({ engine: 'openai-live', model: 'GPT Live!' }), [400, 'bad_model']);
  assert.deepEqual(await status({ engine: 'openai-live', model: 'x/../../y' }), [400, 'bad_model']);
  assert.deepEqual(await status({ engine: 'openai-live', model: 7 }), [400, 'bad_model']);
  assert.deepEqual(await status({ engine: 'openai-live', voice: 'cedar' }), [400, 'bad_voice']);
  assert.deepEqual(await status({ engine: 'gemini-live', voice: 'marin' }), [400, 'bad_voice']);
  assert.deepEqual(await status({ engine: 'openai-realtime', model: 'gpt-realtime-2.1-mini', voice: 'cedar' }), [200, 'ok']);
  assert.deepEqual(await status({ engine: 'gemini-live', model: 'gemini-4-live', voice: 'Zephyr' }), [200, 'ok']);
  assert.deepEqual(await status({ engine: 'openai-live', model: 'gpt-live-1.1', voice: 'pearl' }), [200, 'ok']);
  assert.deepEqual(await status('{not json'), [400, 'bad_request']);
  assert.deepEqual(await status('[]'), [400, 'bad_request']);
  assert.deepEqual(await status(JSON.stringify({ engine: 'openai-live', pad: 'x'.repeat(5000) })), [400, 'bad_request']);
});

test('upgrade: Upgrade header, Origin, admin, then a valid ticket; forged, expired, reused and other-admin tickets are refused', async () => {
  const r = rig();
  const t1 = await r.ticketFor({ engine: 'openai-live' });
  assert.equal((await r.handle(new Request(ORIGIN + LIVE_PATH, { headers: { Origin: ORIGIN, 'Sec-WebSocket-Protocol': 'atlas-live, ticket.' + t1 } }))).status, 426);
  assert.equal((await r.upgrade(t1, { Origin: 'https://evil.example' })).status, 403);
  assert.equal(r.log.sec.at(-1).event, 'origin_fail');
  assert.equal((await r.upgrade(t1, { Origin: '' })).status, 403, 'no Origin is refused');
  r.state.who = null;
  assert.equal((await r.upgrade(t1)).status, 403, 'a non-admin is refused before the ticket is read');
  r.state.who = OTHER;
  assert.equal((await r.upgrade(t1)).status, 403, 'a ticket is bound to the admin who asked for it');
  r.state.who = ADMIN;
  assert.deepEqual(r.log.verify.at(-1), { write: false });
  assert.equal((await r.upgrade(undefined)).status, 403);
  const [body, sig] = t1.split('.');
  const flip = s => (s[0] === 'A' ? 'B' : 'A') + s.slice(1);
  assert.equal((await r.upgrade(body + '.' + flip(sig))).status, 403, 'forged signature');
  const forgedBody = b64encode(new TextEncoder().encode(JSON.stringify({ x: 1 }))).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  assert.equal((await r.upgrade(forgedBody + '.' + sig)).status, 403, 'forged payload');
  assert.equal((await r.upgrade(t1 + 'x')).status, 403);
  const ok = await r.upgrade(t1);
  assert.deepEqual(ok, { status: 101, marker: 'upgrade' }, 'the other admin and the forgeries did not burn the ticket');
  r.state.browser.close(1000, 'bye');
  assert.equal((await r.upgrade(t1)).status, 403, 'single use');
  const t2 = await r.ticketFor({ engine: 'openai-live' });
  r.advance(60_001);
  assert.equal((await r.upgrade(t2)).status, 403, 'expired after 60 s');
  const other = rig();
  const t3 = await other.ticketFor({ engine: 'openai-live' });
  const r2 = rig({ env: { CSRF_SECRET: 'a-different-deployment-secret-0123456789' } });
  assert.equal((await r2.upgrade(t3)).status, 403, 'a ticket signed under another secret is refused');
  assert.ok(r.log.sec.some(e => e.event === 'access_denied' && /TICKET/.test(e.reason)));
});

async function liveSession(r, body = { engine: 'openai-live', voice: 'pearl' }) {
  const t = await r.ticketFor(body);
  const res = await r.upgrade(t);
  assert.equal(res.status, 101);
  for (let i = 0; i < 20 && !r.state.provider; i++) await tick();
  return r.state;
}

test('bridge: session.start carries the Studio instructions plus the sandbox notice; ready, audio both ways, transcripts, stop', async () => {
  const r = rig();
  const s = await liveSession(r);
  assert.equal(s.browser.accepted, 1);
  assert.deepEqual(r.log.keys, ['openai']);
  assert.deepEqual(r.log.connects[0], { url: 'wss://api.openai.com/v1/live/sessions', headers: { Authorization: 'Bearer ' + KEY } });
  await tick();
  const start = JSON.parse(s.provider.sent[0]);
  assert.equal(start.type, 'session.start');
  assert.equal(start.session.model, 'gpt-live-1.1');
  assert.equal(start.session.audio.output.voice, 'pearl');
  assert.ok(start.session.instructions.startsWith(SANDBOX_NOTICE), 'the sandbox notice leads');
  assert.ok(start.session.instructions.includes(assemble(DEFAULT_V0, { version: 0 }).talkerPolicy), 'the published (here v0) interview instructions follow');
  assert.deepEqual(s.browser.json(), [], 'not ready yet');
  s.provider.emit('message', { data: JSON.stringify({ type: 'session.started' }) });
  await tick();
  assert.deepEqual(s.browser.json(), [{ type: 'ready' }]);
  const inPcm = pcmOf(480);
  s.browser.emit('message', { data: inPcm.buffer });
  assert.deepEqual(JSON.parse(s.provider.sent.at(-1)), { type: 'session.input_audio.append', audio: b64encode(inPcm) });
  const outPcm = pcmOf(600);
  s.provider.emit('message', { data: JSON.stringify({ type: 'session.output_audio.delta', delta: b64encode(outPcm) }) });
  const bin = s.browser.sent.filter(d => typeof d !== 'string');
  assert.equal(bin.length, 1);
  assert.deepEqual(new Uint8Array(bin[0]), outPcm);
  s.provider.emit('message', { data: JSON.stringify({ type: 'session.input_transcript.delta', delta: 'We cut churn' }) });
  s.provider.emit('message', { data: JSON.stringify({ type: 'session.output_transcript.delta', delta: 'Which metric?' }) });
  assert.deepEqual(s.browser.json().slice(1), [{ type: 'transcript', who: 'you', text: 'We cut churn', final: false }, { type: 'transcript', who: 'atlas', text: 'Which metric?', final: false }]);
  s.browser.emit('message', { data: '{"type":"ping"}' });
  s.browser.emit('message', { data: 'not json' });
  s.browser.emit('message', { data: JSON.stringify({ type: 'stop' }) });
  assert.deepEqual(s.browser.json().at(-1), { type: 'end', reason: 'client_stop' });
  assert.deepEqual(s.browser.closes, [[1000, 'client_stop']]);
  assert.deepEqual(JSON.parse(s.provider.sent.at(-1)), { type: 'session.close' });
  assert.equal(s.provider.closes.length, 1);
  assert.equal(sess(r).length, 1, 'one log line per session');
  const m = sess(r)[0];
  assert.deepEqual(Object.keys(m).sort(), ['engine', 'event', 'model', 'ms', 'reason', 'status']);
  assert.ok(Number.isInteger(m.ms) && m.ms >= 0);
  assert.deepEqual({ ...m, ms: 0 }, { event: 'ai_live_session', reason: 'AI_LIVE:CLIENT_STOP', status: 101, engine: 'openai-live', model: 'gpt-live-1.1', ms: 0 });
  s.browser.close(1000, 'late');
  assert.equal(sess(r).length, 1, 'the end is reported once');
  const seen = allText(r);
  assert.ok(!seen.includes(KEY), 'the key is in no frame and no log');
  assert.ok(!/We cut churn|Which metric/.test(JSON.stringify(r.log.sec)), 'no transcript reaches a log');
});

test('bridge: the Realtime and Gemini engines go through the same route, with the right provider key', async () => {
  const a = rig();
  await liveSession(a, { engine: 'openai-realtime', model: 'gpt-realtime-2.1-mini', voice: 'cedar' });
  assert.deepEqual(a.log.keys, ['openai']);
  assert.equal(a.log.connects[0].url, 'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
  a.state.browser.close(1000, 'done');
  assert.equal(sess(a)[0].engine, 'openai-realtime');
  const g = rig();
  await liveSession(g, { engine: 'gemini-live', voice: 'Zephyr' });
  assert.deepEqual(g.log.keys, ['google']);
  assert.deepEqual(g.log.connects[0].headers, { 'x-goog-api-key': KEY });
  g.state.browser.close(1001, 'gone');
  assert.equal(sess(g)[0].reason, 'AI_LIVE:CLIENT_CLOSED');
  assert.equal(sess(g)[0].engine, 'gemini-live');
});

test('bridge: a provider error is an error frame with a code only, then the end; session.closed ends it too', async () => {
  const r = rig();
  const s = await liveSession(r);
  s.provider.emit('message', { data: JSON.stringify({ type: 'session.started' }) });
  await tick();
  s.provider.emit('message', { data: JSON.stringify({ type: 'error', error: { code: 'invalid_api_key', message: 'Incorrect API key provided: ' + KEY } }) });
  assert.deepEqual(s.browser.json().slice(1), [{ type: 'error', code: 'auth' }, { type: 'end', reason: 'error' }]);
  assert.equal(s.browser.closes.length, 1);
  assert.equal(sess(r)[0].reason, 'AI_LIVE:ERROR');
  assert.ok(!allText(r).includes(KEY));
  const c = rig();
  const sc = await liveSession(c);
  sc.provider.emit('message', { data: JSON.stringify({ type: 'session.started' }) });
  await tick();
  sc.provider.emit('message', { data: JSON.stringify({ type: 'session.closed' }) });
  assert.deepEqual(sc.browser.json().at(-1), { type: 'end', reason: 'provider_closed' });
  assert.equal(sess(c)[0].reason, 'AI_LIVE:PROVIDER_CLOSED');
});

test('bridge: a missing key is an error frame not_configured and a close, with no provider connection', async () => {
  const r = rig({ key: null });
  const t = await r.ticketFor({ engine: 'openai-live' });
  assert.equal((await r.upgrade(t)).status, 101);
  await tick();
  assert.deepEqual(r.state.browser.json(), [{ type: 'error', code: 'not_configured' }, { type: 'end', reason: 'not_configured' }]);
  assert.equal(r.state.browser.closes.length, 1);
  assert.equal(r.log.connects.length, 0);
  assert.equal(sess(r)[0].reason, 'AI_LIVE:NOT_CONFIGURED');
});

test('caps: the hard cap and the idle cap end the session with their reason; browser audio resets the idle timer', async () => {
  const hard = rig({ capMs: 60, idleMs: 1000 });
  const h = await liveSession(hard);
  h.provider.emit('message', { data: JSON.stringify({ type: 'session.started' }) });
  for (let i = 0; i < 4; i++) { await wait(20); h.browser.emit('message', { data: pcmOf(10).buffer }); }
  await wait(40);
  assert.deepEqual(h.browser.json().at(-1), { type: 'end', reason: 'session_cap' });
  assert.equal(sess(hard)[0].reason, 'AI_LIVE:SESSION_CAP');
  const idle = rig({ capMs: 5000, idleMs: 50 });
  const d = await liveSession(idle);
  d.provider.emit('message', { data: JSON.stringify({ type: 'session.started' }) });
  await wait(30); d.browser.emit('message', { data: pcmOf(10).buffer });
  await wait(30);
  assert.equal(sess(idle).length, 0, 'audio from the browser keeps the session alive');
  await wait(60);
  assert.deepEqual(d.browser.json().at(-1), { type: 'end', reason: 'idle' });
  assert.equal(sess(idle)[0].reason, 'AI_LIVE:IDLE');
  assert.equal(d.provider.closes.length, 1);
  const huge = rig({ capMs: 10 ** 12, idleMs: 10 ** 12 });
  assert.equal(huge.handle.limits.capMs, LIVE_CAP_MS, 'a dependency can shorten the caps, never lengthen them');
  assert.equal(huge.handle.limits.idleMs, LIVE_IDLE_MS);
});

test('bridge: oversized or odd browser frames are not forwarded whole', async () => {
  const r = rig();
  const s = await liveSession(r);
  s.provider.emit('message', { data: JSON.stringify({ type: 'session.started' }) });
  await tick();
  const n = s.provider.sent.length;
  s.browser.emit('message', { data: new Uint8Array(200_000).buffer });
  assert.equal(s.provider.sent.length, n, 'a frame over the cap is dropped');
  s.browser.emit('message', { data: new Uint8Array([1, 2, 3]).buffer });
  assert.deepEqual(b64decode(JSON.parse(s.provider.sent.at(-1)).audio), new Uint8Array([1, 2]), 'an odd trailing byte is dropped');
  s.browser.close(1000, 'done');
});

// ---- ATL-130 integration hardening ----
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/; // RFC 7230 token: what a WebSocket subprotocol may contain

test('protocol: the ticket rides in Sec-WebSocket-Protocol, the answer names atlas-live, and a ticket in the URL is 400 and not consumed', async () => {
  assert.equal(LIVE_PROTOCOL, 'atlas-live');
  const r = rig();
  const t = await r.ticketFor({ engine: 'openai-live' });
  assert.match('ticket.' + t, TOKEN, 'subprotocol-token safe: base64url halves joined by a dot');
  assert.equal(t.includes('='), false);
  const raw = (url, proto) => r.handle(new Request(ORIGIN + url, { headers: { Upgrade: 'websocket', Origin: ORIGIN, ...(proto === undefined ? {} : { 'Sec-WebSocket-Protocol': proto }) } }));
  for (const proto of [undefined, 'atlas-live', 'atlas-live, ticket.' + t]) {
    const inUrl = await raw(LIVE_PATH + '?ticket=' + encodeURIComponent(t), proto);
    assert.equal(inUrl.status, 400, String(proto)); assert.equal((await inUrl.json()).code, 'ticket_in_url');
  }
  assert.ok(r.log.sec.some(e => e.reason === 'AI_LIVE:TICKET_IN_URL'));
  const noProto = await raw(LIVE_PATH, 'ticket.' + t);
  assert.equal(noProto.status, 400); assert.equal((await noProto.json()).code, 'protocol');
  assert.equal((await raw(LIVE_PATH, 'atlas-live, ticket.' + t + ', ticket.' + t)).status, 403, 'exactly one ticket');
  assert.equal(r.log.verify.filter(o => o.write === false).length, 1, 'only the two-ticket request reached the admin check');
  const ok = await r.upgrade(t);
  assert.equal(ok.status, 101, 'none of the refusals burned the ticket');
  assert.deepEqual(r.state.upgradeHeaders, { 'Sec-WebSocket-Protocol': 'atlas-live' }, 'the 101 answers with the one protocol the server speaks, never the ticket');
  r.state.browser.close(1000, 'done');
});

test('interrupt: when the engine says the person started speaking, the browser gets {type:"interrupt"} (Realtime speech_started, Gemini interrupted)', async () => {
  const a = rig();
  const s = await liveSession(a, { engine: 'openai-realtime', voice: 'cedar' });
  s.provider.emit('message', { data: JSON.stringify({ type: 'session.created' }) });
  s.provider.emit('message', { data: JSON.stringify({ type: 'session.updated' }) });
  await tick();
  s.provider.emit('message', { data: JSON.stringify({ type: 'response.output_audio.delta', item_id: 'item-1', delta: b64encode(pcmOf(240)) }) });
  s.provider.emit('message', { data: JSON.stringify({ type: 'input_audio_buffer.speech_started' }) });
  assert.deepEqual(s.browser.json(), [{ type: 'ready' }, { type: 'interrupt' }]);
  s.browser.close(1000, 'done');
  const g = rig();
  const gs = await liveSession(g, { engine: 'gemini-live', voice: 'Zephyr' });
  gs.provider.emit('message', { data: JSON.stringify({ setupComplete: {} }) });
  await tick();
  gs.provider.emit('message', { data: JSON.stringify({ serverContent: { interrupted: true } }) });
  assert.deepEqual(gs.browser.json(), [{ type: 'ready' }, { type: 'interrupt' }]);
  gs.browser.close(1000, 'done');
});

test('single use is the shared store: consume runs only after every other check; a store that cannot answer refuses the upgrade (503 unavailable)', async () => {
  const calls = []; let mode = 'ok';
  const r = rig({ consume: async (nonce, exp) => { calls.push([nonce, exp]); if (mode === 'down') throw new Error('store unreachable'); return mode === 'ok' ? true : mode === 'used' ? false : {}; } });
  const t = await r.ticketFor({ engine: 'openai-live' });
  r.state.who = OTHER;
  assert.equal((await r.upgrade(t)).status, 403);
  assert.equal(calls.length, 0, 'another admin never reaches the store');
  r.state.who = ADMIN;
  mode = 'down';
  const down = await r.upgrade(t);
  assert.equal(down.status, 503); assert.equal((await down.json()).code, 'unavailable');
  assert.equal(r.state.browser, null, 'no socket was opened'); assert.equal(r.log.connects.length, 0);
  assert.ok(r.log.sec.some(e => e.event === 'internal_error' && e.reason === 'AI_LIVE:TICKET_STORE'));
  assert.equal(calls.length, 1); assert.match(calls[0][0], /^[A-Za-z0-9_-]{22}$/); assert.ok(Number.isSafeInteger(calls[0][1]));
  for (const m of ['used', 'odd']) {
    mode = m;
    const used = await r.upgrade(t);
    assert.equal(used.status, 403, m); assert.equal((await used.json()).code, 'bad_ticket');
  }
  assert.ok(r.log.sec.some(e => e.reason === 'AI_LIVE:TICKET_USED'));
  mode = 'ok';
  assert.equal((await r.upgrade(t)).status, 101);
  r.state.browser.close(1000, 'done');
});

test('summary: a custom sandbox model id is logged only as custom', async () => {
  const r = rig();
  await liveSession(r, { engine: 'openai-live', model: 'gpt-live-9.9-preview' });
  r.state.browser.close(1000, 'done');
  assert.equal(sess(r)[0].model, 'custom');
  assert.equal(JSON.stringify(r.log.sec).includes('gpt-live-9.9-preview'), false);
});

test('instructions: the published Studio interview instructions of the admin tenant, after the sandbox notice', async () => {
  const data = JSON.parse(JSON.stringify(DEFAULT_V0)); data.persona.challenge = 'Ask for the baseline before any percentage.';
  const published = { version: 4, hash: await hashConfig(data), data };
  const seen = [];
  const LIBRARY = { idFromName: n => n, get: name => ({ fetch: async req => { seen.push([name, req.url, req.headers.get('x-atlas-role'), req.headers.get('x-atlas-tenant')]); return new Response(JSON.stringify(published), { headers: { 'content-type': 'application/json' } }); } }) };
  const r = rig({ env: { LIBRARY } });
  const s = await liveSession(r);
  await tick();
  const start = JSON.parse(s.provider.sent[0]);
  assert.equal(start.session.instructions, SANDBOX_NOTICE + assemble(data, { version: 4 }).talkerPolicy);
  assert.ok(start.session.instructions.includes('Ask for the baseline before any percentage.'));
  assert.deepEqual(seen, [['global', 'https://atlas.internal/api/library/studio/runtime', 'system', 'tid-1']]);
  s.browser.close(1000, 'done');
});

// ---- review fixes (L1, L3, L4) ----
test('ticket: a malformed or refused body does not spend the ai-live budget; the budget is spent only after the engine, model and voice pass (L4)', async () => {
  const r = rig();
  const spent = () => r.log.verify.filter(o => o.bucket === 'ai-live').length;
  assert.equal((await r.post('{not json')).status, 400);
  assert.equal((await r.post({ engine: 'nope' })).status, 400);
  assert.equal((await r.post({ engine: 'openai-live', voice: 'cedar' })).status, 400);
  assert.equal(spent(), 0, 'a bad body spends nothing');
  assert.ok(r.log.verify.every(o => o.bucket || o.write === true), 'the admin and CSRF check still runs first on every POST');
  assert.equal((await r.post({ engine: 'openai-live' })).status, 200);
  assert.equal(spent(), 1);
  r.state.who = (req, o) => (o.bucket ? new Response('slow down', { status: 429 }) : ADMIN);
  assert.equal((await r.post({ engine: 'openai-live' })).status, 429, 'a spent budget still refuses a valid body');
});

test('summary: the ai_live_session line is handed to waitUntil, so it is written after the request already flushed (L1)', async () => {
  const held = [], flushed = [];
  const r = rig({ extra: { waitUntil: p => held.push(p) } });
  r.deps.slog.flush = async () => { await tick(); flushed.push(r.log.sec.filter(e => e.event === 'ai_live_session').length); };
  const s = await liveSession(r);
  assert.equal(held.length, 0, 'nothing is registered before the session ends');
  s.browser.emit('message', { data: JSON.stringify({ type: 'stop' }) });
  assert.equal(held.length, 1, 'the end registers one pending write');
  assert.ok(typeof held[0]?.then === 'function');
  await held[0];
  assert.deepEqual(flushed, [1], 'the registered promise is the flush of the summary line');
});

test('kill switch: ATLAS_AI_OFF turned on during a session ends it with reason ai_off (L3)', async () => {
  const r = rig({ capMs: 5000, idleMs: 5000, extra: { aiCheckMs: 10 } });
  const s = await liveSession(r);
  s.provider.emit('message', { data: JSON.stringify({ type: 'session.started' }) });
  await wait(30);
  assert.equal(sess(r).length, 0, 'still live while the switch is off');
  r.deps.env.ATLAS_AI_OFF = '1';
  await wait(40);
  assert.deepEqual(s.browser.json().at(-1), { type: 'end', reason: 'ai_off' });
  assert.equal(sess(r)[0].reason, 'AI_LIVE:AI_OFF');
  assert.equal(s.provider.closes.length, 1);
  const quick = rig({ capMs: 5000, idleMs: 5000, extra: { aiCheckMs: 10 ** 9 } });
  const q = await liveSession(quick);
  quick.deps.env.ATLAS_AI_OFF = 'true';
  q.browser.emit('message', { data: pcmOf(10).buffer });
  assert.deepEqual(q.browser.json().at(-1), { type: 'end', reason: 'ai_off' }, 'browser audio is not forwarded once the switch is on');
  assert.equal(rig({ extra: { aiCheckMs: 10 ** 9 } }).handle.limits.aiCheckMs <= 5000, true, 'a dependency can shorten the check, never lengthen it');
});

// ATL-46: a stored ATLAS_AI_OFF ends a running session too. The session holds the live env of its isolate; the poll refreshes the isolate cache (deps.refresh) before it looks.
test('ATL-46: a STORED ai-off set during a session ends it with reason ai_off within the check interval, without any other request arriving', async () => {
  const { world, TID } = await import('./switch-world.js');
  const { liveEnv, loadSwitches } = await import('../src/switches.js');
  const w = world(), base = { ...w.env, ORIGIN, CSRF_SECRET: 'csrf-secret-for-tests-0123456789abcdef' }, live = liveEnv(base);
  const r = rig({ capMs: 5000, idleMs: 5000, extra: { env: live, aiCheckMs: 10, refresh: () => loadSwitches(base, { wait: true }) } });
  const s = await liveSession(r);
  s.provider.emit('message', { data: JSON.stringify({ type: 'session.started' }) });
  await wait(30);
  assert.equal(sess(r).length, 0, 'still live while nothing is stored');
  const { tuning } = await import('../src/switches.js'); const t0 = tuning.now; tuning.now = () => t0() + 20_000; // the isolate cache is older than its TTL
  try {
    await w.setStored({ ai_off: true });
    await wait(60);
    assert.deepEqual(s.browser.json().at(-1), { type: 'end', reason: 'ai_off' });
    assert.equal(sess(r)[0].reason, 'AI_LIVE:AI_OFF'); assert.equal(s.provider.closes.length, 1);
  } finally { tuning.now = t0; void TID; }
});
