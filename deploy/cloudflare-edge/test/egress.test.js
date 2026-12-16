// ATL-15: the egress helper. Timeout, retries, Retry-After, jitter, the write-retry rule, the kill-switch groups, the breaker,
// a breaker that survives a new instance over the same storage, and a log line that carries no URL, body, header or key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { egress, EgressError, TARGETS, breakerStore, memoryBreakerStore, breakerKey, PROBE_LEASE_MS, retryAfterSeconds, retryAfterHttp } from '../src/egress.js';
import { initialBreaker, BREAKER_OPEN_MS } from '../src/breaker.js';

const res = (status = 200, headers = {}, body = '{}') => new Response(status === 204 ? null : body, { status, headers });
const seq = (...items) => { const calls = []; const f = async (url, init) => { calls.push({ url: String(url), init }); const next = items[Math.min(calls.length - 1, items.length - 1)]; return typeof next === 'function' ? next() : next; }; f.calls = calls; return f; };
const harness = (extra = {}) => { const sleeps = [], lines = []; return { sleeps, lines, ctx: { sleep: async ms => { sleeps.push(ms); }, log: l => lines.push(l), random: () => 0.5, ...extra } }; };
const refuse = async p => { try { await p; } catch (e) { return e; } assert.fail('did not throw'); };
const URL1 = 'https://api.example.test/v1/thing?secret=QUERY-SECRET';

test('success returns the Response untouched and logs nothing', async () => {
  const f = seq(res(200, {}, '{"ok":1}')), h = harness({ fetch: f });
  const r = await egress('hindsight', 'documents', URL1, { method: 'GET' }, h.ctx);
  assert.equal(r.status, 200); assert.deepEqual(await r.json(), { ok: 1 });
  assert.equal(f.calls.length, 1); assert.ok(f.calls[0].init.signal, 'a timeout signal is attached');
  assert.deepEqual(h.lines, []);
});

test('the global fetch is read at call time, not captured at import', async () => {
  const real = globalThis.fetch; let seen = 0;
  globalThis.fetch = async () => { seen++; return res(200); };
  try { await egress('hindsight', 'documents', URL1, {}, harness().ctx); } finally { globalThis.fetch = real; }
  assert.equal(seen, 1);
});

test('timeout: a fetch that ignores its signal still ends with EGRESS_TIMEOUT, and the breaker counts it', async () => {
  const never = () => new Promise(() => {}), h = harness({ fetch: never, timeoutMs: 20 });
  const e = await refuse(egress('hindsight', 'documents', URL1, {}, h.ctx));
  assert.ok(e instanceof EgressError); assert.equal(e.code, 'EGRESS_TIMEOUT');
  assert.deepEqual(h.lines, [{ atlas_metric: 'egress', target: 'hindsight', op: 'documents', code: 'EGRESS_TIMEOUT' }]);
});

test('timeoutMs 0 means the caller owns the deadline: no signal from egress', async () => {
  const f = seq(res(200)); await egress('hindsight', 'documents', URL1, {}, harness({ fetch: f, timeoutMs: 0 }).ctx);
  assert.equal(f.calls[0].init.signal, undefined);
});

test('the caller\'s own abort rethrows as an AbortError and is not a breaker failure', async () => {
  const ctl = new AbortController(), breakers = memoryBreakerStore(), f = () => new Promise(() => {});
  const p = egress('hindsight', 'documents', URL1, {}, { ...harness().ctx, fetch: f, signal: ctl.signal, breakers, timeoutMs: 5000 });
  ctl.abort();
  const e = await refuse(p);
  assert.equal(e.name, 'AbortError');
  assert.equal(breakers.get('hindsight').fails, 0);
});

test('signalIsDeadline: the caller\'s signal is the timeout', async () => {
  const ctl = new AbortController(), p = egress('dna', 'lookup', URL1, {}, { ...harness().ctx, fetch: () => new Promise(() => {}), signal: ctl.signal, signalIsDeadline: true, timeoutMs: 0, breakers: memoryBreakerStore() });
  ctl.abort();
  assert.equal((await refuse(p)).code, 'EGRESS_TIMEOUT');
});

test('a network failure rethrows the original error (never logged) and counts for the breaker', async () => {
  const boom = new Error('connect ECONNRESET ' + URL1), h = harness({ fetch: async () => { throw boom; }, breakers: memoryBreakerStore() });
  const e = await refuse(egress('hindsight', 'documents', URL1, {}, h.ctx));
  assert.equal(e, boom);
  assert.equal(h.ctx.breakers.get('hindsight').fails, 1);
  assert.ok(!JSON.stringify(h.lines).includes('ECONNRESET'));
});

test('retry count and statuses come from the registry; the last response is returned when the retries run out', async () => {
  const f = seq(res(429), res(529), res(429)), h = harness({ fetch: f });
  const r = await egress('typesafe', 'classify', URL1, { method: 'POST' }, h.ctx);
  assert.equal(r.status, 429); assert.equal(f.calls.length, 3);
  assert.deepEqual(h.sleeps, [800, 1600]);
  const g = seq(res(500)); await egress('typesafe', 'classify', URL1, {}, harness({ fetch: g, breakers: memoryBreakerStore() }).ctx);
  assert.equal(g.calls.length, 1, '500 is not in the classify retry set');
});

test('no retries where the registry has none (live voice path)', async () => {
  for (const [target, op] of [['hindsight', 'recall'], ['typesafe', 'jev-rank'], ['typesafe', 'jev-memory'], ['elevenlabs', 'tts']]) {
    const f = seq(res(429), res(200)); const r = await egress(target, op, URL1, {}, harness({ fetch: f, breakers: memoryBreakerStore() }).ctx);
    assert.equal(r.status, 429, target + '/' + op); assert.equal(f.calls.length, 1);
  }
});

test('a write retries only on 429, whatever else the registry lists', async () => {
  for (const status of [412, 502, 504, 500, 503]) {
    const f = seq(res(status), res(200)); const r = await egress('teams', 'send', URL1, { method: 'POST' }, harness({ fetch: f }).ctx);
    assert.equal(r.status, status); assert.equal(f.calls.length, 1, 'no retry on ' + status);
  }
  const f = seq(res(429), res(200)), h = harness({ fetch: f });
  assert.equal((await egress('teams', 'send', URL1, { method: 'POST' }, h.ctx)).status, 200); assert.equal(f.calls.length, 2);
  // an idempotent teams op keeps the full set
  const g = seq(res(412), res(502), res(200)); assert.equal((await egress('teams', 'member', URL1, {}, harness({ fetch: g }).ctx)).status, 200); assert.equal(g.calls.length, 3);
});

test('a write op flagged only by its name (.write) is idempotent:false for a CRM target, and ctx.retries can turn retries off', async () => {
  const f = seq(res(503), res(200)); assert.equal((await egress('hubspot', 'notes.write', URL1, { method: 'POST' }, harness({ fetch: f }).ctx)).status, 503);
  const g = seq(res(503), res(200)); assert.equal((await egress('hubspot', 'search', URL1, {}, harness({ fetch: g, retries: 0 }).ctx)).status, 503);
  const k = seq(res(503), res(200)); assert.equal((await egress('hubspot', 'search', URL1, {}, harness({ fetch: k }).ctx)).status, 200);
});

test('Retry-After: seconds, capped at 10 s; an HTTP date for the CRM reader; the registry backoff otherwise', async () => {
  let h = harness({ fetch: seq(res(429, { 'Retry-After': '2' }), res(200)) });
  await egress('teams', 'member', URL1, {}, h.ctx); assert.deepEqual(h.sleeps, [2000]);
  h = harness({ fetch: seq(res(429, { 'Retry-After': '999' }), res(200)) });
  await egress('teams', 'member', URL1, {}, h.ctx); assert.deepEqual(h.sleeps, [10000]);
  h = harness({ fetch: seq(res(429), res(200)) });
  await egress('teams', 'member', URL1, {}, h.ctx); assert.deepEqual(h.sleeps, [500]);
  h = harness({ fetch: seq(res(429, { 'Retry-After': new Date(5000).toUTCString() }), res(200)), now: () => 2000 });
  await egress('hubspot', 'search', URL1, {}, h.ctx); assert.deepEqual(h.sleeps, [3000]);
  assert.equal(retryAfterSeconds(res(429, { 'Retry-After': 'soon' })), null);
  assert.equal(retryAfterHttp(res(429, { 'retry-after': '7' }), 0), 7000);
});

test('jitter: with a spec jitter of 1 the wait is uniform in [0, backoff]; the shipped specs use none', async () => {
  const saved = TARGETS.typesafe.ops.classify;
  TARGETS.typesafe.ops.classify = { ...saved, jitter: 1 };
  try {
    for (const [r, want] of [[0, 800], [0.5, 400], [1, 0]]) {
      const h = harness({ fetch: seq(res(429), res(200)), random: () => r });
      await egress('typesafe', 'classify', URL1, {}, h.ctx);
      assert.equal(h.sleeps[0], want);
    }
  } finally { TARGETS.typesafe.ops.classify = saved; }
});

test('kill switches: ai targets honour ATLAS_AI_OFF (code AI_OFF, nothing sent)', async () => {
  const f = seq(res(200)), e = await refuse(egress('hindsight', 'recall', URL1, {}, harness({ fetch: f, env: { ATLAS_AI_OFF: '1' } }).ctx));
  assert.equal(e.code, 'AI_OFF'); assert.equal(e.status, 503); assert.equal(f.calls.length, 0);
});

test('kill switches: external targets ignore ATLAS_AI_OFF and ATLAS_EXTERNAL_OFF (that one is the confirmer channel, not an outbound switch)', async () => {
  for (const env of [{ ATLAS_AI_OFF: '1' }, { ATLAS_EXTERNAL_OFF: '1' }, { ATLAS_INBOUND_OFF: '1' }]) {
    const f = seq(res(200)); assert.equal((await egress('teams', 'member', URL1, {}, harness({ fetch: f, env }).ctx)).status, 200);
    assert.equal(f.calls.length, 1);
  }
});

test('kill switches: ATLAS_EGRESS_OFF names targets or a family, case-insensitive; every other target keeps working', async () => {
  const env = { ATLAS_EGRESS_OFF: ' Teams , crm ' };
  for (const [target, op] of [['teams', 'send'], ['hubspot', 'search'], ['graph', 'users.get']]) {
    const f = seq(res(200)), e = await refuse(egress(target, op, URL1, {}, harness({ fetch: f, env }).ctx));
    assert.equal(e.code, 'EGRESS_OFF', target); assert.equal(f.calls.length, 0);
  }
  const f = seq(res(200)); assert.equal((await egress('dna', 'lookup', URL1, {}, harness({ fetch: f, env }).ctx)).status, 200);
});

test('kill switches: auth targets are never switched off, by any variable', async () => {
  const env = { ATLAS_AI_OFF: '1', ATLAS_EXTERNAL_OFF: '1', ATLAS_INBOUND_OFF: '1', ATLAS_READ_ONLY: '1', ATLAS_EGRESS_OFF: 'entra,teams-openid,all' };
  for (const [target, op] of [['entra', 'jwks'], ['entra', 'token'], ['teams-openid', 'metadata'], ['teams-openid', 'jwks']]) {
    const f = seq(res(200)); assert.equal((await egress(target, op, URL1, {}, harness({ fetch: f, env }).ctx)).status, 200, target + '/' + op);
  }
});

test('every registry target belongs to a group, and the auth group is exactly Entra and the Teams signing keys', () => {
  for (const [name, t] of Object.entries(TARGETS)) assert.ok(['ai', 'external', 'auth'].includes(t.group), name);
  assert.deepEqual(Object.keys(TARGETS).filter(n => TARGETS[n].group === 'auth').sort(), ['entra', 'teams-openid']);
});

test('an unknown target is a programming error, not a silent pass-through', async () => {
  assert.equal((await refuse(egress('nope', 'x', URL1, {}, harness({ fetch: seq(res()) }).ctx))).code, 'EGRESS_UNKNOWN_TARGET');
});

test('breaker: 3 failures open it; the open window refuses without calling; after 60 s one trial closes it on success', async () => {
  let t = 1_000_000; const breakers = memoryBreakerStore(), f = seq(res(502)), h = harness({ fetch: f, breakers, now: () => t });
  for (let i = 0; i < 3; i++) assert.equal((await egress('hindsight', 'stats', URL1, {}, h.ctx)).status, 502);
  assert.equal(breakers.get('hindsight', t).phase, 'open');
  const callsBefore = f.calls.length, e = await refuse(egress('hindsight', 'stats', URL1, {}, h.ctx));
  assert.equal(e.code, 'EGRESS_OPEN'); assert.equal(f.calls.length, callsBefore, 'an open breaker sends nothing');
  t += BREAKER_OPEN_MS + 1;
  const ok = seq(res(200)); assert.equal((await egress('hindsight', 'stats', URL1, {}, { ...h.ctx, fetch: ok })).status, 200);
  assert.equal(breakers.get('hindsight', t).phase, 'closed'); assert.equal(ok.calls.length, 1);
});

test('breaker: a failed trial re-opens it for a fresh window; a 4xx answer is a healthy service; 429 and 401 are ignored', async () => {
  let t = 1_000_000; const breakers = memoryBreakerStore(), h = harness({ breakers, now: () => t });
  for (let i = 0; i < 3; i++) await egress('hindsight', 'stats', URL1, {}, { ...h.ctx, fetch: seq(res(500)) });
  t += BREAKER_OPEN_MS + 1;
  await egress('hindsight', 'stats', URL1, {}, { ...h.ctx, fetch: seq(res(500)) });
  assert.equal(breakers.get('hindsight', t).phase, 'open'); assert.ok(breakers.get('hindsight', t).until > t);
  t += BREAKER_OPEN_MS + 1;
  await egress('hindsight', 'stats', URL1, {}, { ...h.ctx, fetch: seq(res(404)) });
  assert.equal(breakers.get('hindsight', t).phase, 'closed');
  for (let i = 0; i < 5; i++) await egress('hindsight', 'stats', URL1, {}, { ...h.ctx, fetch: seq(res(i % 2 ? 429 : 401)) });
  assert.equal(breakers.get('hindsight', t).fails, 0);
});

test('breaker: the trial is never retried', async () => {
  let t = 1_000_000; const breakers = memoryBreakerStore(), h = harness({ breakers, now: () => t });
  for (let i = 0; i < 3; i++) await egress('typesafe', 'classify', URL1, {}, { ...h.ctx, fetch: seq(res(500)) });
  t += BREAKER_OPEN_MS + 1;
  const f = seq(res(429), res(200)); await egress('typesafe', 'classify', URL1, {}, { ...h.ctx, fetch: f });
  assert.equal(f.calls.length, 1);
});

test('breaker: persisted. A new instance over the same storage still sees the open breaker (eviction)', async () => {
  const kvMap = new Map(), storage = { kv: { get: k => kvMap.get(k), put: (k, v) => kvMap.set(k, structuredClone(v)) } };
  let t = 5_000_000;
  const a = breakerStore(storage); assert.equal(a.persisted, true);
  for (let i = 0; i < 3; i++) await egress('hindsight', 'stats', URL1, {}, { ...harness().ctx, fetch: seq(res(503)), breakers: a, now: () => t });
  assert.ok(kvMap.has(breakerKey('hindsight')), 'written under egress:breaker:<target>');
  const b = breakerStore(storage), f = seq(res(200));            // "evicted": a brand new store and a brand new egress call
  const e = await refuse(egress('hindsight', 'stats', URL1, {}, { ...harness().ctx, fetch: f, breakers: b, now: () => t + 1000 }));
  assert.equal(e.code, 'EGRESS_OPEN'); assert.equal(f.calls.length, 0);
  assert.equal(breakerKey('typesafe'), 'egress:breaker:typesafe');
});

test('breaker: without a storage kv it falls back to memory and says so', () => {
  assert.equal(breakerStore({}).persisted, false); assert.equal(breakerStore(null).persisted, false);
});

test('breaker: a probe that never settled (evicted mid-trial) reads back as an elapsed window, not blocked for ever', () => {
  const kvMap = new Map(), s = breakerStore({ kv: { get: k => kvMap.get(k), put: (k, v) => kvMap.set(k, v) } });
  s.set('hindsight', { ...initialBreaker(), phase: 'probing' }, 1000);
  assert.equal(s.get('hindsight', 1000 + PROBE_LEASE_MS - 1).phase, 'probing');
  assert.equal(s.get('hindsight', 1000 + PROBE_LEASE_MS + 1).phase, 'open');
});

test('breaker: a target without a breaker never trips; an injected fetch gets a private default store, the shared one is per isolate', async () => {
  for (let i = 0; i < 6; i++) assert.equal((await egress('teams', 'member', URL1, {}, harness({ fetch: seq(res(502)), retries: 0 }).ctx)).status, 502);
  for (let i = 0; i < 3; i++) await egress('hindsight', 'stats', URL1, {}, harness({ fetch: seq(res(500)) }).ctx);
  // a different injected fetch is a different (clean) store
  assert.equal((await egress('hindsight', 'stats', URL1, {}, harness({ fetch: seq(res(200)) }).ctx)).status, 200);
});

test('ctx.breaker:false leaves the breaker to the caller (rating.js)', async () => {
  const breakers = memoryBreakerStore();
  for (let i = 0; i < 5; i++) await egress('typesafe', 'rate', URL1, {}, harness({ fetch: seq(res(500)), breakers, breaker: false }).ctx);
  assert.equal(breakers.get('typesafe').phase, 'closed');
});

test('trace reports the last status and the retry count', async () => {
  const trace = {}; await egress('teams', 'member', URL1, {}, harness({ fetch: seq(res(429), res(429), res(200)), trace }).ctx);
  assert.deepEqual(trace, { status: 200, retries: 2 });
});

test('a log line carries target, op, code and status only: never the URL, query, header, body or key', async () => {
  const h = harness({ fetch: seq(res(503, { 'x-leak': 'HEADER-LEAK' }, 'BODY-LEAK')), breakers: memoryBreakerStore() });
  await egress('hindsight', 'retain', URL1 + '&k=KEY-LEAK', { method: 'POST', headers: { Authorization: 'Bearer KEY-LEAK' }, body: 'BODY-LEAK' }, h.ctx);
  assert.equal(h.lines.length, 1);
  assert.deepEqual(h.lines[0], { atlas_metric: 'egress', target: 'hindsight', op: 'retain', code: 'EGRESS_STATUS', status: 503 });
  const text = JSON.stringify(h.lines); for (const s of ['QUERY-SECRET', 'KEY-LEAK', 'BODY-LEAK', 'HEADER-LEAK', 'example.test']) assert.ok(!text.includes(s), s);
  // refusals too
  const g = harness({ fetch: seq(res(200)), env: { ATLAS_EGRESS_OFF: 'teams' } });
  const e = await refuse(egress('teams', 'send', URL1, {}, g.ctx));
  assert.ok(!JSON.stringify([e.message, e.code, e.target, e.op, g.lines]).includes('QUERY-SECRET'));
});

test('a fake Response without status or headers (the Entra tests\' fakes) passes straight through', async () => {
  const fake = { ok: true, json: async () => ({ keys: [] }) };
  assert.equal(await egress('entra', 'jwks', URL1, {}, harness({ fetch: async () => fake }).ctx), fake);
});
