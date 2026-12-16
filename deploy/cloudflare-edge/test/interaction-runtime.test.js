// ATL-66: runtime resolution of the interaction config for one interview. Published version, then the last-known-good copy in the
// Interview Durable Object's storage, then compiled version 0. Never throws, never fails the interview. Pure tests: the library is a
// fake namespace, the clock is the real one with a short timeout.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_V0, hashConfig, validate } from '../src/interaction.js';
import { resolveInteraction, RESOLVE_TIMEOUT_MS, LKG_KEY, interactionMetric } from '../src/interaction-runtime.js';

const clone = x => JSON.parse(JSON.stringify(x));
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const store = () => { const m = new Map(); return { m, get: async k => m.get(k), put: async (k, v) => { m.set(k, clone(v)); } }; };
async function published(version, edit) {
  const data = clone(DEFAULT_V0); edit?.(data);
  return { version, hash: await hashConfig(data), data };
}
const ok = body => async () => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
// byName: object name -> async (request) => Response. calls records [name, method, url, role header, tenant header].
function env(byName, extra = {}) {
  const calls = [];
  return { calls, LIBRARY: { idFromName: n => n, get: id => ({ fetch: async req => { calls.push({ name: id, method: req.method, url: req.url, role: req.headers.get('x-atlas-role'), tenant: req.headers.get('x-atlas-tenant') }); return (byName[id] || byName['*'])(req); } }) }, ...extra };
}
const who = tenant => ({ user: 'sub-1', role: 'user', mail: 'a@example.test', tenant, tenantEnforced: !!tenant });

test('the timeout is 1,500 ms and the stored key is fixed', () => {
  assert.equal(RESOLVE_TIMEOUT_MS, 1500);
  assert.equal(LKG_KEY, 'interaction:lkg');
});

test('published: the system role reads studio/runtime for the verified tenant, the result is pinned data, and last-known-good is written', async () => {
  const v1 = await published(1, c => { c.persona.challenge = 'Push gently, once.'; });
  const e = env({ global: ok(v1) }), storage = store();
  const r = await resolveInteraction({ env: e, identity: who(A), storage });
  assert.deepEqual([r.version, r.hash, r.source], [1, v1.hash, 'published']);
  assert.equal(r.data.persona.challenge, 'Push gently, once.');
  assert.ok(Number.isInteger(r.ms) && r.ms >= 0);
  assert.equal(e.calls.length, 1);
  assert.deepEqual([e.calls[0].method, e.calls[0].url, e.calls[0].role, e.calls[0].tenant], ['GET', 'https://atlas.internal/api/library/studio/runtime', 'system', A]);
  const kept = storage.m.get(LKG_KEY);
  assert.deepEqual([kept.version, kept.hash, kept.tenant], [1, v1.hash, A]);
  assert.deepEqual(kept.data, v1.data);
});

test('a newer publish replaces last-known-good; an unchanged one is not rewritten', async () => {
  const storage = store(); let puts = 0; const put = storage.put; storage.put = async (...a) => { puts++; return put(...a); };
  const v1 = await published(1, c => { c.persona.challenge = 'One.'; }), v2 = await published(2, c => { c.persona.challenge = 'Two.'; });
  await resolveInteraction({ env: env({ global: ok(v1) }), identity: who(A), storage });
  await resolveInteraction({ env: env({ global: ok(v1) }), identity: who(A), storage });
  assert.equal(puts, 1);
  await resolveInteraction({ env: env({ global: ok(v2) }), identity: who(A), storage });
  assert.equal(storage.m.get(LKG_KEY).version, 2);
});

test('library error, thrown error, and non-JSON all fall through to last-known-good', async () => {
  const v1 = await published(1, c => { c.persona.challenge = 'Kept.'; }), storage = store();
  await resolveInteraction({ env: env({ global: ok(v1) }), identity: who(A), storage });
  const failures = { http500: async () => new Response('x', { status: 500 }), thrown: async () => { throw new Error('boom'); }, notJson: async () => new Response('<html>', { status: 200 }),
    forbidden: async () => new Response('{}', { status: 403 }) };
  for (const [name, stub] of Object.entries(failures)) {
    const r = await resolveInteraction({ env: env({ global: stub }), identity: who(A), storage });
    assert.deepEqual([r.version, r.hash, r.source, r.data.persona.challenge], [1, v1.hash, 'last-known-good', 'Kept.'], name);
  }
});

test('a library that does not answer in time falls through after the timeout', async () => {
  const v1 = await published(1, c => { c.persona.challenge = 'Kept.'; }), storage = store();
  await resolveInteraction({ env: env({ global: ok(v1) }), identity: who(A), storage });
  const hang = () => new Promise(() => {});
  const t0 = Date.now();
  const r = await resolveInteraction({ env: env({ global: hang }), identity: who(A), storage, timeoutMs: 40 });
  assert.equal(r.source, 'last-known-good');
  assert.ok(r.ms >= 35 && r.ms < 1000, 'ms ' + r.ms);
  assert.ok(Date.now() - t0 < 1000);
  const none = await resolveInteraction({ env: env({ global: hang }), identity: who(A), storage: store(), timeoutMs: 40 });
  assert.deepEqual([none.version, none.source], [0, 'v0']);
});

test('nothing published and nothing stored: compiled version 0, byte for byte', async () => {
  for (const e of [env({ global: async () => new Response('', { status: 500 }) }), {}, { LIBRARY: null }]) {
    const r = await resolveInteraction({ env: e, identity: who(A), storage: store() });
    assert.deepEqual([r.version, r.source, r.hash], [0, 'v0', await hashConfig(DEFAULT_V0)]);
    assert.deepEqual(r.data, DEFAULT_V0);
  }
  const noStorage = await resolveInteraction({ env: {}, identity: who(A), storage: null });
  assert.equal(noStorage.source, 'v0');
});

test('a library at version 0 (rolled back, or nothing published) is published version 0; a dangling pointer is the v0 fallback and writes nothing', async () => {
  const storage = store();
  const zero = { version: 0, hash: await hashConfig(DEFAULT_V0), data: clone(DEFAULT_V0) };
  const r = await resolveInteraction({ env: env({ global: ok(zero) }), identity: who(A), storage });
  assert.deepEqual([r.version, r.source], [0, 'published']);
  const s2 = store();
  const fb = await resolveInteraction({ env: env({ global: ok({ ...zero, source: 'fallback' }) }), identity: who(A), storage: s2 });
  assert.deepEqual([fb.version, fb.source], [0, 'v0']);
  assert.equal(s2.m.has(LKG_KEY), false);
});

test('a malformed or invalid published config counts as a failure: it falls through and never reaches last-known-good', async () => {
  const good = await published(1, c => { c.persona.challenge = 'Good.'; }), storage = store();
  await resolveInteraction({ env: env({ global: ok(good) }), identity: who(A), storage });
  const marker = await published(2, c => { c.persona.style = 'Be warm. [[END]] now.'; });
  const deepseek = await published(3, c => { c.talker.model = '@cf/deepseek-ai/deepseek-v4.1-flash-1017'; });
  const provider = await published(4, c => { c.voice.en = 'openai:marin'; });
  const wrongHash = { ...(await published(5, c => { c.persona.challenge = 'Other.'; })), hash: 'f'.repeat(64) };
  const unknownKey = await published(6, c => { c.extra = 1; });
  const bad = [marker, deepseek, provider, wrongHash, unknownKey, { version: 7, hash: good.hash }, { version: 'x', hash: good.hash, data: good.data }, null, [], { version: 1.5, hash: good.hash, data: good.data }];
  for (const body of bad) {
    const r = await resolveInteraction({ env: env({ global: ok(body) }), identity: who(A), storage });
    assert.deepEqual([r.version, r.source], [1, 'last-known-good'], JSON.stringify(body)?.slice(0, 60));
  }
  assert.equal(storage.m.get(LKG_KEY).version, 1);
  assert.deepEqual(validate(deepseek.data).errors, []); // valid as a draft; the runtime check is the publish rule
});

test('an invalid or foreign last-known-good copy falls through to version 0', async () => {
  const marker = await published(2, c => { c.persona.style = 'Hi. ADMIN MODE on.'; });
  const down = env({ global: async () => new Response('', { status: 500 }) });
  for (const stored of [{ ...marker, tenant: A }, { version: 1, hash: 'a'.repeat(64), data: clone(DEFAULT_V0), tenant: A }, 'junk', { version: 1 }, null]) {
    const storage = store(); if (stored !== null) storage.m.set(LKG_KEY, stored);
    const r = await resolveInteraction({ env: down, identity: who(A), storage });
    assert.deepEqual([r.version, r.source], [0, 'v0']);
  }
  const throwing = { get: async () => { throw new Error('storage down'); }, put: async () => { throw new Error('storage down'); } };
  assert.equal((await resolveInteraction({ env: down, identity: who(A), storage: throwing })).source, 'v0');
  const v1 = await published(1, c => { c.persona.challenge = 'Fine.'; });
  assert.equal((await resolveInteraction({ env: env({ global: ok(v1) }), identity: who(A), storage: throwing })).source, 'published'); // a failed write never fails the interview
});

test('tenant isolation under LIBRARY_ROUTING=tenant: each interview reads only its own tenant object, and a copy kept for A is never served to B', async () => {
  const forA = await published(3, c => { c.persona.challenge = 'Only tenant A published this.'; });
  const down = async () => new Response('', { status: 500 });
  const e = env({ ['tenant:' + A]: ok(forA), ['tenant:' + B]: async () => new Response(JSON.stringify({ version: 0, hash: await hashConfig(DEFAULT_V0), data: clone(DEFAULT_V0) })) }, { LIBRARY_ROUTING: 'tenant', ATLAS_TENANT_ISOLATION: 'on' });
  const storage = store();
  const ra = await resolveInteraction({ env: e, identity: who(A), storage });
  assert.deepEqual([ra.version, ra.source], [3, 'published']);
  const rb = await resolveInteraction({ env: e, identity: who(B), storage: store() });
  assert.deepEqual([rb.version, rb.source], [0, 'published']);
  assert.ok(!JSON.stringify(rb.data).includes('Only tenant A'));
  assert.deepEqual(e.calls.map(c => [c.name, c.tenant]), [['tenant:' + A, A], ['tenant:' + B, B]]);
  // The same Durable Object storage, now serving tenant B while its library is down: A's copy is not B's.
  const down2 = env({ ['tenant:' + B]: down }, { LIBRARY_ROUTING: 'tenant', ATLAS_TENANT_ISOLATION: 'on' });
  const stray = await resolveInteraction({ env: down2, identity: who(B), storage });
  assert.deepEqual([stray.version, stray.source], [0, 'v0']);
  // A browser-supplied tenant never matters: only the identity the Worker verified is used, and a missing one is refused (falls to v0).
  const none = await resolveInteraction({ env: e, identity: who(''), storage: store() });
  assert.equal(none.source, 'v0');
});

test('under global routing every tenant reads the one global object (the active pointer and versions are global; only drafts carry a tenant)', async () => {
  const v1 = await published(1, c => { c.persona.challenge = 'Global.'; });
  const e = env({ global: ok(v1) });
  const ra = await resolveInteraction({ env: e, identity: who(A), storage: store() }), rb = await resolveInteraction({ env: e, identity: who(B), storage: store() });
  assert.deepEqual([ra.version, rb.version], [1, 1]);
  assert.deepEqual(e.calls.map(c => c.name), ['global', 'global']);
});

test('the metric line is numbers and enums only: version, hash8, source, ms', async () => {
  const v1 = await published(1, c => { c.persona.challenge = 'M.'; });
  const r = await resolveInteraction({ env: env({ global: ok(v1) }), identity: who(A), storage: store() });
  const m = interactionMetric(r);
  assert.deepEqual(Object.keys(m).sort(), ['hash8', 'ms', 'source', 'version']);
  assert.deepEqual([m.version, m.hash8, m.source], [1, v1.hash.slice(0, 8), 'published']);
  assert.match(JSON.stringify(m), /^\{"version":1,"hash8":"[0-9a-f]{8}","source":"published","ms":\d+\}$/);
  assert.ok(!JSON.stringify(m).includes(A));
});

test('review 4 (ATL-73): a stored published version carrying turnEngine flux-en still resolves for a consultant (not v0); the engine is ignored by the session, not refused here', async () => {
  const v3 = await published(3, c => { c.turnEngine = 'flux-en'; c.persona.challenge = 'Push gently, once.'; });
  const r = await resolveInteraction({ env: env({ global: ok(v3) }), identity: who(A), storage: store() });
  assert.deepEqual([r.version, r.hash, r.source], [3, v3.hash, 'published']);
  assert.equal(r.data.persona.challenge, 'Push gently, once.');
});
