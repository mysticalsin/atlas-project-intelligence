// ATL-124 wiring: /api/v1/*, /mcp and /.well-known/oauth-protected-resource through the full Worker `handle`, against a fake LIBRARY
// namespace that answers through the real library routes (so access rules are the real ones). Fake JWKS, generated keys, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { KEY as APIKEY, delegated, appToken, APP_CLIENT } from './api-helpers.js';
import {
  TID, TID2, OID, CLIENT, NOW, ORIGIN, ID, directEnv, network, mkDeps, run, get, post, setCookies, sessionCookie, allowLimit, tightLimit, hexLibrary, libraryNamespace,
} from './wire-helpers.js';
import { SECRET } from './wire-helpers.js';

const lib = await hexLibrary();
const deps = () => mkDeps(network({ keys: [APIKEY] }));
const envFor = (over = {}) => { const env = directEnv({ IDENTITY_SOURCE: 'entra', ENTRA_CLIENT_SECRET: undefined, SESSION_SECRET: undefined, ...over }); env.LIBRARY = over.LIBRARY || libraryNamespace(lib, env); return env; };
const api = (path, token, init = {}) => new Request(ORIGIN + path, { ...init, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(init.headers || {}) } });
const rpc = (token, method, params, id = 1) => new Request(ORIGIN + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
const ids = body => body.items.map(i => i.id).sort();
const ROLES = { ATLAS_ADMIN_ROLES: 'ATLAS.Admin', ATLAS_REVIEWER_ROLES: 'ATLAS.Reviewer', ATLAS_PRESALES_ROLES: 'ATLAS.Presales' };

test('app-only caller sees published stories of its own tenant only; draft and other-tenant stories are 404', async () => {
  const env = envFor(), tok = await appToken();
  const res = await run(api('/api/v1/stories', tok), env, deps());
  assert.equal(res.status, 200);
  assert.deepEqual(ids(await res.json()), [ID.pub1, ID.pub2].sort());
  assert.equal((await run(api('/api/v1/stories/' + ID.pub1, tok), env, deps())).status, 200);
  for (const hidden of [ID.draft1, ID.other1, 'f'.repeat(32)]) {
    const r = await run(api('/api/v1/stories/' + hidden, tok), env, deps());
    assert.equal(r.status, 404, hidden); assert.deepEqual(await r.json(), { error: 'not_found' });
  }
});

test('delegated reviewer sees the draft of its tenant but never another tenant\'s story', async () => {
  const env = envFor(ROLES), tok = await delegated({ roles: ['ATLAS.Reviewer'] });
  const list = ids(await (await run(api('/api/v1/stories', tok), env, deps())).json());
  assert.ok(list.includes(ID.draft1) && !list.includes(ID.other1));
  assert.equal((await run(api('/api/v1/stories/' + ID.other1, tok), env, deps())).status, 404);
});

test('forward headers for a delegated reviewer equal the ones the page sends for the same person', async () => {
  const roles = ['ATLAS.Reviewer'], tok = await delegated({ roles });
  const pageEnv = directEnv(); pageEnv.LIBRARY = libraryNamespace(lib, pageEnv);
  await run(get('/api/library', { cookie: await sessionCookie({ roles }) }), pageEnv, deps());
  const apiEnv = envFor({ IDENTITY_SOURCE: 'entra-direct', ENTRA_CLIENT_SECRET: CLIENT_SECRET_FOR_TEST, SESSION_SECRET: SECRET });
  await run(api('/api/v1/stories', tok), apiEnv, deps());
  const pick = h => ({ user: h['x-atlas-user'], role: h['x-atlas-role'], email: h['x-atlas-email'], tenant: h['x-atlas-tenant'], enforced: h['x-atlas-tenant-enforced'], idp: h['x-atlas-idp'] });
  const page = pick(pageEnv.LIBRARY.requests[0].headers), viaApi = pick(apiEnv.LIBRARY.requests[0].headers);
  assert.deepEqual(viaApi, page);
  assert.deepEqual(page, { user: `${TID}:${OID}`, role: 'reviewer', email: 'ada@example.com', tenant: TID, enforced: '1', idp: Buffer.from(JSON.stringify({ name: 'Ada Lovelace' })).toString('base64url') });
});
const CLIENT_SECRET_FOR_TEST = 'test-client-secret-not-real';

test('app-only caller forwards as a plain user of the verified tenant, never an admin, whatever roles the token carries', async () => {
  const env = envFor(ROLES);
  await run(api('/api/v1/stories', await appToken({ roles: ['ATLAS.Api.Read', 'ATLAS.Admin', 'ATLAS.Reviewer'] })), env, deps());
  const h = env.LIBRARY.requests[0].headers;
  assert.deepEqual([h['x-atlas-user'], h['x-atlas-role'], h['x-atlas-email'], h['x-atlas-tenant'], h['x-atlas-tenant-enforced'], h['x-atlas-idp']], ['app:' + APP_CLIENT, 'user', '', TID, '1', 'e30']);
});

test('the tenant comes only from the verified tid: a header or query naming another tenant changes nothing', async () => {
  const env = envFor(), tok = await appToken();
  await run(api('/api/v1/stories?tenant=' + TID2, tok, { headers: { 'x-atlas-tenant': TID2, 'x-atlas-user': 'admin', 'x-atlas-role': 'admin' } }), env, deps());
  const r = env.LIBRARY.requests[0];
  assert.equal(r.headers['x-atlas-tenant'], TID); assert.equal(r.headers['x-atlas-role'], 'user'); assert.equal(r.headers['x-atlas-user'], 'app:' + APP_CLIENT);
  assert.ok(!r.url.includes('tenant='), 'only q, limit and cursor reach the library');
  const other = await appToken({ tid: TID2, iss: `https://login.microsoftonline.com/${TID2}/v2.0` });
  const refused = await run(api('/api/v1/stories', other), env, deps());
  assert.ok([401, 403].includes(refused.status)); assert.equal(env.LIBRARY.requests.length, 1, 'a tenant not on the list never reaches the library');
});

test('LIBRARY_ROUTING=tenant sends the call to the tenant object of the verified tid', async () => {
  const env = envFor({ LIBRARY_ROUTING: 'tenant' });
  assert.equal((await run(api('/api/v1/stories', await appToken()), env, deps())).status, 200);
  assert.deepEqual(env.LIBRARY.names, ['tenant:' + TID]);
});

test('query, limit and cursor are passed through; ids that could reach another library route never leave the Worker', async () => {
  const env = envFor(), tok = await appToken();
  await run(api('/api/v1/stories?q=fraud&limit=1&cursor=abc&x=1', tok), env, deps());
  const u = new URL(env.LIBRARY.requests[0].url);
  assert.equal(u.pathname, '/api/library'); assert.equal(u.searchParams.get('q'), 'fraud'); assert.equal(u.searchParams.get('limit'), '1'); assert.equal(u.searchParams.get('cursor'), 'abc'); assert.equal(u.searchParams.has('x'), false);
  const before = env.LIBRARY.requests.length;
  for (const id of ['export', 'analytics', 'admin', 'privacy', 'recommend', '..', '%2e%2e', 'a%2Fb', 'invitations', 'studio', ID.pub1.slice(0, 31), ID.pub1 + 'a']) {
    const r = await run(api('/api/v1/stories/' + id, tok), env, deps());
    assert.equal(r.status, 404, id);
  }
  const mcp = await (await run(rpc(tok, 'tools/call', { name: 'get_story', arguments: { id: 'export' } }), env, deps())).json();
  assert.equal(mcp.result.isError, true); assert.equal(mcp.result.structuredContent.error, 'not_found');
  assert.equal(env.LIBRARY.requests.length, before, 'none of them was forwarded to the library');
});

test('match forwards the page\'s recommend body {query} to the library', async () => {
  const env = envFor(), tok = await appToken();
  const res = await run(api('/api/v1/match', tok, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ brief: 'An insurer with manual claims routing and a long queue' }) }), env, deps());
  assert.equal(res.status, 200);
  const r = env.LIBRARY.requests.at(-1);
  assert.equal(r.method, 'POST'); assert.equal(new URL(r.url).pathname, '/api/library/recommend');
  assert.deepEqual(JSON.parse(r.body), { query: 'An insurer with manual claims routing and a long queue' });
});

test('MCP: tools/list, search_stories, get_story and match_customer_brief work through the Worker', async () => {
  const env = envFor(), tok = await appToken();
  const tools = await (await run(rpc(tok, 'tools/list', {}), env, deps())).json();
  assert.deepEqual(tools.result.tools.map(t => t.name).sort(), ['get_story', 'match_customer_brief', 'search_stories']);
  const found = await (await run(rpc(tok, 'tools/call', { name: 'search_stories', arguments: { query: 'claims' } }), env, deps())).json();
  assert.ok(found.result.structuredContent.items.some(i => i.id === ID.pub1));
  const one = await (await run(rpc(tok, 'tools/call', { name: 'get_story', arguments: { id: ID.pub1 } }), env, deps())).json();
  assert.equal(one.result.structuredContent.id, ID.pub1);
  const hidden = await (await run(rpc(tok, 'tools/call', { name: 'get_story', arguments: { id: ID.draft1 } }), env, deps())).json();
  assert.equal(hidden.result.isError, true); assert.equal(hidden.result.structuredContent.error, 'not_found');
  const match = await (await run(rpc(tok, 'tools/call', { name: 'match_customer_brief', arguments: { brief: 'An insurer with manual claims routing' } }), env, deps())).json();
  assert.ok(match.result && !match.error);
});

test('cookies are never honoured: a session cookie alone is 401 on /api/v1 and /mcp, and no cookie or CORS header is ever set', async () => {
  const env = directEnv(); env.LIBRARY = libraryNamespace(lib, env);
  const cookie = await sessionCookie({ roles: ['ATLAS.Reviewer'] });
  const calls = [new Request(ORIGIN + '/api/v1/stories', { headers: { cookie } }), new Request(ORIGIN + '/mcp', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' }),
    new Request(ORIGIN + '/api/v1/match', { method: 'POST', headers: { cookie, 'content-type': 'application/json', origin: ORIGIN, 'x-atlas-csrf': 'x' }, body: '{"brief":"abcdefghij"}' })];
  for (const request of calls) {
    const res = await run(request, env, deps());
    assert.equal(res.status, 401, request.url);
    assert.match(res.headers.get('www-authenticate'), /^Bearer resource_metadata="https:\/\/atlas\.example\.test\/\.well-known\/oauth-protected-resource"/);
    assert.equal(setCookies(res).length, 0);
    assert.ok([...res.headers.keys()].every(k => !k.startsWith('access-control-')));
  }
  assert.equal(env.LIBRARY.requests.length, 0);
});

test('a bearer token does not open the signed-in page or the cookie-protected API', async () => {
  const env = envFor(), tok = await delegated({ roles: ['ATLAS.Reviewer'] });
  assert.equal((await run(api('/api/bootstrap', tok), env, deps())).status, 401);
  assert.equal((await run(api('/api/library', tok), env, deps())).status, 401);
});

test('metadata endpoint serves the RFC 9728 document; no CORS', async () => {
  const res = await run(get('/.well-known/oauth-protected-resource'), envFor(), deps());
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.resource, ORIGIN); assert.deepEqual(body.authorization_servers, [`https://login.microsoftonline.com/${TID}/v2.0`]);
  assert.ok([...res.headers.keys()].every(k => !k.startsWith('access-control-')));
});

test('not configured: 503 {error:not_configured, needs:[names]} on all three route families, in every identity mode', async () => {
  for (const source of [undefined, 'entra', 'entra-direct']) {
    const base = { IDENTITY_SOURCE: source };
    for (const [over, needs] of [[{ ENTRA_TENANTS: undefined }, ['ENTRA_TENANTS']], [{ ENTRA_CLIENT_ID: undefined }, ['ATLAS_API_AUDIENCE']], [{ ENTRA_TENANTS: undefined, ENTRA_CLIENT_ID: undefined }, ['ENTRA_TENANTS', 'ATLAS_API_AUDIENCE']]]) {
      const env = envFor({ ...base, ...over, ...(source === 'entra-direct' ? { ENTRA_CLIENT_SECRET: CLIENT_SECRET_FOR_TEST, SESSION_SECRET: SECRET } : {}) });
      if (source === undefined) delete env.IDENTITY_SOURCE;
      for (const request of [get('/.well-known/oauth-protected-resource'), api('/api/v1/stories', 'x.y.z'), rpc('x.y.z', 'ping', {})]) {
        const res = await run(request, env, deps());
        assert.equal(res.status, 503, `${source} ${request.url}`);
        assert.deepEqual(await res.json(), { error: 'not_configured', needs: source === undefined ? ['IDENTITY_SOURCE', ...needs] : needs }); // review L3
      }
    }
  }
  const audienceOnly = envFor({ ENTRA_CLIENT_ID: undefined, ATLAS_API_AUDIENCE: CLIENT });
  assert.equal((await run(api('/api/v1/stories', await appToken()), audienceOnly, deps())).status, 200, 'ATLAS_API_AUDIENCE alone is enough');
});

// Review L3: outside an Entra identity mode the API would key people on an email claim, so it is not configured there.
test('the bearer routes refuse in default (Access) mode: 503 needs IDENTITY_SOURCE, library never reached', async () => {
  const env = envFor(); delete env.IDENTITY_SOURCE; env.ACCESS_AUD = 'aud'; env.ACCESS_TEAM_DOMAIN = 'team.cloudflareaccess.com';
  const res = await run(api('/api/v1/stories', await appToken()), env, deps());
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: 'not_configured', needs: ['IDENTITY_SOURCE'] });
  assert.equal(env.LIBRARY.requests.length, 0);
});

test('rate limit: a caller over budget gets 429 with Retry-After; a limiter that fails refuses the request (503) and the library is not opened', async () => {
  const env = envFor({ INTERVIEW: tightLimit(2) }), tok = await appToken();
  assert.equal((await run(api('/api/v1/stories', tok), env, deps())).status, 200);
  assert.equal((await run(api('/api/v1/stories', tok), env, deps())).status, 200);
  const limited = await run(api('/api/v1/stories', tok), env, deps());
  assert.equal(limited.status, 429); assert.equal(limited.headers.get('retry-after'), '42');
  const mcp = await run(rpc(tok, 'tools/call', { name: 'search_stories', arguments: { query: 'x' } }), env, deps());
  assert.equal(mcp.status, 429);
  assert.equal(env.LIBRARY.requests.length, 2);

  const noDo = envFor({ INTERVIEW: undefined });
  const down = await run(api('/api/v1/stories', await appToken()), noDo, deps());
  assert.equal(down.status, 503); assert.equal(noDo.LIBRARY.requests.length, 0);
  const broken = envFor({ INTERVIEW: { idFromName: n => n, get: () => ({ fetch: async () => { throw new Error('boom'); } }) } });
  assert.equal((await run(api('/api/v1/stories', await appToken()), broken, deps())).status, 503); assert.equal(broken.LIBRARY.requests.length, 0);
  const sick = envFor({ INTERVIEW: { idFromName: n => n, get: () => ({ fetch: async () => new Response('x', { status: 500 }) }) } });
  assert.equal((await run(api('/api/v1/stories', await appToken()), sick, deps())).status, 503);
});

test('the limiter is keyed on the caller (not the tenant object) with the documented buckets', async () => {
  const limit = allowLimit(), env = envFor({ INTERVIEW: limit });
  await run(api('/api/v1/match', await delegated(), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"brief":"abcdefghij"}' }), env, deps());
  const buckets = limit.calls.map(c => c.body.checks[0].bucket);
  assert.deepEqual(buckets, ['api-v1', 'api-match']);
  assert.ok(limit.calls.every(c => c.name === `api-limit:${TID}:${OID}`), JSON.stringify(limit.calls.map(c => c.name)));
});

test('an operator-blocked subject is refused on the bearer path too', async () => {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('synthetic-log-salt'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const subj = Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${TID}:${OID}`))).toString('hex').slice(0, 32);
  const env = envFor({ ATLAS_BLOCKED_SUBS: subj });
  const res = await run(api('/api/v1/stories', await delegated()), env, deps());
  assert.equal(res.status, 403); assert.equal(env.LIBRARY.requests.length, 0);
  assert.equal((await run(api('/api/v1/stories', await appToken()), env, deps())).status, 200, 'another caller is not affected');
});

test('invalid, expired and wrong-audience tokens are 401 and never reach the library', async () => {
  const env = envFor();
  for (const tok of ['not.a.jwt', await appToken({ aud: 'someone-else' }), await appToken({ exp: NOW / 1000 - 3600 }), (await appToken()).slice(0, -5) + 'AAAAA']) {
    const res = await run(api('/api/v1/stories', tok), env, deps());
    assert.equal(res.status, 401);
  }
  assert.equal(env.LIBRARY.requests.length, 0);
});
