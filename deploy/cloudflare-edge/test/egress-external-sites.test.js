// ATL-15 step 4: the external and auth call sites go through egress. Intentional changes tested here: the Teams send retries on 429 only,
// ATLAS_EGRESS_OFF stops Teams, the CRM connectors, Graph and the DNA pull (and the AI switch and ATLAS_EXTERNAL_OFF do not), a DNA breaker,
// and Entra JWKS and code exchange gain a timeout (the exchange is never retried). Auth targets are never switched off.
import test from 'node:test';
import assert from 'node:assert/strict';
import { teamsClient, verifyBotActivity, resetBotKeyCache, OPENID_URL, BOT_ISSUER } from '../src/teams.js';
import { connectorFetch, ConnectorError } from '../src/connectors/http.js';
import { crmClient } from '../src/connectors/index.js';
import { graphClient } from '../src/graph.js';
import { entraVerifier, exchangeCode, EntraError } from '../src/entra.js';
import { Library } from './hold.js';
import { memorySql } from './sqlite.js';
import * as profile from '../src/profile.js';
import { makeKey, sign, claims, TID, CLIENT, NOW } from './entra-helpers.js';
import { fakeFetch, makeDeps, jsonRes } from './connectors-fake.js';

const BOT_TENANT = '11111111-2222-3333-4444-555555555555', BOTID = '22222222-3333-4444-5555-666666666666';
const TEAMS = { TEAMS_APP_ID: '33333333-4444-5555-6666-777777777777', TEAMS_BOT_APP_ID: BOTID, TEAMS_TENANT_ID: BOT_TENANT, TEAMS_BOT_SECRET: 's', ORIGIN: 'https://atlas.example' };
const GRAPH = { DIRECTORY_SOURCE: 'graph', GRAPH_TENANT: TID, GRAPH_CLIENT_ID: 'client-id-1', GRAPH_CLIENT_SECRET: 'GRAPH-SECRET-VALUE', ENTRA_TENANTS: TID };
const SERVICE = 'https://smba.trafficmanager.net/emea/', REF = { serviceUrl: SERVICE, conversationId: 'a:conv' };
const counting = (make) => { const f = async (...a) => { f.calls.push(a); return make(a); }; f.calls = []; return f; };
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const teamsFetch = statuses => counting(([url]) => String(url).startsWith('https://login.microsoftonline.com/') ? json({ access_token: 'tok', expires_in: 3600 }) : (s => s === 200 ? json({ id: 'x', email: 'a@example.com' }) : json({ error: { code: 'Busy' } }, s))(statuses.shift() ?? 200));
const sent = f => f.calls.filter(([u]) => !String(u).startsWith('https://login.microsoftonline.com/'));

test('teams send: 412, 502, 504 are not retried; 429 is; token and member lookups keep their retry set', async () => {
  for (const status of [412, 502, 504]) {
    const f = teamsFetch([status, 200]), c = teamsClient(TEAMS, f, { sleep: async () => {} });
    await assert.rejects(c.send(REF, { type: 'message' }), e => e.status === status); assert.equal(sent(f).length, 1, String(status));
  }
  const g = teamsFetch([429, 200]), slept = [], c = teamsClient(TEAMS, g, { sleep: async ms => { slept.push(ms); } });
  assert.deepEqual(await c.send(REF, { type: 'message' }), { id: 'x' }); assert.equal(sent(g).length, 2);
  const h = teamsFetch([502, 504, 200]), m = teamsClient(TEAMS, h, { sleep: async () => {} });
  assert.equal((await m.member(REF, 'u1')).email, 'a@example.com'); assert.equal(sent(h).length, 3, 'a read keeps its retries');
});

test('teams: ATLAS_EGRESS_OFF=teams stops token, send and member; the AI switch and ATLAS_EXTERNAL_OFF do not', async () => {
  const f = teamsFetch([]), off = teamsClient({ ...TEAMS, ATLAS_EGRESS_OFF: 'teams' }, f, { sleep: async () => {} });
  await assert.rejects(off.send(REF, {}), e => e.code === 'EGRESS_OFF'); await assert.rejects(off.member(REF, 'u'), e => e.code === 'EGRESS_OFF');
  assert.equal(f.calls.length, 0);
  const g = teamsFetch([]), on = teamsClient({ ...TEAMS, ATLAS_AI_OFF: '1', ATLAS_EXTERNAL_OFF: '1', ATLAS_INBOUND_OFF: '1' }, g, { sleep: async () => {} });
  assert.deepEqual(await on.send(REF, {}), { id: 'x' });
});

test('teams signing keys (OpenID, JWKS) are auth: no switch stops them; they still get the call', async () => {
  resetBotKeyCache();
  const f = counting(() => json({}, 404)), b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const token = b64({ alg: 'RS256', kid: 'k1' }) + '.' + b64({ iss: BOT_ISSUER }) + '.' + Buffer.from('sig').toString('base64url');
  const env = { ...TEAMS, ATLAS_AI_OFF: '1', ATLAS_EGRESS_OFF: 'teams-openid,teams,entra', ATLAS_EXTERNAL_OFF: '1' };
  const r = await verifyBotActivity(new Request('https://atlas.example/api/teams/messages', { headers: { Authorization: 'Bearer ' + token } }), '{}', env, f, { now: NOW });
  assert.equal(f.calls.length, 1); assert.equal(String(f.calls[0][0]), OPENID_URL); assert.ok(f.calls[0][1].signal, 'a timeout signal');
  assert.equal(r.ok, false);
  resetBotKeyCache();
});

test('CRM connectors and Graph: ATLAS_EGRESS_OFF=crm or the provider stops the call before any request; the other switches do not', async () => {
  const f = fakeFetch(() => ({ value: [] })), d = makeDeps(f, { env: { ATLAS_EGRESS_OFF: 'crm' } });
  const call = deps => connectorFetch(deps, { provider: 'hubspot', op: 'search', url: 'https://api.hubapi.com/crm/objects/2026-09/companies/search', init: { method: 'GET' } });
  await assert.rejects(call(d), e => e instanceof ConnectorError && e.code === 'switched_off'); assert.equal(f.calls.length, 0);
  const g = fakeFetch(() => ({ ok: 1 })), ok = makeDeps(g, { env: { ATLAS_AI_OFF: '1', ATLAS_EXTERNAL_OFF: '1' } });
  assert.deepEqual(await call(ok), { ok: 1 });
  const h = fakeFetch(() => ({})), named = makeDeps(h, { env: { ATLAS_EGRESS_OFF: 'graph' } });
  const graph = graphClient({ ...GRAPH, ATLAS_EGRESS_OFF: 'graph' }, { ...named });
  await assert.rejects(graph.getUser('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), e => e.code === 'switched_off'); assert.equal(h.calls.length, 0);
  const via = fakeFetch(() => ({})), env = { CRM_PROVIDER: 'hubspot', HUBSPOT_SERVICE_KEY: 'HS-KEY-SECRET', ATLAS_EGRESS_OFF: 'hubspot' };
  await assert.rejects(crmClient(env, makeDeps(via)).searchAccounts('x', { limit: 1 }), e => e.code === 'switched_off'); assert.equal(via.calls.length, 0, 'crmClient hands its env to the connector fetch');
});

test('CRM connectors keep their retry behaviour through egress: 429 then 503, Retry-After, writes never retried', async () => {
  const f = fakeFetch((c, n) => n === 1 ? jsonRes({}, 429, { 'Retry-After': '2' }) : n === 2 ? jsonRes({}, 503) : { ok: 1 }), d = makeDeps(f);
  assert.deepEqual(await connectorFetch(d, { provider: 'hubspot', op: 'search', url: 'https://api.hubapi.com/x', init: {} }), { ok: 1 });
  assert.deepEqual(d.sleeps, [2000, 1000]); assert.equal(d.logs[0].retries, 2); assert.equal(d.logs[0].status, 200);
  const w = fakeFetch(() => jsonRes({}, 429)), dw = makeDeps(w);
  await assert.rejects(connectorFetch(dw, { provider: 'hubspot', op: 'notes.write', url: 'https://api.hubapi.com/x', init: { method: 'POST' } }), e => e.code === 'rate_limited'); assert.equal(w.calls.length, 1);
});

// ---- DNA pull
const PULL = { DATA_MODE: 'production', DNA_PROFILE_URL: 'https://dna.example/people/{email}', DNA_API_KEY: 'Bearer K',
  DNA_FIELD_MAP: JSON.stringify({ root: 'person', name: 'displayName' }) };
const ALEX = { email: 'alex.martin@example.com', role: 'user', tenant: 'tenant-a', mail: 'alex.martin@example.com' };
const lib = () => new Library(memorySql(), { now: () => '2026-12-10T10:00:00.000Z' });
const dnaState = async (l, env, fetcher) => (await profile.resolveProfile(l, env, ALEX, {}, { fetcher })).sources[0];

test('DNA pull: ATLAS_EGRESS_OFF=dna sends nothing and the profile falls back as it does on any DNA failure', async () => {
  const f = counting(() => json({ person: { displayName: 'A' } }));
  assert.equal((await dnaState(lib(), { ...PULL, ATLAS_EGRESS_OFF: 'dna' }, f)).state, 'error'); assert.equal(f.calls.length, 0);
  assert.equal((await dnaState(lib(), { ...PULL, ATLAS_AI_OFF: '1', ATLAS_EXTERNAL_OFF: '1' }, counting(() => json({ person: { displayName: 'A' } })))).state, 'ok');
});

test('DNA pull: three outages open the DNA breaker, then the pull sends nothing; a 404 is a healthy answer', async () => {
  const f = counting(() => new Response('{}', { status: 503 })), l = lib();
  for (let i = 0; i < 3; i++) await dnaState(lib(), PULL, f);
  assert.equal(f.calls.length, 3);
  await dnaState(lib(), PULL, f); assert.equal(f.calls.length, 3, 'open: nothing sent');
  const ok = counting(() => new Response('{}', { status: 404 }));
  for (let i = 0; i < 5; i++) assert.equal((await dnaState(lib(), PULL, ok)).state, 'not_found');
  assert.equal(ok.calls.length, 5); void l;
});

// ---- Entra (auth: timeouts added, never switched off)
const EID = { tenants: TID, audiences: CLIENT };
test('entra JWKS fetch has a timeout: a hung key endpoint ends as jwks_unavailable at the timeout, not never', async () => {
  const key = await makeKey('k1'), token = await sign(key, claims());
  const hung = counting(() => new Promise(() => {}));
  const v = entraVerifier({ fetch: hung, now: () => NOW, ...EID, timeoutMs: 30 });
  await assert.rejects(v.verify(token, { kind: 'access' }), e => e instanceof EntraError && e.code === 'jwks_unavailable');
  assert.ok(hung.calls[0][1]?.signal instanceof AbortSignal);
});

test('entra code exchange has a timeout and is never retried; a 500 is one call', async () => {
  const args = { tokenUrl: `https://login.microsoftonline.com/${TID}/oauth2/v2.0/token`, clientId: CLIENT, clientSecret: 'S3CRET', code: 'c', redirectUri: 'https://atlas.example/auth/callback', codeVerifier: 'v' };
  const hung = counting(() => new Promise(() => {}));
  await assert.rejects(exchangeCode({ fetch: hung, ...args, timeoutMs: 30 }), e => e.code === 'token_exchange_failed' && !JSON.stringify([e.message, e.code]).includes('S3CRET'));
  assert.ok(hung.calls[0][1].signal instanceof AbortSignal);
  const boom = counting(() => new Response('{}', { status: 500 }));
  await assert.rejects(exchangeCode({ fetch: boom, ...args }), e => e.code === 'token_exchange_failed'); assert.equal(boom.calls.length, 1);
  const retry = counting(() => new Response('{}', { status: 429, headers: { 'Retry-After': '1' } }));
  await assert.rejects(exchangeCode({ fetch: retry, ...args }), e => e.code === 'token_exchange_failed'); assert.equal(retry.calls.length, 1);
});
