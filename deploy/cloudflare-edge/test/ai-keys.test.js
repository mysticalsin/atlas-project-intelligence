// ATL-130 part 1: the admin AI provider key vault (src/ai-keys.js) and its routes GET /api/admin/ai/providers, PUT and DELETE
// /api/admin/ai/providers/:id/key and POST /api/admin/ai/providers/:id/test. A real Library object behind a fake Durable Object
// namespace and a recording fake fetch: no network, no Cloudflare resource. Every key here is an obviously fake test value.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library, sqlOf } from './hold.js';
import { memorySql } from './sqlite.js';
import { libraryRoutes } from '../src/library-routes.js';
import { limitRoute, LIMITS } from '../src/ratelimit.js';
import { FakeStorage } from './reconnect-harness.js';
import { ORIGIN, TEAM, session, ns } from './security-harness.js';
import { jsonRes } from './connectors-fake.js';
import * as aiKeys from '../src/ai-keys.js';
import { providerTTS, providerSTT } from '../src/voice-providers.js';
import { createEngine } from '../src/s2s-engines.js';

const TID = 'aaaaaaaa-0000-4000-8000-000000000001', OTHER = 'dddddddd-0000-4000-8000-000000000004', OID = 'bbbbbbbb-0000-4000-8000-000000000002';
const SECRET = 'test-ai-keys-secret-not-real-0123456789abcdef', SECRET2 = 'another-test-secret-not-real-9876543210fedcba';
const KEY = 'sk-test-not-real-AAAAAAAAAAAAAAAAAAAAAAQ2f7', KEY2 = 'sk-test-not-real-ZZZZZZZZZZZZZZZZZZZZZZ9x9x';
const GKEY = 'test-google-not-real-BBBBBBBBBBBBBBBBBBB', ENVKEY = 'sk-test-env-not-real-CCCCCCCCCCCCCCCCCCCC';
const P = '/api/admin/ai/providers';

function world(extra = {}, shared = null) {
  const stores = new Map(), stFor = n => stores.get(n) || stores.set(n, new FakeStorage()).get(n);
  const libs = shared?.libs || new Map(), libFor = n => libs.get(n) || libs.set(n, new Library(memorySql(), { auditKey: 'synthetic-log-salt' })).get(n);
  const itv = ns(async (r, name) => (new URL(r.url).pathname === '/api/limit' ? limitRoute(r, stFor(name)) : new Response('{}')));
  const env = { ORIGIN, ACCESS_AUD: 'aud-123', ACCESS_TEAM_DOMAIN: TEAM, CSRF_SECRET: 'test-secret', LOG_SALT: 'synthetic-log-salt', ATLAS_SYSTEM_TENANT: TID,
    ATLAS_ADMIN_ROLES: 'ATLAS.Admin', ATLAS_PRESALES_ROLES: 'ATLAS.Presales', ATLAS_REVIEWER_ROLES: 'ATLAS.Reviewer', AI_KEYS_SECRET: SECRET, INTERVIEW: itv, ...extra };
  const forwarded = []; // every body the Worker sent to the store, as text
  const library = ns(async (r, name) => { if (r.method !== 'GET') forwarded.push(await r.clone().text()); return libraryRoutes(r, libFor(name), { env }); });
  env.LIBRARY = library;
  return { env, libs, libFor, library, forwarded };
}
const as = (env, role, tid = TID) => session(env, { sub: `${tid}:${OID}`, custom: { roles: role ? [role] : [] } });
function net(handler) {
  const prev = globalThis.fetch, prevLog = console.log, calls = [], lines = [];
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).startsWith(`https://${TEAM}/`)) return prev(url, init);
    calls.push({ url: String(url), method: init.method || 'GET', headers: Object.fromEntries(new Headers(init.headers || {})), redirect: init.redirect });
    return handler(String(url), init, calls.length);
  };
  console.log = (...a) => { lines.push(a.map(String).join(' ')); };
  return { calls, lines, restore() { globalThis.fetch = prev; console.log = prevLog; } };
}
async function withNet(handler, fn) { const n = net(handler); try { return await fn(n); } finally { n.restore(); } }
const ok200 = () => jsonRes({ data: [] });
const put = (me, id, key, extra = {}) => me.go(`${P}/${id}/key`, { method: 'PUT', body: JSON.stringify({ key }), ...extra });
const del = (me, id, extra = {}) => me.go(`${P}/${id}/key`, { method: 'DELETE', ...extra });
const probe = (me, id, extra = {}) => me.go(`${P}/${id}/test`, { method: 'POST', body: '{}', ...extra });
const rows = w => { const l = w.libs.get('global'); return l ? sqlOf(l).exec("SELECT * FROM sqlite_master WHERE name = 'ai_keys'").toArray().length ? sqlOf(l).exec('SELECT * FROM ai_keys').toArray() : [] : []; };
const auditRows = w => { const l = w.libs.get('global'); return l ? sqlOf(l).exec('SELECT * FROM audit').toArray() : []; };
const nowhere = (things, secret) => { const text = things.map(t => (typeof t === 'string' ? t : JSON.stringify(t))).join('\n'); assert.equal(text.includes(secret), false, 'the key appeared'); };

// ---- access ----
test('a non-admin gets 403 on every AI provider route, and nothing is read or written', async () => {
  const w = world();
  await withNet(ok200, async n => {
    for (const role of ['ATLAS.Presales', 'ATLAS.Reviewer', null]) {
      const me = await as(w.env, role);
      assert.equal((await me.go(P)).status, 403, String(role));
      assert.equal((await put(me, 'openai', KEY)).status, 403);
      assert.equal((await del(me, 'openai')).status, 403);
      assert.equal((await probe(me, 'openai')).status, 403);
    }
    assert.equal(n.calls.length, 0); assert.deepEqual(rows(w), []);
  });
});

test('an admin of a tenant that is not the operator tenant gets 403; with no operator tenant configured nobody does', async () => {
  await withNet(ok200, async n => {
    for (const env of [world().env, world({ ATLAS_SYSTEM_TENANT: '' }).env]) {
      const tid = env.ATLAS_SYSTEM_TENANT ? OTHER : TID;
      const me = await as({ ...env }, 'ATLAS.Admin', tid);
      for (const r of [await me.go(P), await put(me, 'openai', KEY), await del(me, 'openai'), await probe(me, 'openai')]) {
        assert.equal(r.status, 403); assert.equal((await r.json()).code, 'AI_KEYS_SCOPE');
      }
    }
    assert.equal(n.calls.length, 0);
  });
  // the no-Entra local sandbox (one blank tenant) is allowed, as for restore and migration
  const local = world({ ATLAS_TENANT_ISOLATION: 'local-synthetic', ATLAS_SYSTEM_TENANT: '' });
  assert.equal((await (await as(local.env, 'ATLAS.Admin')).go(P)).status, 200);
});

test('PUT, DELETE and test refuse a missing CSRF token or a foreign Origin before anything is stored or called', async () => {
  const w = world();
  await withNet(ok200, async n => {
    const me = await as(w.env, 'ATLAS.Admin');
    for (const bad of [{ csrf: false }, { origin: 'https://evil.example' }, { csrf: 'x'.repeat(64) }]) {
      assert.equal((await put(me, 'openai', KEY, bad)).status, 403);
      assert.equal((await del(me, 'openai', bad)).status, 403);
      assert.equal((await probe(me, 'openai', bad)).status, 403);
    }
    assert.equal(n.calls.length, 0); assert.deepEqual(rows(w), []);
  });
});

// ---- validation ----
test('a bad key is 400 bad_key and the answer never echoes it; nothing is stored', async () => {
  const w = world();
  await withNet(ok200, async n => {
    const me = await as(w.env, 'ATLAS.Admin');
    const bad = [['openai', 'sk-short'], ['openai', 'xx-test-not-real-AAAAAAAAAAAAAAAAAAAA'], ['openai', 'sk-test not-real AAAAAAAAAAAAAAAAAAAA'], ['openai', 'sk-test-not-real-AAAAAAAAAAAAAAAAAAé'],
      ['openai', 'sk-' + 'A'.repeat(510)], ['google', 'short-google-key'], ['google', 'test google not real BBBBBBBBBBBBBBBBB'], ['openai', 12345678901234567890123]];
    for (const [id, key] of bad) {
      const r = await put(me, id, key), text = await r.text();
      assert.equal(r.status, 400, String(key)); assert.equal(JSON.parse(text).code, 'bad_key'); nowhere([text, ...me.logs, ...n.lines], String(key));
    }
    const notJson = await me.go(`${P}/openai/key`, { method: 'PUT', body: '{"key": "sk-test-not-real-broken' });
    assert.equal(notJson.status, 400); nowhere([await notJson.text()], 'sk-test-not-real-broken');
    assert.equal((await put(me, 'anthropic', KEY)).status, 404, 'an unknown provider');
    assert.deepEqual(rows(w), []); assert.equal(n.calls.length, 0);
  });
});

// ---- set, read, never shown ----
test('PUT then GET shows last4 and source admin; the key is in no answer, log line, audit row or stored column', async () => {
  const w = world();
  await withNet(ok200, async n => {
    const me = await as(w.env, 'ATLAS.Admin');
    const r = await put(me, 'openai', KEY), body = await r.text();
    assert.equal(r.status, 200); assert.deepEqual(JSON.parse(body), { ok: true, last4: 'Q2f7' });
    const g = await me.go(P), gt = await g.text(), j = JSON.parse(gt);
    assert.equal(g.status, 200); assert.equal(g.headers.get('cache-control'), 'no-store');
    const openai = j.providers.find(p => p.id === 'openai');
    assert.equal(openai.keySource, 'admin'); assert.equal(openai.usable, true); assert.equal(openai.last4, 'Q2f7'); assert.ok(Number.isFinite(openai.setAt));
    assert.equal(j.providers.find(p => p.id === 'google').keySource, 'none');
    const stored = rows(w), audit = auditRows(w);
    assert.equal(stored.length, 1); assert.equal(stored[0].tenant, TID); assert.equal(stored[0].last4, 'Q2f7'); assert.match(stored[0].set_by, /^[0-9a-f]{32}$/);
    assert.ok(audit.some(a => a.action === 'ai key set' && /provider openai; last4 Q2f7/.test(a.detail)), 'one hash-chained audit row');
    assert.ok(me.logs.some(l => l.event === 'audit_ai_keys' && l.reason === 'AI_KEY_SET'), 'one security-log line');
    assert.ok(w.forwarded.some(t => t.includes('"ct"')), 'the store got the ciphertext');
    nowhere([body, gt, ...me.logs, ...n.lines, ...audit, ...stored, ...w.forwarded], KEY);
    nowhere([body, gt, ...me.logs, ...n.lines, ...audit, ...stored], KEY.slice(0, -4)); // not even the part before last4
  });
});

test('the stored ciphertext is not the key and differs on every write (fresh IV); AAD binds tenant and provider', async () => {
  const w = world();
  await withNet(ok200, async () => {
    const me = await as(w.env, 'ATLAS.Admin');
    await put(me, 'openai', KEY); const first = rows(w)[0];
    await put(me, 'openai', KEY); const second = rows(w)[0];
    assert.notEqual(first.ct, second.ct); assert.notEqual(first.iv, second.iv);
    for (const r of [first, second]) {
      assert.match(r.ct, /^[A-Za-z0-9_-]+$/); assert.equal(Buffer.from(r.ct, 'base64url').toString('latin1').includes(KEY), false);
      assert.equal(Buffer.from(r.iv, 'base64url').length, 12);
    }
    assert.equal(await aiKeys.decryptKey(SECRET, TID, 'openai', second), KEY);
    assert.equal(await aiKeys.decryptKey(SECRET, OTHER, 'openai', second), null, 'another tenant in the AAD');
    assert.equal(await aiKeys.decryptKey(SECRET, TID, 'google', second), null, 'another provider in the AAD and the HKDF info');
  });
});

test('a wrong AI_KEYS_SECRET (rotated) gives usable:false, not a crash; the env key is used and DECRYPT_FAILED is logged without a value', async () => {
  const w = world({ OPENAI_API_KEY: ENVKEY });
  await withNet(ok200, async n => {
    await put(await as(w.env, 'ATLAS.Admin'), 'openai', KEY);
    const rotated = world({ OPENAI_API_KEY: ENVKEY, AI_KEYS_SECRET: SECRET2 }, { libs: w.libs });
    const me = await as(rotated.env, 'ATLAS.Admin'), g = await me.go(P), j = await g.json();
    assert.equal(g.status, 200);
    const openai = j.providers.find(p => p.id === 'openai');
    assert.equal(openai.keySource, 'admin'); assert.equal(openai.usable, false);
    assert.ok(me.logs.some(l => l.reason === 'AI_KEYS:DECRYPT_FAILED'));
    const lines = [];
    assert.deepEqual(await aiKeys.providerKey(rotated.env, 'openai', { log: r => lines.push(r) }), { key: ENVKEY, source: 'env' });
    assert.deepEqual(lines, ['AI_KEYS:DECRYPT_FAILED']);
    nowhere([...me.logs, ...n.lines, JSON.stringify(j)], KEY); nowhere([JSON.stringify(j)], ENVKEY);
  });
});

test('DELETE removes the admin key, writes an audit row, and the env key resolves again', async () => {
  const w = world({ OPENAI_API_KEY: ENVKEY });
  await withNet(ok200, async () => {
    const me = await as(w.env, 'ATLAS.Admin');
    assert.equal((await (await me.go(P)).json()).providers.find(p => p.id === 'openai').keySource, 'env');
    await put(me, 'openai', KEY);
    assert.deepEqual(await aiKeys.providerKey(w.env, 'openai'), { key: KEY, source: 'admin' });
    const d = await del(me, 'openai');
    assert.equal(d.status, 200); assert.deepEqual(await d.json(), { ok: true });
    const openai = (await (await me.go(P)).json()).providers.find(p => p.id === 'openai');
    assert.equal(openai.keySource, 'env'); assert.equal(openai.usable, true); assert.equal(openai.last4, null);
    assert.deepEqual(await aiKeys.providerKey(w.env, 'openai'), { key: ENVKEY, source: 'env' });
    assert.ok(auditRows(w).some(a => a.action === 'ai key removed' && a.detail === 'provider openai'));
    assert.ok(me.logs.some(l => l.event === 'audit_ai_keys' && l.reason === 'AI_KEY_REMOVED'));
    assert.deepEqual(await aiKeys.providerKey({ ...w.env, OPENAI_API_KEY: '' }, 'openai'), { key: null, source: 'none' });
  });
});

test('vault without AI_KEYS_SECRET (or one under 32 characters): BLOCKED_EXTERNAL needs AI_KEYS_SECRET, PUT is 503, the env key still resolves', async () => {
  for (const secret of [undefined, 'too-short-secret']) {
    const w = world({ AI_KEYS_SECRET: secret, GEMINI_API_KEY: GKEY });
    await withNet(ok200, async n => {
      const me = await as(w.env, 'ATLAS.Admin'), j = await (await me.go(P)).json();
      assert.deepEqual(j.vault, { status: 'BLOCKED_EXTERNAL', needs: ['AI_KEYS_SECRET'] });
      assert.equal(j.providers.find(p => p.id === 'google').keySource, 'env');
      const r = await put(me, 'openai', KEY), rb = await r.json();
      assert.equal(r.status, 503); assert.deepEqual(rb.needs, ['AI_KEYS_SECRET']);
      assert.deepEqual(rows(w), []);
      assert.deepEqual(await aiKeys.providerKey(w.env, 'google'), { key: GKEY, source: 'env' });
      assert.equal(n.calls.length, 0);
    });
  }
  assert.deepEqual(aiKeys.vaultStatus({ AI_KEYS_SECRET: SECRET }), { status: 'on', needs: [] });
});

// ---- the connection test ----
test('test: one GET of the provider model list with the key in a header, no redirect follow; ok, 401/403 auth, 429 rate_limited, 5xx/302/throw upstream', async () => {
  const cases = [[200, { ok: true }], [401, { ok: false, code: 'auth' }], [403, { ok: false, code: 'auth' }], [429, { ok: false, code: 'rate_limited' }],
    [500, { ok: false, code: 'upstream' }], [302, { ok: false, code: 'upstream' }], ['throw', { ok: false, code: 'upstream' }]];
  for (const [status, want] of cases) {
    const w = world();
    await withNet(() => { if (status === 'throw') throw new TypeError('network down ' + KEY); return status === 302 ? new Response(null, { status: 302, headers: { location: 'https://evil.example/' } }) : jsonRes({ error: { message: 'Incorrect API key provided: ' + KEY } }, status); }, async n => {
      const me = await as(w.env, 'ATLAS.Admin');
      await put(me, 'openai', KEY);
      const r = await probe(me, 'openai'), text = await r.text(), j = JSON.parse(text);
      assert.equal(r.status, 200, String(status));
      if (want.ok) { assert.equal(j.ok, true); assert.ok(Number.isFinite(j.ms)); assert.deepEqual(Object.keys(j).sort(), ['ms', 'ok', 'source']); assert.equal(j.source, 'admin'); }
      else assert.deepEqual(j, { ...want, source: 'admin' }, String(status));
      assert.equal(n.calls.length, 1, 'one call, never a followed redirect');
      assert.equal(n.calls[0].url, 'https://api.openai.com/v1/models'); assert.equal(n.calls[0].method, 'GET'); assert.equal(n.calls[0].redirect, 'manual');
      assert.equal(n.calls[0].headers.authorization, 'Bearer ' + KEY);
      const openai = (await (await me.go(P)).json()).providers.find(p => p.id === 'openai');
      assert.ok(Number.isFinite(openai.testedAt)); assert.equal(openai.testOk, !!want.ok); assert.equal(openai.testCode, want.ok ? null : want.code);
      assert.ok(auditRows(w).some(a => a.action === 'ai key tested'));
      nowhere([text, ...me.logs, ...n.lines, ...auditRows(w)], KEY);
    });
  }
  const g = world({ GEMINI_API_KEY: GKEY });
  await withNet(ok200, async n => {
    const j = await (await probe(await as(g.env, 'ATLAS.Admin'), 'google')).json();
    assert.equal(j.ok, true);
    assert.equal(n.calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/models'); assert.equal(n.calls[0].headers['x-goog-api-key'], GKEY);
    assert.equal(n.calls[0].url.includes(GKEY), false);
  });
});

test('test: no key anywhere is {ok:false, code:not_configured} with no call and no rate-limit count; a hung provider times out as upstream', async () => {
  const w = world({ RL_AI_KEYS_HOUR: '1' });
  await withNet(ok200, async n => {
    const me = await as(w.env, 'ATLAS.Admin');
    for (let i = 0; i < 3; i++) assert.deepEqual(await (await probe(me, 'google')).json(), { ok: false, code: 'not_configured' });
    assert.equal(n.calls.length, 0);
  });
  const hung = (url, init) => new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
  const t0 = Date.now();
  assert.deepEqual(await aiKeys.probeProvider('openai', KEY, { fetch: hung, timeoutMs: 30 }), { ok: false, code: 'upstream' });
  assert.deepEqual(await aiKeys.probeProvider('openai', KEY, { fetch: () => new Promise(() => {}), timeoutMs: 30 }), { ok: false, code: 'upstream' }, 'a fetch that ignores the signal');
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(aiKeys.TEST_TIMEOUT_MS, 5000);
});

test('PUT, DELETE and test spend the per-admin ai-keys budget: 20 per hour by default, RL_AI_KEYS_HOUR overrides, then 429', async () => {
  assert.equal(LIMITS.AI_KEYS_HOUR, 20);
  const w = world({ RL_AI_KEYS_HOUR: '2' });
  await withNet(ok200, async n => {
    const me = await as(w.env, 'ATLAS.Admin');
    assert.equal((await put(me, 'openai', KEY)).status, 200);
    assert.equal((await probe(me, 'openai')).status, 200);
    const third = await del(me, 'openai');
    assert.equal(third.status, 429); assert.ok(Number(third.headers.get('retry-after')) >= 1);
    assert.equal((await probe(me, 'openai')).status, 429); assert.equal(n.calls.length, 1, 'a refused test makes no call');
    assert.equal(rows(w).length, 1, 'the refused DELETE removed nothing');
    assert.equal((await me.go(P)).status, 200, 'reading the status costs nothing');
    assert.ok(me.logs.some(l => l.event === 'rate_limited' && l.bucket === 'ai-keys'));
  });
});

// ---- the store word ----
test('a browser cannot reach the ai-keys store word through /api/library: no read, no write, whatever role header it sends', async () => {
  const w = world();
  await withNet(ok200, async () => {
    const me = await as(w.env, 'ATLAS.Admin');
    await put(me, 'openai', KEY);
    const before = rows(w)[0];
    const read = await me.go('/api/library/ai-keys');
    assert.notEqual(read.status, 200); nowhere([await read.text()], before.ct);
    for (const path of ['/api/library/ai-keys/openai/set', '/api/library/ai-keys/openai/delete', '/api/library/ai-keys/openai/tested']) {
      const r = await me.go(path, { method: 'POST', body: JSON.stringify({ ct: 'A'.repeat(40), iv: 'B'.repeat(16), last4: 'evil', by: 'c'.repeat(32), ok: true, code: '' }), headers: { 'x-atlas-role': 'system', 'x-atlas-user': 'ai-keys' } });
      assert.notEqual(r.status, 200, path); assert.ok(r.status >= 400);
    }
    assert.deepEqual(rows(w), [before], 'unchanged');
    // the store itself, called with a person's role, answers 404
    const lib = w.libFor('global');
    for (const role of ['admin', 'user', 'reviewer']) {
      const r = await libraryRoutes(new Request('https://atlas.internal/api/library/ai-keys', { headers: { 'x-atlas-user': 'a@b.test', 'x-atlas-role': role, 'x-atlas-tenant': TID, 'x-atlas-tenant-enforced': '1' } }), lib, { env: w.env });
      assert.equal(r.status, 404, role);
    }
    // and with the system role from another tenant, 403
    const r = await libraryRoutes(new Request('https://atlas.internal/api/library/ai-keys', { headers: { 'x-atlas-user': 'ai-keys', 'x-atlas-role': 'system', 'x-atlas-tenant': OTHER, 'x-atlas-tenant-enforced': '1' } }), lib, { env: w.env });
    assert.equal(r.status, 403);
  });
});

// ---- the GET shape ----
test('GET shape: vault, processorsApproved and per provider the engines built from the sandbox allowlists plus openai-live gpt-live-1.1', async () => {
  const w = world({ AI_PROCESSORS_APPROVED: ' OpenAI, evil ,openai' });
  const j = await (await (await as(w.env, 'ATLAS.Admin')).go(P)).json();
  assert.deepEqual(Object.keys(j).sort(), ['processorsApproved', 'providers', 'vault']);
  assert.deepEqual(j.vault, { status: 'on', needs: [] }); assert.deepEqual(j.processorsApproved, ['openai']);
  assert.deepEqual(j.providers.map(p => p.id), ['openai', 'google']);
  for (const p of j.providers) assert.deepEqual(Object.keys(p).sort(), ['engines', 'id', 'keySource', 'label', 'last4', 'setAt', 'testCode', 'testOk', 'testedAt', 'usable']);
  const [openai, google] = j.providers;
  const live = openai.engines.find(e => e.id === 'openai-live');
  assert.deepEqual(live.models, ['gpt-live-1.1']); assert.ok(live.voices.includes('marin'));
  assert.deepEqual(openai.engines.find(e => e.id === 'openai-realtime').models, ['gpt-realtime-2.1', 'gpt-realtime-2.1-mini']);
  assert.ok(openai.engines.every(e => e.status === 'approved'));
  const gem = google.engines.find(e => e.id === 'gemini-live');
  assert.ok(gem.models.length && gem.voices.includes('Zephyr')); assert.equal(gem.status, 'sandbox');
  assert.deepEqual(aiKeys.processorsApproved({}), []);
});

// ---- provider modules take a resolved key; the sandbox gate stays first ----
test('providerTTS, providerSTT and createEngine accept a resolved key from the caller, and still refuse without sandbox:true before any key is read', async () => {
  const seen = [];
  const fetcher = async (url, init) => { seen.push(new Headers(init.headers).get('authorization')); return new Response(new Uint8Array(480), { status: 200 }); };
  const tts = providerTTS({}, { sandbox: true, provider: 'openai', model: 'gpt-4o-mini-tts', voice: 'marin', key: KEY, fetch: fetcher });
  assert.equal(typeof tts, 'function');
  assert.equal(typeof providerSTT({}, { sandbox: true, provider: 'openai', model: 'gpt-transcribe', key: KEY }), 'function');
  assert.throws(() => providerTTS({}, { provider: 'openai', model: 'gpt-4o-mini-tts', voice: 'marin', key: KEY }), e => e.code === 'sandbox_only');
  assert.throws(() => providerSTT({}, { provider: 'openai', model: 'gpt-transcribe', key: KEY }), e => e.code === 'sandbox_only');
  assert.throws(() => providerTTS({}, { sandbox: true, provider: 'openai', model: 'gpt-4o-mini-tts', voice: 'marin' }), e => e.code === 'not_configured');
  const engine = createEngine('openai-realtime', {}, { sandbox: true, key: KEY, instructions: 'Interview policy.', connect: async () => { throw new Error('no network'); } });
  assert.equal(typeof engine.start, 'function');
  assert.throws(() => createEngine('openai-realtime', {}, { key: KEY, instructions: 'x' }), e => e.code === 'sandbox_only');
  assert.throws(() => createEngine('gemini-live', {}, { sandbox: true, instructions: 'x' }), e => e.code === 'not_configured');
  await tts('hello').catch(() => {});
  assert.deepEqual(seen, ['Bearer ' + KEY]);
});

test('validKey: printable ASCII, 20 to 512 characters, no whitespace; openai keys start with sk-', () => {
  assert.equal(aiKeys.validKey('openai', KEY), true); assert.equal(aiKeys.validKey('google', GKEY), true);
  assert.equal(aiKeys.validKey('openai', 'sk-' + 'a'.repeat(509)), true); assert.equal(aiKeys.validKey('openai', 'sk-' + 'a'.repeat(510)), false);
  assert.equal(aiKeys.validKey('google', 'a'.repeat(19)), false); assert.equal(aiKeys.validKey('google', 'a'.repeat(20)), true);
  for (const bad of ['sk-test-not-real\tAAAAAAAAAAAAAAAAA', 'sk-test-not-real\nAAAAAAAAAAAAAAAAA', null, undefined, {}, ['sk-test-not-real-AAAAAAAAAAAAAAA']]) assert.equal(aiKeys.validKey('openai', bad), false);
  assert.equal(aiKeys.validKey('anthropic', KEY), false);
});

// ---- review fixes (L2, L5) ----
test('test with an unreadable admin key: the env key is tested, the answer names source env, and the result is not attached to the admin row (L2)', async () => {
  const w = world({ OPENAI_API_KEY: ENVKEY });
  await withNet(ok200, async n => {
    await put(await as(w.env, 'ATLAS.Admin'), 'openai', KEY);
    const rotated = world({ OPENAI_API_KEY: ENVKEY, AI_KEYS_SECRET: SECRET2 }, { libs: w.libs });
    const me = await as(rotated.env, 'ATLAS.Admin');
    const r = await probe(me, 'openai'), j = await r.json();
    assert.equal(r.status, 200); assert.equal(j.ok, true); assert.equal(j.source, 'env', 'the answer says which key was tested');
    assert.equal(n.calls.at(-1).headers.authorization, 'Bearer ' + ENVKEY);
    const openai = (await (await me.go(P)).json()).providers.find(p => p.id === 'openai');
    assert.equal(openai.keySource, 'admin'); assert.equal(openai.usable, false);
    assert.equal(openai.testedAt, null, 'the unreadable admin row shows no test it did not have');
    assert.equal(openai.testOk, null);
    assert.ok(auditRows(w).some(a => a.action === 'ai key tested' && /source env/.test(a.detail)), 'the test is still audited, naming its source');
    // a readable admin key: the result is recorded on its row and the answer says admin
    const fresh = world();
    const admin = await as(fresh.env, 'ATLAS.Admin');
    await put(admin, 'openai', KEY);
    assert.equal((await (await probe(admin, 'openai')).json()).source, 'admin');
    const row = (await (await admin.go(P)).json()).providers.find(p => p.id === 'openai');
    assert.ok(Number.isFinite(row.testedAt)); assert.equal(row.testOk, true);
    nowhere([JSON.stringify(j), ...me.logs, ...n.lines], KEY);
  });
});

test('engine labels: openai-live is GPT-Live 1.1 (L5)', () => {
  const live = aiKeys.engineCatalogue('openai').find(e => e.id === 'openai-live');
  assert.equal(live.label, 'GPT-Live 1.1');
  assert.ok(aiKeys.engineCatalogue('openai').every(e => e.label !== e.id), 'every engine has a human label');
});
