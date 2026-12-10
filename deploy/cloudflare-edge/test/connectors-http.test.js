// ATL-120: bounded fetch, retries, typed errors that carry nothing secret, host allow-list, token cache.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ConnectorError, connectorFetch, baseUrl, checkUrl, getToken, requireWrite } from '../src/connectors/http.js';
import { fakeFetch, makeDeps, jsonRes, assertNoLeak, T0 } from './connectors-fake.js';

const URL1 = 'https://api.hubapi.com/crm/objects/2026-09/companies/search?q=CONFIDENTIAL-QUERY';
const call = (d, extra = {}) => connectorFetch(d, { provider: 'hubspot', op: 'search', url: URL1, init: { method: 'GET', headers: { Authorization: 'Bearer TOKEN-VALUE' } }, ...extra });
const codeOf = async p => { try { await p; } catch (e) { assert.ok(e instanceof ConnectorError); return e; } assert.fail('did not throw'); };

test('success: parsed JSON, redirects refused, a signal set, one metric line with no url', async () => {
  const f = fakeFetch(() => ({ ok: 1 })), d = makeDeps(f);
  assert.deepEqual(await call(d), { ok: 1 });
  assert.equal(f.calls[0].redirect, 'manual'); assert.ok(f.calls[0].signal);
  assert.equal(d.logs.length, 1);
  assert.deepEqual({ ...d.logs[0], ms: typeof d.logs[0].ms }, { atlas_metric: 'connector', provider: 'hubspot', op: 'search', status: 200, ms: 'number', retries: 0 });
  assertNoLeak(assert, d.logs, ['CONFIDENTIAL-QUERY', 'TOKEN-VALUE', 'hubapi']);
});

test('204 and an empty body are null', async () => {
  assert.equal(await call(makeDeps(fakeFetch(() => new Response(null, { status: 204 })))), null);
});

test('429 with Retry-After in seconds: one retry, the wait honoured, one metric line with retries 1', async () => {
  const f = fakeFetch((c, n) => n === 1 ? jsonRes({ message: 'SECRET-BODY' }, 429, { 'Retry-After': '2' }) : { ok: 2 }), d = makeDeps(f);
  assert.deepEqual(await call(d), { ok: 2 });
  assert.equal(f.calls.length, 2); assert.deepEqual(d.sleeps, [2000]);
  assert.equal(d.logs.length, 1); assert.equal(d.logs[0].retries, 1); assert.equal(d.logs[0].status, 200);
});

test('Retry-After as an HTTP date is read against the injected clock and capped at 10 s', async () => {
  const date = new Date(T0 + 3000).toUTCString();
  const d1 = makeDeps(fakeFetch((c, n) => n === 1 ? jsonRes({}, 503, { 'Retry-After': date }) : { ok: 1 }));
  await call(d1); assert.deepEqual(d1.sleeps, [3000]);
  const d2 = makeDeps(fakeFetch((c, n) => n === 1 ? jsonRes({}, 429, { 'Retry-After': '120' }) : { ok: 1 }));
  await call(d2); assert.deepEqual(d2.sleeps, [10000]);
  const d3 = makeDeps(fakeFetch((c, n) => n === 1 ? jsonRes({}, 429) : { ok: 1 }));
  await call(d3); assert.equal(d3.sleeps.length, 1); assert.ok(d3.sleeps[0] > 0 && d3.sleeps[0] <= 10000);
});

test('at most two retries, only on 429 and 503; then the typed error', async () => {
  const f = fakeFetch(() => jsonRes({ m: 'x' }, 429, { 'Retry-After': '1' })), d = makeDeps(f);
  const e = await codeOf(call(d));
  assert.equal(e.code, 'rate_limited'); assert.equal(e.status, 429); assert.equal(f.calls.length, 3); assert.equal(d.logs[0].retries, 2); assert.equal(d.logs[0].status, 429);
  const f503 = fakeFetch(() => jsonRes({}, 503)); assert.equal((await codeOf(call(makeDeps(f503)))).code, 'upstream'); assert.equal(f503.calls.length, 3);
  const f500 = fakeFetch(() => jsonRes({}, 500)); assert.equal((await codeOf(call(makeDeps(f500)))).code, 'upstream'); assert.equal(f500.calls.length, 1);
});

test('a timeout aborts the request: code timeout, status 0, no retry', async () => {
  const f = fakeFetch((c) => new Promise((_, rej) => c.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })))));
  const d = makeDeps(f), e = await codeOf(call(d, { timeoutMs: 20 }));
  assert.equal(e.code, 'timeout'); assert.equal(f.calls.length, 1); assert.equal(d.logs[0].status, 0);
});

test('status mapping: 401 auth, 403 forbidden, 404 not_found, 400 and 3xx and network upstream, bad JSON bad_response', async () => {
  const map = {};
  for (const s of [401, 403, 404, 400, 302, 502]) map[s] = (await codeOf(call(makeDeps(fakeFetch(() => jsonRes({}, s)))))).code;
  assert.deepEqual(map, { 401: 'auth', 403: 'forbidden', 404: 'not_found', 400: 'upstream', 302: 'upstream', 502: 'upstream' });
  assert.equal((await codeOf(call(makeDeps(fakeFetch(() => new Response('<html>not json', { status: 200 })))))).code, 'bad_response');
  assert.equal((await codeOf(call(makeDeps(fakeFetch(() => { throw new Error('connect ECONNREFUSED 10.0.0.1 TOKEN-VALUE'); }))))).code, 'upstream');
});

test('an oversized response is bad_response', async () => {
  const e = await codeOf(call(makeDeps(fakeFetch(() => new Response('{"a":"' + 'x'.repeat(1100000) + '"}', { status: 200 })))));
  assert.equal(e.code, 'bad_response');
});

test('no thrown message, stack, JSON form or log line carries the body, the url, the query or a token', async () => {
  const secrets = ['SECRET-BODY', 'CONFIDENTIAL-QUERY', 'TOKEN-VALUE', 'api.hubapi.com', 'ECONNREFUSED'];
  for (const make of [() => jsonRes({ error: 'SECRET-BODY TOKEN-VALUE' }, 401), () => jsonRes({ error: 'SECRET-BODY' }, 500), () => { throw new Error('SECRET-BODY ECONNREFUSED CONFIDENTIAL-QUERY TOKEN-VALUE'); }, () => new Response('SECRET-BODY', { status: 200 })]) {
    const d = makeDeps(fakeFetch(make)), e = await codeOf(call(d));
    assert.equal(e.provider, 'hubspot'); assert.equal(e.op, 'search');
    assertNoLeak(assert, [e, ...d.logs], secrets);
  }
});

test('host_refused before any fetch: wrong host, http, credentials, port', async () => {
  for (const url of ['https://evil.example/x', 'http://api.hubapi.com/x', 'https://u:p@api.hubapi.com/x', 'https://api.hubapi.com:8443/x', 'https://api.hubapi.com.evil.example/x', 'not a url']) {
    const f = fakeFetch(() => ({})), e = await codeOf(call(makeDeps(f), { url }));
    assert.equal(e.code, 'host_refused', url); assert.equal(f.calls.length, 0);
    assertNoLeak(assert, [e], ['evil.example', 'u:p']);
  }
});

test('host rules: Dynamics, Salesforce, HubSpot are fixed patterns', () => {
  const ok = (rule, u) => { try { checkUrl(rule, u); return true; } catch (e) { assert.equal(e.code, 'host_refused'); return false; } };
  assert.deepEqual(['https://contoso.crm.dynamics.com', 'https://contoso.crm4.dynamics.com/api/data/v9.2/accounts', 'https://contoso.crm.dynamics.com.evil.example', 'https://crm.dynamics.com', 'https://contoso.dynamics.com', 'http://contoso.crm.dynamics.com'].map(u => ok('dynamics', u)), [true, true, false, false, false, false]);
  assert.deepEqual(['https://login.microsoftonline.com/t/oauth2/v2.0/token', 'https://login.microsoftonline.com.evil.example/t', 'https://evil.example/login.microsoftonline.com'].map(u => ok('dynamics-token', u)), [true, false, false]);
  assert.deepEqual(['https://contoso.my.salesforce.com/services/oauth2/token', 'https://contoso--dev.sandbox.my.salesforce.com/x', 'https://contoso.my.salesforce.com.evil.example/', 'https://my.salesforce.com/', 'https://contoso.salesforce.com/'].map(u => ok('salesforce', u)), [true, true, false, false, false]);
  assert.deepEqual(['https://api.hubapi.com/x', 'https://api.hubapi.com.evil.example/x', 'https://app.hubapi.com/x'].map(u => ok('hubspot', u)), [true, false, false]);
});

test('host rules: Odoo and Generic REST accept any public https host and never a private, loopback or link-local one', () => {
  for (const rule of ['odoo', 'rest']) {
    for (const good of ['https://acme.odoo.com', 'https://crm.acme.example/api', 'https://8.8.8.8/x']) assert.doesNotThrow(() => checkUrl(rule, good), good);
    for (const bad of ['http://acme.odoo.com', 'https://localhost', 'https://LOCALHOST./x', 'https://app.localhost', 'https://127.0.0.1', 'https://127.1.2.3', 'https://2130706433', 'https://0x7f000001', 'https://10.0.0.5', 'https://172.16.0.1', 'https://172.31.255.255', 'https://192.168.1.1', 'https://169.254.169.254', 'https://100.64.0.1', 'https://0.0.0.0', 'https://[::1]', 'https://[fe80::1]', 'https://[::ffff:127.0.0.1]', 'https://[2001:db8::1]', 'https://u:p@acme.odoo.com', 'https://acme.odoo.com:8443', 'https://printer.local', 'https://metadata.google.internal'])
      assert.throws(() => checkUrl(rule, bad), e => e.code === 'host_refused', bad);
  }
});

test('baseUrl: a clean https origin, optional simple path for Odoo and REST, no query, fragment or tricks', () => {
  assert.equal(baseUrl('dynamics', 'https://contoso.crm4.dynamics.com/'), 'https://contoso.crm4.dynamics.com');
  assert.equal(baseUrl('rest', 'https://crm.acme.example/api/'), 'https://crm.acme.example/api');
  for (const [rule, bad] of [['dynamics', 'https://contoso.crm.dynamics.com/extra'], ['hubspot', 'https://api.hubapi.com/v3'], ['rest', 'https://crm.acme.example/a/../b'], ['rest', 'https://crm.acme.example/a?x=1'], ['rest', 'https://crm.acme.example/a#f'], ['rest', 'https://crm.acme.example/%2e%2e/x'], ['rest', 'https://crm.acme.example//x'], ['rest', 'https://crm.acme.example/a\\b'], ['rest', ''], ['rest', undefined], ['odoo', 'https://acme.odoo.com/ x']])
    assert.throws(() => baseUrl(rule, bad), e => e.code === 'host_refused', rule + ' ' + bad);
});

test('token cache: one mint per provider and tenant, reused, refreshed 60 s before expiry, never logged', async () => {
  const d = makeDeps(fakeFetch(() => ({}))); let n = 0;
  const mint = tag => async () => ({ token: `tok-${tag}-${++n}`, expiresIn: 3600 });
  assert.equal(await getToken(d, { provider: 'dynamics', tenant: 't1', mint: mint('a') }), 'tok-a-1');
  assert.equal(await getToken(d, { provider: 'dynamics', tenant: 't1', mint: mint('a') }), 'tok-a-1', 'cached');
  assert.equal(await getToken(d, { provider: 'dynamics', tenant: 't2', mint: mint('b') }), 'tok-b-2', 'another tenant');
  assert.equal(await getToken(d, { provider: 'salesforce', tenant: 't1', mint: mint('c') }), 'tok-c-3', 'another provider');
  d.t = T0 + 3600e3 - 61e3; assert.equal(await getToken(d, { provider: 'dynamics', tenant: 't1', mint: mint('a') }), 'tok-a-1', '61 s before expiry: still valid');
  d.t = T0 + 3600e3 - 60e3; assert.equal(await getToken(d, { provider: 'dynamics', tenant: 't1', mint: mint('a') }), 'tok-a-4', '60 s before expiry: refreshed');
  assert.equal(d.logs.length, 0);
});

test('token cache: concurrent callers share one mint; a failed mint is not cached; a missing token is an auth error', async () => {
  const d = makeDeps(fakeFetch(() => ({}))); let n = 0;
  const slow = async () => { n++; await new Promise(r => setTimeout(r, 5)); return { token: 't', expiresIn: 3600 }; };
  await Promise.all([1, 2, 3].map(() => getToken(d, { provider: 'p', tenant: 't', mint: slow })));
  assert.equal(n, 1);
  const bad = async () => { throw new ConnectorError('auth', { provider: 'p', op: 'token', status: 401 }); };
  await codeOf(getToken(d, { provider: 'p', tenant: 'x', mint: bad }));
  assert.equal((await getToken(d, { provider: 'p', tenant: 'x', mint: slow })), 't');
  assert.equal((await codeOf(getToken(d, { provider: 'p', tenant: 'y', mint: async () => ({ token: '', expiresIn: 5 }) }))).code, 'auth');
});

test('requireWrite: forbidden unless CRM_WRITE_ENABLED is exactly 1', () => {
  for (const v of [undefined, '', '0', 'true', 'yes', ' 1']) assert.throws(() => requireWrite({ CRM_WRITE_ENABLED: v }, 'dynamics', 'note'), e => e.code === 'forbidden');
  assert.doesNotThrow(() => requireWrite({ CRM_WRITE_ENABLED: '1' }, 'dynamics', 'note'));
});
