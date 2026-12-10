// ATL-124a: GET /api/v1/stories, GET /api/v1/stories/{id}, POST /api/v1/match, GET /api/v1/openapi.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleApiV1 } from '../src/api-v1.js';
import { makeVerifier, delegated, appToken, limiter, seededLibrary, asUser, req, ENV, ORIGIN, TID, OID, APP_CLIENT, NOW } from './api-helpers.js';

const lib = await seededLibrary();
const run = (r, over = {}) => handleApiV1(r, { verifier: makeVerifier(), env: ENV, lib, rateLimit: limiter(), now: () => NOW, ...over });
const WWW = `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`;
const ids = body => body.items.map(i => i.id).sort();

test('paths outside /api/v1 are not handled (null) so the Worker can route on', async () => {
  assert.equal(await run(req('/api/library/list')), null);
  assert.equal(await run(req('/mcp')), null);
});

test('app-only caller lists published stories of its own tenant only, nothing else', async () => {
  const res = await run(req('/api/v1/stories', { token: await appToken() }));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^application\/json/);
  const body = await res.json();
  assert.deepEqual(ids(body), ['pub1', 'pub2']);
  assert.deepEqual(ids(body), ids(lib.list(asUser('user', TID, 'app:' + APP_CLIENT))), 'exactly what a plain signed-in user sees');
  assert.ok(!JSON.stringify(body).includes('Gamma draft'), 'draft title absent');
  assert.ok(!JSON.stringify(body).includes('Delta other tenant'), 'other tenant absent');
});

test('delegated reviewer sees what a reviewer sees (the draft too), delegated user does not', async () => {
  const rev = await (await run(req('/api/v1/stories', { token: await delegated({ roles: ['ATLAS.Reviewer'] }) }))).json();
  assert.deepEqual(ids(rev), ids(lib.list(asUser('reviewer', TID, `${TID}:${OID}`))));
  assert.ok(ids(rev).includes('draft1'));
  assert.ok(!ids(rev).includes('other1'));
  const usr = await (await run(req('/api/v1/stories', { token: await delegated() }))).json();
  assert.ok(!ids(usr).includes('draft1'));
});

test('q and limit and cursor are passed to the library; limit pages', async () => {
  const tok = await appToken();
  const q = await (await run(req('/api/v1/stories?q=fraud', { token: tok }))).json();
  assert.deepEqual(ids(q), ['pub2']);
  const p1 = await (await run(req('/api/v1/stories?limit=1', { token: tok }))).json();
  assert.equal(p1.items.length, 1); assert.ok(p1.nextCursor);
  const p2 = await (await run(req('/api/v1/stories?limit=1&cursor=' + encodeURIComponent(p1.nextCursor), { token: tok }))).json();
  assert.equal(p2.items.length, 1); assert.notEqual(p2.items[0].id, p1.items[0].id);
});

test('story by id: app caller gets a published story, 404 for a draft and for another tenant, identical to a missing id', async () => {
  const tok = await appToken();
  const ok = await run(req('/api/v1/stories/pub1', { token: tok }));
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).id, 'pub1');
  const want = lib.get(asUser('user', TID, 'app:' + APP_CLIENT), 'pub1');
  assert.deepEqual(await (await run(req('/api/v1/stories/pub1', { token: tok }))).json(), JSON.parse(JSON.stringify(want)), 'Library output, no extra fields');
  const draft = await run(req('/api/v1/stories/draft1', { token: tok })), other = await run(req('/api/v1/stories/other1', { token: tok })), none = await run(req('/api/v1/stories/nope', { token: tok }));
  assert.deepEqual([draft.status, other.status, none.status], [404, 404, 404]);
  const bodies = [await draft.text(), await other.text(), await none.text()];
  assert.equal(new Set(bodies).size, 1, 'no existence oracle: same body');
  assert.equal((await run(req('/api/v1/stories/draft1', { token: await delegated({ roles: ['ATLAS.Reviewer'] }) }))).status, 200);
});

test('401: no token, wrong scheme, bad token; every 401 carries WWW-Authenticate with resource_metadata', async () => {
  for (const r of [req('/api/v1/stories'), req('/api/v1/stories', { headers: { authorization: 'Basic abc' } }), req('/api/v1/stories', { token: 'not.a.jwt' }), req('/api/v1/stories', { token: (await appToken()).slice(0, -4) + 'AAAA' }), req('/api/v1/match', { method: 'POST', body: { brief: 'x'.repeat(20) } })]) {
    const res = await run(r);
    assert.equal(res.status, 401);
    assert.ok(res.headers.get('www-authenticate').startsWith(WWW));
    assert.deepEqual(Object.keys(await res.json()), ['error']);
  }
  assert.equal((await run(req('/api/v1/stories'))).headers.get('www-authenticate'), WWW, 'no token: exactly the resource_metadata challenge');
  assert.match((await run(req('/api/v1/stories', { token: 'not.a.jwt' }))).headers.get('www-authenticate'), /error="invalid_token"/);
});

test('a cookie is never an identity: cookie-only request is 401 and no Set-Cookie is ever sent', async () => {
  const res = await run(req('/api/v1/stories', { headers: { cookie: '__Host-atlas_session=abc; CF_Authorization=zzz' } }));
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('set-cookie'), null);
  const ok = await run(req('/api/v1/stories', { token: await appToken(), headers: { cookie: 'a=b' } }));
  assert.equal(ok.headers.get('set-cookie'), null);
});

test('403: delegated token without the scope, app token without the role, tenant not allowed', async () => {
  const noScope = await run(req('/api/v1/stories', { token: await delegated({ scp: 'Other' }) }));
  assert.equal(noScope.status, 403);
  assert.deepEqual(await noScope.json(), { error: 'insufficient_scope' });
  assert.match(noScope.headers.get('www-authenticate'), /error="insufficient_scope"/);
  const noRole = await run(req('/api/v1/stories', { token: await appToken({ roles: [] }) }));
  assert.equal(noRole.status, 403);
  assert.deepEqual(await noRole.json(), { error: 'missing_role' });
  const tenant = await run(req('/api/v1/stories', { token: await delegated() }), { env: { ...ENV, ENTRA_TENANTS: '22222222-2222-4222-8222-222222222222' }, verifier: makeVerifier() });
  assert.equal(tenant.status, 403);
  assert.deepEqual(await tenant.json(), { error: 'tenant_not_allowed' });
});

test('per-caller rate limit: 120 per hour keyed tid:oid or app:tid:azp, then 429 with Retry-After', async () => {
  const rl = limiter();
  const tok = await appToken(), other = await delegated();
  for (let i = 0; i < 120; i++) assert.equal((await run(req('/api/v1/stories/pub1', { token: tok }), { rateLimit: rl })).status, 200, 'call ' + i);
  const over = await run(req('/api/v1/stories/pub1', { token: tok }), { rateLimit: rl });
  assert.equal(over.status, 429);
  assert.ok(Number(over.headers.get('retry-after')) >= 1);
  assert.equal((await run(req('/api/v1/stories/pub1', { token: other }), { rateLimit: rl })).status, 200, 'another caller has its own budget');
  assert.deepEqual([...new Set(rl.calls.map(c => c.key))].sort(), [`${TID}:${OID}`, `app:${TID}:${APP_CLIENT}`].sort()); // review L7
  assert.ok(rl.calls.every(c => c.max === 120 && c.windowMs === 36e5));
});

test('match has its own tighter 30 per hour bucket on top of the 120', async () => {
  const rl = limiter(), tok = await appToken();
  for (let i = 0; i < 30; i++) assert.equal((await run(req('/api/v1/match', { method: 'POST', token: tok, body: { brief: 'Insurance claims triage for a regional insurer' } }), { rateLimit: rl })).status, 200);
  assert.equal((await run(req('/api/v1/match', { method: 'POST', token: tok, body: { brief: 'Insurance claims triage for a regional insurer' } }), { rateLimit: rl })).status, 429);
  assert.equal((await run(req('/api/v1/stories', { token: tok }), { rateLimit: rl })).status, 200, 'reads are unaffected');
});

test('a failing limiter refuses the request (fail closed), it does not run it', async () => {
  const res = await run(req('/api/v1/stories', { token: await appToken() }), { rateLimit: async () => { throw new Error('secret-detail'); } });
  assert.equal(res.status, 503);
  assert.ok(!(await res.text()).includes('secret-detail'));
});

test('match: returns Library.recommend output for the caller; brief bounded to 1200 (what the library keeps); JSON only', async () => {
  const tok = await appToken();
  const res = await run(req('/api/v1/match', { method: 'POST', token: tok, body: { brief: 'Insurance claims triage for a regional insurer' } }));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(Array.isArray(body.results));
  assert.ok(body.results.every(r => ['pub1', 'pub2'].includes(r.id)), 'published, own tenant only');
  assert.equal((await run(req('/api/v1/match', { method: 'POST', token: tok, body: { brief: 'x'.repeat(1201) } }))).status, 400);
  assert.equal((await run(req('/api/v1/match', { method: 'POST', token: tok, body: { brief: 'x'.repeat(1200) } }))).status, 200);
  assert.equal((await run(req('/api/v1/match', { method: 'POST', token: tok, body: { brief: 5 } }))).status, 400);
  assert.equal((await run(req('/api/v1/match', { method: 'POST', token: tok, body: {} }))).status, 400);
  assert.equal((await run(req('/api/v1/match', { method: 'POST', token: tok, body: '{bad' }))).status, 400);
  assert.equal((await run(req('/api/v1/match', { method: 'POST', token: tok, body: 'brief=x', headers: { 'content-type': 'text/plain' } }))).status, 415);
  assert.equal((await run(req('/api/v1/match', { method: 'POST', token: tok, body: { brief: 'short' } }))).status, 400, 'library minimum surfaces as 400');
});

test('method and path handling: 405 with Allow, unknown path 404, CORS closed on every answer', async () => {
  const tok = await appToken();
  const post = await run(req('/api/v1/stories', { method: 'POST', token: tok, body: {} }));
  assert.equal(post.status, 405); assert.equal(post.headers.get('allow'), 'GET');
  assert.equal((await run(req('/api/v1/match', { token: tok }))).status, 405);
  assert.equal((await run(req('/api/v1/nothing', { token: tok }))).status, 404);
  const opt = await run(req('/api/v1/stories', { method: 'OPTIONS', headers: { origin: 'https://evil.test', 'access-control-request-method': 'GET' } }));
  assert.ok([204, 401, 405].includes(opt.status));
  for (const r of [opt, post, await run(req('/api/v1/stories', { token: tok, headers: { origin: 'https://evil.test' } })), await run(req('/api/v1/openapi.json', { headers: { origin: 'https://evil.test' } })), await run(req('/api/v1/stories'))]) {
    assert.equal(r.headers.get('access-control-allow-origin'), null);
    assert.equal(r.headers.get('access-control-allow-credentials'), null);
    assert.match(r.headers.get('content-type') || 'application/json', /json/);
  }
});

test('library errors map to their status with a short message; unexpected ones are a generic 500 with no detail', async () => {
  const boom = { list() { throw new Error('SQLITE /secret/path token=abc'); }, get() { throw Object.assign(new Error('Reference not found.'), { status: 404 }); } };
  const res = await run(req('/api/v1/stories', { token: await appToken() }), { lib: boom });
  assert.equal(res.status, 500);
  const text = await res.text();
  assert.ok(!/SQLITE|secret|token=abc|at /.test(text));
});

test('openapi.json needs no auth, is OpenAPI 3.1, lists the three operations, has templated Entra oauth2 and no tenant id', async () => {
  const res = await run(req('/api/v1/openapi.json'));
  assert.equal(res.status, 200);
  const doc = JSON.parse(await res.text());
  assert.equal(doc.openapi, '3.1.0');
  assert.deepEqual(Object.keys(doc.paths).sort(), ['/api/v1/match', '/api/v1/openapi.json', '/api/v1/stories', '/api/v1/stories/{id}']);
  assert.ok(doc.paths['/api/v1/stories'].get && doc.paths['/api/v1/stories/{id}'].get && doc.paths['/api/v1/match'].post);
  const ops = Object.values(doc.paths).flatMap(p => Object.values(p)).map(o => o.operationId).sort();
  assert.deepEqual(ops, ['getOpenApi', 'getStory', 'listStories', 'matchBrief']);
  const s = doc.components.securitySchemes.entra;
  assert.equal(s.type, 'oauth2');
  assert.match(s.flows.authorizationCode.authorizationUrl, /^https:\/\/login\.microsoftonline\.com\/\{tenant\}\/oauth2\/v2\.0\/authorize$/);
  assert.match(s.flows.authorizationCode.tokenUrl, /\{tenant\}\/oauth2\/v2\.0\/token$/);
  assert.ok(doc.paths['/api/v1/stories'].get.security[0].entra);
  assert.deepEqual(doc.paths['/api/v1/openapi.json'].get.security, []);
  const raw = JSON.stringify(doc);
  assert.ok(!raw.includes(TID) && !raw.includes('11111111-1111'), 'no tenant id baked in');
  assert.equal(doc.servers[0].url, ORIGIN);
});
