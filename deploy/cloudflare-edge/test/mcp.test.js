// ATL-124a: MCP over Streamable HTTP (POST /mcp), stateless 2026-07-28 and the 2025-06-18 handshake.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleMcp, TOOLS } from '../src/mcp.js';
import { makeVerifier, delegated, appToken, limiter, seededLibrary, req, ENV, ORIGIN, TID, NOW } from './api-helpers.js';

const lib = await seededLibrary();
const run = (r, over = {}) => handleMcp(r, { verifier: makeVerifier(), env: ENV, lib, rateLimit: limiter(), now: () => NOW, ...over });
const WWW = `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`;
const rpc = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
const call = async (body, { token, headers, over } = {}) => run(req('/mcp', { method: 'POST', token: token ?? await appToken(), body, headers }), over);
const J = async res => res.json();
const tool = async (name, args, opts) => J(await call(rpc('tools/call', { name, arguments: args }), opts));

test('paths other than /mcp are not handled', async () => { assert.equal(await run(req('/api/v1/stories')), null); });

test('initialize answers the 2025-06-18 handshake; notifications/initialized is 202 with no body', async () => {
  const res = await call(rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^application\/json/);
  const b = await J(res);
  assert.equal(b.jsonrpc, '2.0'); assert.equal(b.id, 1);
  assert.equal(b.result.protocolVersion, '2025-06-18');
  assert.deepEqual(b.result.capabilities, { tools: { listChanged: false } });
  assert.equal(b.result.serverInfo.name, 'atlas');
  assert.ok(!res.headers.get('mcp-session-id'), 'stateless: no session id');
  const n = await call({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(n.status, 202); assert.equal(await n.text(), '');
});

test('initialize with an unknown client version negotiates our latest', async () => {
  const b = await J(await call(rpc('initialize', { protocolVersion: '1999-01-01' })));
  assert.equal(b.result.protocolVersion, '2026-07-28');
});

test('stateless 2026-07-28: tools/list works with no initialize, version carried in _meta', async () => {
  const b = await J(await call(rpc('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } }), { headers: { 'mcp-protocol-version': '2026-07-28' } }));
  assert.equal(b.result.tools.length, 3);
});

test('tools/list is exactly search_stories, get_story, match_customer_brief, all read-only with a JSON Schema', async () => {
  const b = await J(await call(rpc('tools/list')));
  assert.deepEqual(b.result.tools.map(t => t.name).sort(), ['get_story', 'match_customer_brief', 'search_stories']);
  assert.deepEqual(Object.keys(TOOLS).sort(), ['get_story', 'match_customer_brief', 'search_stories']);
  for (const t of b.result.tools) {
    assert.equal(t.annotations.readOnlyHint, true);
    assert.equal(t.inputSchema.type, 'object');
    assert.ok(t.inputSchema.required.length >= 1);
    assert.equal(t.inputSchema.additionalProperties, false);
    assert.ok(t.description.length > 20);
    assert.ok(!/approve|publish|grant|write_memory|edit|delete|withdraw/i.test(t.name), 'no mutating tool name');
  }
  assert.equal(b.result.tools.find(t => t.name === 'search_stories').inputSchema.properties.limit.maximum, 10);
  assert.equal(b.result.tools.find(t => t.name === 'match_customer_brief').inputSchema.properties.brief.maxLength, 1200);
});

test('search_stories: text content plus structuredContent, same stories as the page for that caller', async () => {
  const b = await tool('search_stories', { query: 'fraud', limit: 5 });
  const r = b.result;
  assert.equal(r.isError, undefined);
  assert.equal(r.content[0].type, 'text');
  assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent);
  assert.deepEqual(r.structuredContent.items.map(i => i.id), ['pub2']);
  const all = (await tool('search_stories', { query: 'routing' })).result.structuredContent.items.map(i => i.id);
  assert.ok(!all.includes('draft1') && !all.includes('other1'), 'app caller: published, own tenant only');
  const rev = (await tool('search_stories', { query: 'routing' }, { token: await delegated({ roles: ['ATLAS.Reviewer'] }) })).result.structuredContent.items.map(i => i.id);
  assert.ok(rev.includes('draft1'), 'reviewer sees the draft');
});

test('get_story: found, and not-found is a short isError with no existence oracle', async () => {
  const ok = await tool('get_story', { id: 'pub1' });
  assert.equal(ok.result.structuredContent.id, 'pub1');
  const codes = [];
  for (const id of ['draft1', 'other1', 'missing']) {
    const b = await tool('get_story', { id });
    assert.equal(b.result.isError, true);
    codes.push(JSON.stringify(b.result));
  }
  assert.equal(new Set(codes).size, 1);
  assert.deepEqual(JSON.parse(codes[0]).structuredContent, { error: 'not_found' });
});

test('match_customer_brief returns published stories only for an app caller', async () => {
  const b = await tool('match_customer_brief', { brief: 'Insurance claims triage for a regional insurer' });
  assert.equal(b.result.isError, undefined);
  assert.ok(b.result.structuredContent.results.every(r => ['pub1', 'pub2'].includes(r.id)));
  assert.equal((await tool('match_customer_brief', { brief: 'short' })).result.isError, true, 'library 400 is a tool error');
});

test('invalid params: bad arguments are JSON-RPC -32602; unknown tool -32602; unknown method -32601', async () => {
  for (const [name, args] of [['search_stories', {}], ['search_stories', { query: 5 }], ['search_stories', { query: 'x', limit: 11 }], ['search_stories', { query: 'x', limit: 0 }], ['search_stories', { query: 'x', limit: 1.5 }], ['search_stories', { query: 'x', extra: 1 }],
    ['get_story', {}], ['get_story', { id: '' }], ['get_story', { id: 'a'.repeat(200) }], ['match_customer_brief', {}], ['match_customer_brief', { brief: 'x'.repeat(4001) }], ['search_stories', 'str']]) {
    const b = await tool(name, args);
    assert.equal(b.error?.code, -32602, name + JSON.stringify(args).slice(0, 40));
  }
  assert.equal((await tool('approve_story', { id: 'pub1' })).error.code, -32602);
  assert.equal((await J(await call(rpc('resources/list')))).error.code, -32601);
  assert.equal((await J(await call(rpc('tools/call', {})))).error.code, -32602);
});

test('batch requests are refused with a JSON-RPC error; malformed JSON and bad envelope too', async () => {
  const batch = await call([rpc('tools/list', undefined, 1), rpc('tools/list', undefined, 2)]);
  assert.equal(batch.status, 400);
  assert.equal((await J(batch)).error.code, -32600);
  const bad = await call('{nope');
  assert.equal(bad.status, 400); assert.equal((await J(bad)).error.code, -32700);
  assert.equal((await J(await call({ jsonrpc: '1.0', id: 1, method: 'tools/list' }))).error.code, -32600);
  assert.equal((await J(await call({ jsonrpc: '2.0', id: 1 }))).error.code, -32600);
  assert.equal((await J(await call({ jsonrpc: '2.0', id: { a: 1 }, method: 'ping' }))).error.code, -32600);
  assert.equal((await call('x'.repeat(70_000))).status, 413);
});

test('ping answers an empty result', async () => { assert.deepEqual((await J(await call(rpc('ping')))).result, {}); });

test('Origin: cross-origin browser request refused 403; same origin, no Origin, and allow-listed origin pass', async () => {
  const evil = await call(rpc('tools/list'), { headers: { origin: 'https://evil.test' } });
  assert.equal(evil.status, 403);
  assert.equal(evil.headers.get('access-control-allow-origin'), null);
  assert.equal((await call(rpc('tools/list'), { headers: { origin: ORIGIN } })).status, 200);
  assert.equal((await call(rpc('tools/list'))).status, 200);
  const env = { ...ENV, MCP_ALLOWED_ORIGINS: 'https://copilot.example.test, https://x.test' };
  assert.equal((await call(rpc('tools/list'), { headers: { origin: 'https://copilot.example.test' }, over: { env } })).status, 200);
  assert.equal((await call(rpc('tools/list'), { headers: { origin: 'https://evil.test' }, over: { env } })).status, 403);
  assert.equal((await call(rpc('tools/list'), { headers: { origin: 'null' } })).status, 403);
});

test('MCP-Protocol-Version: supported ones pass, an unsupported one is 400, absent is fine', async () => {
  for (const v of ['2026-07-28', '2025-06-18', '2025-03-26']) assert.equal((await call(rpc('tools/list'), { headers: { 'mcp-protocol-version': v } })).status, 200, v);
  const bad = await call(rpc('tools/list'), { headers: { 'mcp-protocol-version': '2099-01-01' } });
  assert.equal(bad.status, 400);
  assert.equal((await J(bad)).error.code, -32600);
  assert.equal((await call(rpc('tools/list'))).status, 200);
  const meta = await J(await call(rpc('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } })));
  assert.equal(meta.error.code, -32602, 'unsupported version in _meta');
});

test('401 with the same resource_metadata challenge; 403 for scope and role; tokens never echoed', async () => {
  const none = await run(req('/mcp', { method: 'POST', body: rpc('tools/list') }));
  assert.equal(none.status, 401); assert.equal(none.headers.get('www-authenticate'), WWW);
  const junk = await run(req('/mcp', { method: 'POST', token: 'abc.def.ghi', body: rpc('tools/list') }));
  assert.equal(junk.status, 401);
  const text = await junk.text();
  assert.ok(!text.includes('abc.def.ghi'));
  const scope = await call(rpc('tools/list'), { token: await delegated({ scp: 'Other' }) });
  assert.equal(scope.status, 403);
  assert.match(scope.headers.get('www-authenticate'), /error="insufficient_scope"/);
  assert.equal((await call(rpc('tools/list'), { token: await appToken({ roles: [] }) })).status, 403);
  assert.equal((await run(req('/mcp', { method: 'POST', headers: { cookie: '__Host-atlas_session=a' }, body: rpc('tools/list') }))).status, 401);
});

test('GET and DELETE are 405 (no SSE stream, no sessions); CORS stays closed', async () => {
  for (const method of ['GET', 'DELETE', 'PUT']) {
    const res = await run(req('/mcp', { method, token: await appToken() }));
    assert.equal(res.status, 405); assert.equal(res.headers.get('allow'), 'POST');
    assert.equal(res.headers.get('access-control-allow-origin'), null);
  }
});

test('rate limit: tools/call spends the per-caller budget (120/h; match 30/h) and answers 429 with Retry-After', async () => {
  const rl = limiter(), tok = await appToken();
  for (let i = 0; i < 120; i++) assert.equal((await call(rpc('tools/call', { name: 'get_story', arguments: { id: 'pub1' } }), { token: tok, over: { rateLimit: rl } })).status, 200);
  const over = await call(rpc('tools/call', { name: 'get_story', arguments: { id: 'pub1' } }), { token: tok, over: { rateLimit: rl } });
  assert.equal(over.status, 429); assert.ok(Number(over.headers.get('retry-after')) >= 1);
  assert.ok(rl.calls.every(c => c.key.startsWith('app:')));
  const rl2 = limiter();
  for (let i = 0; i < 30; i++) assert.equal((await tool('match_customer_brief', { brief: 'Insurance claims triage for a regional insurer' }, { token: tok, over: { rateLimit: rl2 } })).result.isError, undefined);
  assert.equal((await call(rpc('tools/call', { name: 'match_customer_brief', arguments: { brief: 'Insurance claims triage for a regional insurer' } }), { token: tok, over: { rateLimit: rl2 } })).status, 429);
  assert.equal((await call(rpc('tools/list'), { token: tok, over: { rateLimit: rl2 } })).status, 200, 'discovery is not metered');
});

test('execution failures are short isError codes: no stack, path, SQL, token or secret', async () => {
  const boom = { list() { throw new Error('SQLITE_ERROR at /srv/secret/db.js:12 token=eyJhbGciOi'); }, get() { throw new Error('boom'); }, recommend: async () => { throw Object.assign(new Error('Recommendations are not available.'), { status: 503 }); } };
  const a = await tool('search_stories', { query: 'x' }, { over: { lib: boom } });
  assert.equal(a.result.isError, true);
  assert.deepEqual(a.result.structuredContent, { error: 'internal' });
  assert.ok(!/SQLITE|secret|eyJ|\.js|at /.test(JSON.stringify(a)));
  const m = await tool('match_customer_brief', { brief: 'Insurance claims triage for a regional insurer' }, { over: { lib: boom } });
  assert.deepEqual(m.result.structuredContent, { error: 'unavailable' });
});

test('no secret or token appears in any response of a mixed session', async () => {
  const tok = await appToken();
  const seen = [];
  for (const body of [rpc('initialize', {}), rpc('tools/list'), rpc('tools/call', { name: 'get_story', arguments: { id: 'pub1' } }), rpc('tools/call', { name: 'nope', arguments: {} }), '{bad']) seen.push(await (await call(body, { token: tok })).text());
  assert.ok(seen.every(s => !s.includes(tok) && !/Bearer |eyJ/.test(s)));
});
