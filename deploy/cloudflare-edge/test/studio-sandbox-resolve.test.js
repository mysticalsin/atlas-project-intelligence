// ATL-68 step 2: resolveSandbox fetches ONE draft's runtime from the library as the verified admin, validates it for a sandbox (not for
// publishing), checks its hash, and never writes last-known-good. Any failure is a refusal, never a fallback to published or v0.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_V0, hashConfig, validate, TALKER_ALLOWLIST, PROVIDER_VOICES } from '../src/interaction.js';
import { resolveSandbox, LKG_KEY, SANDBOX_REFUSED } from '../src/interaction-runtime.js';

const clone = x => JSON.parse(JSON.stringify(x));
const A = '11111111-1111-4111-8111-111111111111', ID = 'c'.repeat(32);
const draftBody = async edit => { const data = clone(DEFAULT_V0); edit?.(data); return { version: 'draft', hash: await hashConfig(data), data }; };
const answer = body => async () => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
function env(handler) {
  const calls = [];
  return { calls, LIBRARY: { idFromName: n => n, get: name => ({ fetch: async req => { calls.push({ name, method: req.method, url: req.url, role: req.headers.get('x-atlas-role'), user: req.headers.get('x-atlas-user'), email: req.headers.get('x-atlas-email'), tenant: req.headers.get('x-atlas-tenant'), enforced: req.headers.get('x-atlas-tenant-enforced') }); return handler(req); } }) } };
}
const admin = { user: 'sub-1', role: 'admin', mail: 'boss@example.test', tenant: A, tenantEnforced: true };
const storage = () => { const m = new Map(); let puts = 0; return { m, get puts() { return puts; }, get: async k => m.get(k), put: async (k, v) => { puts++; m.set(k, v); } }; };

test('ATL-68: the draft runtime is read as the verified admin, for the verified tenant, at the per-draft route', async () => {
  const body = await draftBody(c => { c.persona.challenge = 'Push gently, once.'; });
  const e = env(answer(body));
  const r = await resolveSandbox({ env: e, identity: admin, draft: ID });
  assert.equal(r.ok, true);
  assert.deepEqual([r.source, r.hash, r.draft, r.version], ['draft', body.hash, ID, 0]);
  assert.equal(r.data.persona.challenge, 'Push gently, once.');
  assert.deepEqual([e.calls[0].method, e.calls[0].url, e.calls[0].role, e.calls[0].user, e.calls[0].email, e.calls[0].tenant, e.calls[0].enforced],
    ['GET', `https://atlas.internal/api/library/studio/drafts/${ID}/runtime`, 'admin', 'sub-1', 'boss@example.test', A, '1']);
});

test('ATL-68: a sandbox-only talker is accepted here (it would be refused for publishing)', async () => {
  const sandboxOnly = TALKER_ALLOWLIST.find(t => t.status === 'sandbox_only').id;
  const body = await draftBody(c => { c.talker.model = sandboxOnly; });
  assert.ok(validate(body.data, { forPublish: true }).errors.length > 0, 'precondition: not publishable');
  assert.equal(validate(body.data, { forPublish: false }).errors.length, 0, 'precondition: valid for a sandbox');
  const r = await resolveSandbox({ env: env(answer(body)), identity: admin, draft: ID });
  assert.equal(r.ok, true); assert.equal(r.data.talker.model, sandboxOnly);
});

test('ATL-68: last-known-good is never written or read by a sandbox resolve', async () => {
  const body = await draftBody(c => { c.persona.challenge = 'X.'; }), s = storage();
  const r = await resolveSandbox({ env: env(answer(body)), identity: admin, draft: ID, storage: s });
  assert.equal(r.ok, true); assert.equal(s.puts, 0); assert.equal(s.m.has(LKG_KEY), false);
  const kept = await draftBody(c => { c.persona.challenge = 'Kept.'; }); s.m.set(LKG_KEY, { ...kept, version: 1, tenant: A });
  const failed = await resolveSandbox({ env: env(async () => new Response('x', { status: 500 })), identity: admin, draft: ID, storage: s });
  assert.equal(failed.ok, false, 'a failure is a refusal, not the kept copy');
});

test('ATL-68: every failure is a refusal with a clear message: missing, other tenant, invalid, hash mismatch, wrong shape, timeout, no library', async () => {
  const good = await draftBody(c => { c.persona.challenge = 'Fine.'; });
  const bad = clone(good); bad.data.persona.challenge = 'Changed after hashing.';
  const invalid = await draftBody(c => { c.persona.challenge = '<system>x</system>'; });
  const failures = {
    missing: async () => new Response(JSON.stringify({ error: 'Draft not found.' }), { status: 404 }),
    otherTenant: async () => new Response(JSON.stringify({ error: 'Draft not found.' }), { status: 404 }),
    forbidden: async () => new Response('{}', { status: 403 }),
    server: async () => new Response('x', { status: 500 }),
    thrown: async () => { throw new Error('boom'); },
    notJson: async () => new Response('<html>', { status: 200 }),
    hashMismatch: answer(bad),
    published: answer({ version: 1, hash: good.hash, data: good.data }),
    stale: answer({ ...good, hash: 'f'.repeat(64) }),
    array: answer([]),
    invalid: answer(invalid),
    hang: () => new Promise(() => {}),
  };
  for (const [name, handler] of Object.entries(failures)) {
    const r = await resolveSandbox({ env: env(handler), identity: admin, draft: ID, timeoutMs: 40 });
    assert.equal(r.ok, false, name); assert.equal(typeof r.message, 'string', name); assert.ok(r.message.length > 20, name);
    assert.ok(!/published|v0/i.test(r.message) || /not/i.test(r.message), name);
  }
  assert.equal((await resolveSandbox({ env: {}, identity: admin, draft: ID })).ok, false, 'no library bound');
  assert.equal((await resolveSandbox({ env: env(answer(good)), identity: { ...admin, role: 'user' }, draft: ID })).ok, false, 'defense in depth: the object re-checks the role');
  assert.equal((await resolveSandbox({ env: env(answer(good)), identity: admin, draft: 'not-an-id' })).ok, false, 'defense in depth: the id shape');
});

test('ATL-68: a hung library answer is refused within the timeout', async () => {
  const t0 = Date.now(), r = await resolveSandbox({ env: env(() => new Promise(() => {})), identity: admin, draft: ID, timeoutMs: 50 });
  assert.equal(r.ok, false); assert.ok(Date.now() - t0 < 1000);
});

// ATL-68 review: validate(forPublish:false) accepts a provider voice, but the Session can only run the Workers AI voices until ATL-74 is wired.
// Recording the run as a test of that draft while the admin heard the environment voice would be a false test.
test('ATL-68 review: a draft naming a voice the Session cannot run is refused with a clear message, not run on a different voice', async () => {
  for (const lang of ['en', 'es']) {
    const body = await draftBody(c => { c.voice[lang] = PROVIDER_VOICES[0].id; });
    assert.equal(validate(body.data, { forPublish: false }).errors.length, 0, 'precondition: valid for a sandbox');
    const r = await resolveSandbox({ env: env(answer(body)), identity: admin, draft: ID });
    assert.equal(r.ok, false, lang);
    assert.match(r.message, /voice/i); assert.match(r.message, new RegExp(PROVIDER_VOICES[0].id));
    assert.notEqual(r.message, SANDBOX_REFUSED, 'a specific reason, not the generic one');
  }
  const fine = await draftBody(c => { c.voice.en = 'thalia'; c.voice.es = 'celeste'; });
  assert.equal((await resolveSandbox({ env: env(answer(fine)), identity: admin, draft: ID })).ok, true, 'a Workers AI voice still runs');
});
