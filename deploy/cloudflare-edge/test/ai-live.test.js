// ATL-130 part 3: the admin live voice showcase route (ticket + WebSocket bridge). Fake sockets on both sides, a fake clock, no
// network and no real key. The browser protocol is the one in the ATL-130 design note, section 3.
import test from 'node:test';
import assert from 'node:assert/strict';
import { liveRoutes, isLiveRoute, LIVE_PATH, LIVE_TICKET_PATH, LIVE_CAP_MS, LIVE_IDLE_MS, SANDBOX_NOTICE } from '../src/ai-live.js';
import { b64encode, b64decode } from '../src/voice-providers.js';
import { assemble, DEFAULT_V0 } from '../src/interaction.js';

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

function rig({ who = ADMIN, key = KEY, env = {}, capMs, idleMs } = {}) {
  let clock = 1_800_000_000_000;
  const log = { verify: [], keys: [], connects: [], sec: [], metric: [] };
  const state = { who, provider: null, browser: null };
  const deps = {
    env: { ORIGIN, CSRF_SECRET: 'csrf-secret-for-tests-0123456789abcdef', ...env },
    providerKey: async (e, provider) => { log.keys.push(provider); return key ? { key, source: 'admin' } : { key: null, source: 'none' }; },
    verifyAdmin: async (request, o) => { log.verify.push(o); return typeof state.who === 'function' ? state.who(request, o) : state.who; },
    slog: { log: (event, reason, status, extra) => log.sec.push({ event, reason, status, ...extra }) },
    now: () => clock,
    connect: async (url, headers) => { log.connects.push({ url, headers }); state.provider = fakeSocket(); return state.provider; },
    pair: () => { state.browser = fakeSocket(); return { server: state.browser, response: { status: 101, marker: 'upgrade' } }; },
    metric: (name, values) => log.metric.push({ name, ...values }),
    ...(capMs ? { capMs } : {}), ...(idleMs ? { idleMs } : {}),
  };
  const handle = liveRoutes(deps);
  const post = (body, headers = {}) => handle(new Request(ORIGIN + LIVE_TICKET_PATH, { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body) }));
  const upgrade = (ticket, headers = {}) => handle(new Request(ORIGIN + LIVE_PATH + (ticket === undefined ? '' : '?ticket=' + encodeURIComponent(ticket)),
    { headers: { Upgrade: 'websocket', Origin: ORIGIN, ...headers } }));
  const ticketFor = async body => { const r = await post(body); assert.equal(r.status, 200); return (await r.json()).ticket; };
  return { handle, post, upgrade, ticketFor, log, state, advance: ms => { clock += ms; }, deps };
}
const allText = r => JSON.stringify([r.state.browser?.sent.map(d => (typeof d === 'string' ? d : '<bin>')), r.log.sec, r.log.metric, r.state.provider?.sent]);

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
  assert.deepEqual(r.log.verify.at(-1), { write: true, bucket: 'ai-live', max: 10 });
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
  assert.equal((await r.handle(new Request(ORIGIN + LIVE_PATH + '?ticket=' + t1, { headers: { Origin: ORIGIN } }))).status, 426);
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
  assert.equal(r.log.metric.length, 1, 'one log line per session');
  const m = r.log.metric[0];
  assert.deepEqual(Object.keys(m).sort(), ['engine', 'model', 'ms', 'name', 'reason']);
  assert.deepEqual({ ...m, ms: 0 }, { name: 'ai_live_session', engine: 'openai-live', model: 'gpt-live-1.1', ms: 0, reason: 'client_stop' });
  s.browser.close(1000, 'late');
  assert.equal(r.log.metric.length, 1, 'the end is reported once');
  const seen = allText(r);
  assert.ok(!seen.includes(KEY), 'the key is in no frame and no log');
  assert.ok(!/We cut churn|Which metric/.test(JSON.stringify([r.log.metric, r.log.sec])), 'no transcript reaches a log');
});

test('bridge: the Realtime and Gemini engines go through the same route, with the right provider key', async () => {
  const a = rig();
  await liveSession(a, { engine: 'openai-realtime', model: 'gpt-realtime-2.1-mini', voice: 'cedar' });
  assert.deepEqual(a.log.keys, ['openai']);
  assert.equal(a.log.connects[0].url, 'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
  a.state.browser.close(1000, 'done');
  assert.equal(a.log.metric[0].engine, 'openai-realtime');
  const g = rig();
  await liveSession(g, { engine: 'gemini-live', voice: 'Zephyr' });
  assert.deepEqual(g.log.keys, ['google']);
  assert.deepEqual(g.log.connects[0].headers, { 'x-goog-api-key': KEY });
  g.state.browser.close(1001, 'gone');
  assert.equal(g.log.metric[0].reason, 'client_closed');
  assert.equal(g.log.metric[0].engine, 'gemini-live');
});

test('bridge: a provider error is an error frame with a code only, then the end; session.closed ends it too', async () => {
  const r = rig();
  const s = await liveSession(r);
  s.provider.emit('message', { data: JSON.stringify({ type: 'session.started' }) });
  await tick();
  s.provider.emit('message', { data: JSON.stringify({ type: 'error', error: { code: 'invalid_api_key', message: 'Incorrect API key provided: ' + KEY } }) });
  assert.deepEqual(s.browser.json().slice(1), [{ type: 'error', code: 'auth' }, { type: 'end', reason: 'error' }]);
  assert.equal(s.browser.closes.length, 1);
  assert.equal(r.log.metric[0].reason, 'error');
  assert.ok(!allText(r).includes(KEY));
  const c = rig();
  const sc = await liveSession(c);
  sc.provider.emit('message', { data: JSON.stringify({ type: 'session.started' }) });
  await tick();
  sc.provider.emit('message', { data: JSON.stringify({ type: 'session.closed' }) });
  assert.deepEqual(sc.browser.json().at(-1), { type: 'end', reason: 'provider_closed' });
  assert.equal(c.log.metric[0].reason, 'provider_closed');
});

test('bridge: a missing key is an error frame not_configured and a close, with no provider connection', async () => {
  const r = rig({ key: null });
  const t = await r.ticketFor({ engine: 'openai-live' });
  assert.equal((await r.upgrade(t)).status, 101);
  await tick();
  assert.deepEqual(r.state.browser.json(), [{ type: 'error', code: 'not_configured' }, { type: 'end', reason: 'not_configured' }]);
  assert.equal(r.state.browser.closes.length, 1);
  assert.equal(r.log.connects.length, 0);
  assert.equal(r.log.metric[0].reason, 'not_configured');
});

test('caps: the hard cap and the idle cap end the session with their reason; browser audio resets the idle timer', async () => {
  const hard = rig({ capMs: 60, idleMs: 1000 });
  const h = await liveSession(hard);
  h.provider.emit('message', { data: JSON.stringify({ type: 'session.started' }) });
  for (let i = 0; i < 4; i++) { await wait(20); h.browser.emit('message', { data: pcmOf(10).buffer }); }
  await wait(40);
  assert.deepEqual(h.browser.json().at(-1), { type: 'end', reason: 'session_cap' });
  assert.equal(hard.log.metric[0].reason, 'session_cap');
  const idle = rig({ capMs: 5000, idleMs: 50 });
  const d = await liveSession(idle);
  d.provider.emit('message', { data: JSON.stringify({ type: 'session.started' }) });
  await wait(30); d.browser.emit('message', { data: pcmOf(10).buffer });
  await wait(30);
  assert.equal(idle.log.metric.length, 0, 'audio from the browser keeps the session alive');
  await wait(60);
  assert.deepEqual(d.browser.json().at(-1), { type: 'end', reason: 'idle' });
  assert.equal(idle.log.metric[0].reason, 'idle');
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
