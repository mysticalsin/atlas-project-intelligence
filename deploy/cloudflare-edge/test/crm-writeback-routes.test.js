// ATL-122/123, the Worker side: GET /api/crm/status, the outcome read-back GET /api/library/bids/:id/crm and the approved
// write-back POST /api/library/bids/:id/crm-note. The bid and the note text come from the library object (a recorded stub here);
// the CRM is a recording fake fetch. No network, no secret value in any answer or log line.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { limitRoute } from '../src/ratelimit.js';
import { FakeStorage } from './reconnect-harness.js';
import { ORIGIN, TEAM, session, ns } from './security-harness.js';
import { jsonRes, assertNoLeak } from './connectors-fake.js';

const TID = 'aaaaaaaa-0000-0000-0000-000000000001', OID = 'bbbbbbbb-0000-0000-0000-000000000002';
const HUBSPOT = { CRM_PROVIDER: 'hubspot', HUBSPOT_SERVICE_KEY: 'HS-KEY-SECRET', CRM_WRITE_ENABLED: '1' };
const DEAL = { id: '55', properties: { dealname: 'Big deal', dealstage: 'closedwon', closedate: '2026-11-30', amount: '10', deal_currency_code: 'EUR', description: 'd' } };
const DIGEST = 'a'.repeat(64), NOTE = 'ATLAS shortlist NOTE-BODY-SENTINEL for this opportunity';
const PREVIEW = { text: NOTE, storyIds: ['s1', 's2'], opportunity: { provider: 'hubspot', id: '55', name: '' }, digest: DIGEST };
const BID = { id: 'b1', opportunityRef: { provider: 'hubspot', id: '55' } };

function world(extra = {}, lib = {}) {
  const stores = new Map(), stFor = n => stores.get(n) || stores.set(n, new FakeStorage()).get(n);
  const itv = ns(async (r, name) => (new URL(r.url).pathname === '/api/limit' ? limitRoute(r, stFor(name)) : new Response('{}')));
  const library = ns(async r => {
    const p = new URL(r.url).pathname;
    if (lib.handler) { const out = await lib.handler(r, p); if (out) return out; }
    if (/\/crm-note\/preview$/.test(p) && r.method === 'POST') return jsonRes(lib.preview ?? PREVIEW);
    if (/^\/api\/library\/bids\/[^/]+$/.test(p) && r.method === 'GET') return jsonRes(lib.bid ?? BID);
    return jsonRes({});
  });
  const env = { ORIGIN, ACCESS_AUD: 'aud-123', ACCESS_TEAM_DOMAIN: TEAM, CSRF_SECRET: 'test-secret', LOG_SALT: 'synthetic-log-salt', ATLAS_TENANT_ISOLATION: 'local-synthetic',
    ATLAS_ADMIN_ROLES: 'ATLAS.Admin', ATLAS_PRESALES_ROLES: 'ATLAS.Presales', ATLAS_REVIEWER_ROLES: 'ATLAS.Reviewer', INTERVIEW: itv, LIBRARY: library, ...extra };
  return { env, itv, library };
}
const as = (env, role, claims = {}) => session(env, { custom: { roles: role ? [role] : [] }, ...claims });
function net(handler) {
  const prev = globalThis.fetch, prevLog = console.log, calls = [], lines = [];
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).startsWith(`https://${TEAM}/`)) return prev(url, init);
    calls.push({ url: String(url), method: init.method || 'GET', body: init.body === undefined ? undefined : String(init.body) });
    return handler ? handler(String(url), init, calls.length) : jsonRes(DEAL);
  };
  console.log = (...a) => { try { lines.push(JSON.parse(a[0])); } catch { /* not a metric line */ } };
  return { calls, lines, restore() { globalThis.fetch = prev; console.log = prevLog; } };
}
async function withNet(handler, fn) { const n = net(handler); try { return await fn(n); } finally { n.restore(); } }
const limitCalls = itv => itv.calls.filter(c => new URL(c.request.url).pathname === '/api/limit').length;
const send = (me, digest = DIGEST, extra = {}) => me.go('/api/library/bids/b1/crm-note', { method: 'POST', body: JSON.stringify(digest === undefined ? {} : { digest }), ...extra });
const noteWrites = n => n.calls.filter(c => c.method === 'POST' && /\/notes$/.test(c.url));

// ---- GET /api/crm/status ----
test('GET /api/crm/status: presales, reviewer and admin get { status, provider, write } from config alone: no CRM call, no rate-limit count', async () => {
  const { env, itv } = world(HUBSPOT);
  await withNet(null, async n => {
    for (const role of ['ATLAS.Presales', 'ATLAS.Reviewer', 'ATLAS.Admin']) {
      const r = await (await as(env, role)).go('/api/crm/status'); assert.equal(r.status, 200, role); assert.equal(r.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await r.json(), { status: 'on', provider: 'hubspot', write: 'approval' });
    }
    assert.equal(n.calls.length, 0); assert.equal(limitCalls(itv), 0);
    const me = await as(env, null);
    assert.equal((await me.go('/api/crm/status')).status, 403); assert.equal((await me.go('/api/crm/status', { signed: false })).status, 401);
    const pre = await as(env, 'ATLAS.Presales');
    assert.equal((await pre.go('/api/crm/status', { method: 'POST', body: '{}' })).status, 404);
  });
});

test('GET /api/crm/status: write is off unless CRM_WRITE_ENABLED is exactly 1 and the provider can write; off and blocked are reported, never an error', async () => {
  await withNet(null, async () => {
    const get = async extra => (await (await as(world(extra).env, 'ATLAS.Presales')).go('/api/crm/status')).json();
    assert.deepEqual(await get({ ...HUBSPOT, CRM_WRITE_ENABLED: '' }), { status: 'on', provider: 'hubspot', write: 'off' });
    assert.deepEqual(await get({ ...HUBSPOT, CRM_WRITE_ENABLED: 'true' }), { status: 'on', provider: 'hubspot', write: 'off' });
    assert.deepEqual(await get({}), { status: 'off', provider: '', write: 'off' });
    assert.deepEqual(await get({ CRM_PROVIDER: 'salesforce', CRM_WRITE_ENABLED: '1' }), { status: 'BLOCKED_EXTERNAL', provider: 'salesforce', write: 'off' });
    const rest = { CRM_PROVIDER: 'rest', CRM_WRITE_ENABLED: '1', CRM_REST_BASE: 'https://crm.acme.example/api', CRM_REST_ACCOUNTS_PATH: '/a', CRM_REST_TOKEN: 't', CRM_REST_FIELD_MAP: JSON.stringify({ accounts: { id: 'i', name: 'n' } }) };
    assert.deepEqual(await get(rest), { status: 'on', provider: 'rest', write: 'off' }, 'the generic REST adapter never writes');
  });
});

test('GET /api/crm/status: the tenant gate applies (CRM_TENANT mismatch 403, several tenants without CRM_TENANT 503); under enforcement a verified tenant is required', async () => {
  await withNet(null, async () => {
    const other = world({ ...HUBSPOT, CRM_TENANT: 'cccccccc-0000-0000-0000-000000000003', ATLAS_TENANT_ISOLATION: undefined });
    const r = await (await as(other.env, 'ATLAS.Presales', { sub: `${TID}:${OID}` })).go('/api/crm/status');
    assert.equal(r.status, 403); assert.equal((await r.json()).code, 'crm_tenant');
    const several = world({ ...HUBSPOT, ENTRA_TENANTS: `${TID},cccccccc-0000-0000-0000-000000000003`, ATLAS_TENANT_ISOLATION: undefined });
    const s = await (await as(several.env, 'ATLAS.Presales', { sub: `${TID}:${OID}` })).go('/api/crm/status');
    assert.equal(s.status, 503); assert.deepEqual((await s.json()).needs, ['CRM_TENANT']);
    const enforced = world({ ...HUBSPOT, ATLAS_TENANT_ISOLATION: undefined });
    assert.equal((await (await as(enforced.env, 'ATLAS.Presales', { sub: 'user-abc' })).go('/api/crm/status')).status, 403);
    assert.equal((await (await as(enforced.env, 'ATLAS.Presales', { sub: `${TID}:${OID}` })).go('/api/crm/status')).status, 200);
  });
});

// ---- GET /api/library/bids/:id/crm ----
test('outcome read-back: the linked opportunity\'s normalised stage and status through one getOpportunity call, on the crm rate-limit bucket', async () => {
  const { env, library } = world({ ...HUBSPOT, RL_CRM_HOUR: '2' });
  await withNet(null, async n => {
    const pre = await as(env, 'ATLAS.Presales'), r = await pre.go('/api/library/bids/b1/crm'), j = await r.json();
    assert.equal(r.status, 200); assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.deepEqual(j, { provider: 'hubspot', id: '55', name: 'Big deal', stage: 'closedwon', status: 'won', closeDate: '2026-11-30', url: '' });
    assert.equal(n.calls.length, 1); assert.match(n.calls[0].url, /\/crm\/objects\/2026-09\/deals\/55\?/); assert.equal(n.calls[0].method, 'GET');
    assert.equal(library.calls.length >= 1, true); const forwarded = library.calls.find(c => new URL(c.request.url).pathname === '/api/library/bids/b1');
    assert.equal(forwarded.request.headers.get('x-atlas-role'), 'presales'); assert.ok(forwarded.request.headers.get('x-atlas-user'));
    await pre.go('/api/library/bids/b1/crm');
    const third = await pre.go('/api/library/bids/b1/crm');
    assert.equal(third.status, 429); assert.equal(n.calls.length, 2, 'the refused read made no CRM call');
  });
});

test('outcome read-back: roles, bid access, no opportunity, a changed CRM, a failing CRM, and not connected', async () => {
  await withNet(null, async n => {
    const { env } = world(HUBSPOT);
    assert.equal((await (await as(env, null)).go('/api/library/bids/b1/crm')).status, 403);
    assert.equal((await (await as(env, 'ATLAS.Presales')).go('/api/library/bids/b1/crm', { method: 'POST', body: '{}' })).status, 404, 'read-back is a GET');
    assert.equal((await (await as(env, 'ATLAS.Presales')).go('/api/library/bids/b1/crm', { signed: false })).status, 401);
    const missing = world(HUBSPOT, { handler: async () => jsonRes({ error: 'Bid not found.' }, 404) }), r404 = await (await as(missing.env, 'ATLAS.Reviewer')).go('/api/library/bids/b1/crm');
    assert.equal(r404.status, 404); assert.equal(n.calls.length, 0, 'bid access first, no CRM call for a bid the caller cannot open');
    const none = world(HUBSPOT, { bid: { id: 'b1', opportunityRef: null } }), rn = await (await as(none.env, 'ATLAS.Presales')).go('/api/library/bids/b1/crm');
    assert.equal(rn.status, 404); assert.equal((await rn.json()).code, 'no_opportunity');
    const changed = world(HUBSPOT, { bid: { id: 'b1', opportunityRef: { provider: 'dynamics', id: 'x' } } }), rc = await (await as(changed.env, 'ATLAS.Presales')).go('/api/library/bids/b1/crm');
    assert.equal(rc.status, 409); assert.equal((await rc.json()).code, 'crm_changed'); assert.equal(n.calls.length, 0);
    const off = world({}), ro = await (await as(off.env, 'ATLAS.Presales')).go('/api/library/bids/b1/crm');
    assert.equal(ro.status, 503); assert.equal((await ro.json()).status, 'BLOCKED_EXTERNAL');
  });
  await withNet(() => jsonRes({ m: 'upstream-body HS-KEY-SECRET' }, 401), async n => {
    const { env } = world(HUBSPOT), pre = await as(env, 'ATLAS.Presales'), r = await pre.go('/api/library/bids/b1/crm'), text = await r.text();
    assert.equal(r.status, 502); assert.equal(JSON.parse(text).code, 'auth'); assertNoLeak(assert, [text, ...n.lines, ...pre.logs], ['HS-KEY-SECRET', 'upstream-body']);
  });
});

// ---- POST /api/library/bids/:id/crm-note ----
test('approve and send: exactly one addOpportunityNote call with the text the library built, result { ok, at }, audit line with who, ref, story ids and digest but never the text', async () => {
  const { env, library } = world(HUBSPOT);
  await withNet(() => jsonRes({ id: '9' }), async n => {
    const pre = await as(env, 'ATLAS.Presales'), r = await send(pre), j = await r.json();
    assert.equal(r.status, 200); assert.equal(j.ok, true); assert.match(j.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/); assert.deepEqual(Object.keys(j).sort(), ['at', 'ok']);
    assert.equal(n.calls.length, 1); assert.equal(noteWrites(n).length, 1); assert.match(noteWrites(n)[0].body, /NOTE-BODY-SENTINEL/); assert.match(noteWrites(n)[0].body, /"id":"55"/);
    const audit = pre.logs.filter(l => l.event === 'audit_crm_write');
    assert.equal(audit.length, 1); assert.equal(audit[0].reason, 'CRM_NOTE_SENT'); assert.match(audit[0].subj, /^[0-9a-f]{16}$/); assert.equal(audit[0].role, 'presales');
    assert.equal(audit[0].ref, 'hubspot:55'); assert.equal(audit[0].ids, 's1,s2'); assert.equal(audit[0].digest, DIGEST);
    assertNoLeak(assert, [pre.logs, n.lines], ['NOTE-BODY-SENTINEL']);
    const previews = library.calls.filter(c => /crm-note\/preview$/.test(new URL(c.request.url).pathname));
    assert.equal(previews.length, 1, 'the note is rebuilt by the library, never taken from the browser');
    assert.equal(previews[0].request.method, 'POST');
  });
});

test('approve and send: a body can only carry the digest: any note text the browser sends is ignored', async () => {
  const { env } = world(HUBSPOT);
  await withNet(() => jsonRes({ id: '9' }), async n => {
    const pre = await as(env, 'ATLAS.Presales'), r = await pre.go('/api/library/bids/b1/crm-note', { method: 'POST', body: JSON.stringify({ digest: DIGEST, text: 'BROWSER-TEXT', storyIds: ['x'], opportunityRef: { provider: 'hubspot', id: '999' } }) });
    assert.equal(r.status, 200); assert.doesNotMatch(noteWrites(n)[0].body, /BROWSER-TEXT/); assert.match(noteWrites(n)[0].url, /notes$/); assert.match(noteWrites(n)[0].body, /"id":"55"/); assert.doesNotMatch(noteWrites(n)[0].body, /"id":"999"/);
  });
});

test('approve and send: reviewer, presales and admin may; a plain user, an unsigned caller and a GET may not', async () => {
  const { env } = world(HUBSPOT);
  await withNet(() => jsonRes({ id: '9' }), async n => {
    for (const role of ['ATLAS.Reviewer', 'ATLAS.Presales', 'ATLAS.Admin']) assert.equal((await send(await as(env, role))).status, 200, role);
    assert.equal(n.calls.length, 3);
    const me = await as(env, null);
    assert.equal((await send(me)).status, 403); assert.equal((await send(me, DIGEST, { signed: false })).status, 401);
    assert.equal((await (await as(env, 'ATLAS.Presales')).go('/api/library/bids/b1/crm-note')).status, 404, 'GET is not the write');
    assert.equal(n.calls.length, 3);
  });
});

test('approve and send: origin and CSRF are checked first: no library read, no CRM call', async () => {
  const { env, library } = world(HUBSPOT);
  await withNet(null, async n => {
    const pre = await as(env, 'ATLAS.Presales'), before = library.calls.length;
    assert.equal((await send(pre, DIGEST, { csrf: false })).status, 403); assert.equal((await send(pre, DIGEST, { csrf: 'wrong' })).status, 403);
    assert.equal((await send(pre, DIGEST, { origin: 'https://evil.example' })).status, 403); assert.equal((await send(pre, DIGEST, { origin: false })).status, 403);
    assert.equal(n.calls.length, 0); assert.equal(library.calls.length, before);
  });
});

test('approve and send: CRM_WRITE_ENABLED must be exactly 1, else 503 naming the setting, with no library read, no CRM call and no rate-limit count', async () => {
  for (const flag of [undefined, '', '0', 'true', ' 1 x']) {
    const { env, library, itv } = world({ ...HUBSPOT, CRM_WRITE_ENABLED: flag });
    await withNet(null, async n => {
      const pre = await as(env, 'ATLAS.Presales'), before = library.calls.length, r = await send(pre), j = await r.json();
      assert.equal(r.status, 503, String(flag)); assert.equal(j.setting, 'CRM_WRITE_ENABLED'); assert.match(j.error, /CRM_WRITE_ENABLED/);
      assert.equal(n.calls.length, 0); assert.equal(library.calls.length, before); assert.equal(limitCalls(itv), 0);
    });
  }
  const rest = { CRM_PROVIDER: 'rest', CRM_WRITE_ENABLED: '1', CRM_REST_BASE: 'https://crm.acme.example/api', CRM_REST_ACCOUNTS_PATH: '/a', CRM_REST_OPPORTUNITIES_PATH: '/o', CRM_REST_TOKEN: 't', CRM_REST_FIELD_MAP: JSON.stringify({ accounts: { id: 'i', name: 'n' }, opportunities: { id: 'i', name: 'n' } }) };
  await withNet(null, async n => { assert.equal((await send(await as(world(rest).env, 'ATLAS.Presales'))).status, 503, 'REST is read only'); assert.equal(n.calls.length, 0); });
  await withNet(null, async n => { const r = await send(await as(world({ CRM_WRITE_ENABLED: '1' }).env, 'ATLAS.Presales')); assert.equal(r.status, 503); assert.equal((await r.json()).status, 'BLOCKED_EXTERNAL'); assert.equal(n.calls.length, 0); });
});

test('approve and send: the CRM tenant gate applies', async () => {
  await withNet(null, async n => {
    const { env } = world({ ...HUBSPOT, CRM_TENANT: 'cccccccc-0000-0000-0000-000000000003', ATLAS_TENANT_ISOLATION: undefined });
    const r = await send(await as(env, 'ATLAS.Presales', { sub: `${TID}:${OID}` }));
    assert.equal(r.status, 403); assert.equal((await r.json()).code, 'crm_tenant'); assert.equal(n.calls.length, 0);
  });
});

test('approve and send: a digest that is not what the library builds now is 409 stale: what was shown is what is sent, and nothing is spent or sent', async () => {
  const { env, itv } = world(HUBSPOT);
  await withNet(null, async n => {
    const pre = await as(env, 'ATLAS.Presales'), r = await send(pre, 'b'.repeat(64)), j = await r.json();
    assert.equal(r.status, 409); assert.equal(j.code, 'stale'); assert.equal(n.calls.length, 0); assert.equal(limitCalls(itv), 0);
    assert.equal(pre.logs.filter(l => l.event === 'audit_crm_write').length, 0, 'nothing was written, so nothing is audited as a write');
  });
});

test('approve and send: the digest must be present and 64 hex characters; the body is bounded JSON', async () => {
  const { env, library } = world(HUBSPOT);
  await withNet(null, async n => {
    const pre = await as(env, 'ATLAS.Presales'), before = library.calls.length;
    for (const body of ['{}', '{"digest":"abc"}', '{"digest":5}', '{"digest":"' + 'A'.repeat(64) + '"}', 'not json', '[]', '"x"', '{"digest":"' + 'a'.repeat(5000) + '"}'])
      assert.ok([400, 413].includes((await pre.go('/api/library/bids/b1/crm-note', { method: 'POST', body })).status), body.slice(0, 20));
    assert.equal(n.calls.length, 0); assert.equal(library.calls.length, before);
  });
});

test('approve and send: a library refusal (no shortlist, not the owner, purged) is relayed as is and nothing is sent', async () => {
  for (const [status, error] of [[409, 'No published story on the shortlist can be written to the CRM. Run the match first.'], [404, 'Bid not found.'], [403, 'The CRM is for pre-sales, reviewers and admins.']]) {
    const { env, itv } = world(HUBSPOT, { handler: async (r, p) => (/preview$/.test(p) ? jsonRes({ error }, status) : null) });
    await withNet(null, async n => {
      const r = await send(await as(env, 'ATLAS.Presales')), j = await r.json();
      assert.equal(r.status, status); assert.equal(j.error, error); assert.equal(n.calls.length, 0); assert.equal(limitCalls(itv), 0);
    });
  }
  const garbage = world(HUBSPOT, { handler: async (r, p) => (/preview$/.test(p) ? jsonRes({ text: 5, digest: DIGEST }) : null) });
  await withNet(null, async n => { assert.equal((await send(await as(garbage.env, 'ATLAS.Presales'))).status, 502); assert.equal(n.calls.length, 0); });
});

test('approve and send: rate limit crm-write is 20 per person per hour, spent before the call; a refused send makes no CRM call', async () => {
  const { LIMITS } = await import('../src/ratelimit.js');
  assert.equal(LIMITS.CRM_WRITE_HOUR, 20);
  const { env, itv } = world({ ...HUBSPOT, RL_CRM_WRITE_HOUR: '2' });
  await withNet(() => jsonRes({ id: '9' }), async n => {
    const pre = await as(env, 'ATLAS.Presales');
    assert.equal((await send(pre)).status, 200); assert.equal((await send(pre)).status, 200);
    const r = await send(pre);
    assert.equal(r.status, 429); assert.ok(Number(r.headers.get('retry-after')) >= 1); assert.equal(noteWrites(n).length, 2);
    assert.ok(pre.logs.some(e => e.event === 'rate_limited' && e.reason === 'RATE:CRM_WRITE'));
    assert.equal((await send(await as(env, 'ATLAS.Reviewer', { sub: 'second-person' }))).status, 200, 'another person has their own counter');
    assert.ok(limitCalls(itv) >= 3);
  });
  const reads = world({ ...HUBSPOT, RL_CRM_HOUR: '1' });
  await withNet(null, async () => {
    const pre = await as(reads.env, 'ATLAS.Presales');
    assert.equal((await pre.go('/api/library/bids/b1/crm')).status, 200); assert.equal((await pre.go('/api/library/bids/b1/crm')).status, 429);
    assert.equal((await send(pre)).status, 200, 'the write has its own bucket');
  });
});

test('approve and send: a CRM failure is one call, never retried, the code only, and the failure is audited', async () => {
  for (const [status, code, http] of [[500, 'upstream', 502], [503, 'upstream', 502], [429, 'rate_limited', 429], [401, 'auth', 502], [403, 'forbidden', 502]]) {
    const { env } = world(HUBSPOT);
    await withNet(() => jsonRes({ m: 'upstream-body HS-KEY-SECRET NOTE-BODY-SENTINEL' }, status, { 'Retry-After': '0' }), async n => {
      const pre = await as(env, 'ATLAS.Presales'), r = await send(pre), text = await r.text(), j = JSON.parse(text);
      assert.equal(r.status, http, String(status)); assert.equal(j.code, code); assert.equal(j.ok, false); assert.equal(n.calls.length, 1, 'no automatic retry');
      assertNoLeak(assert, [text, ...n.lines, ...pre.logs], ['HS-KEY-SECRET', 'upstream-body', 'NOTE-BODY-SENTINEL', 'hubapi']);
      const audit = pre.logs.filter(l => l.event === 'audit_crm_write'); assert.equal(audit.length, 1); assert.equal(audit[0].reason, 'CRM_NOTE_FAILED'); assert.equal(audit[0].digest, DIGEST);
    });
  }
});

test('no route lets an API caller, an MCP caller or a tool reach the write: the write is only in the signed-in Worker path', async () => {
  const src = dir => readdirSync(new URL('../src/' + dir, import.meta.url), { withFileTypes: true }).flatMap(e => (e.isDirectory() ? src(dir + e.name + '/') : [dir + e.name]));
  const users = src('').filter(f => f.endsWith('.js')).filter(f => /addOpportunityNote|crm-note|connectors\/routes/.test(readFileSync(new URL('../src/' + f, import.meta.url), 'utf8')));
  const known = new Set(['app.js', 'bids.js', 'connectors/routes.js', 'connectors/dynamics.js', 'connectors/salesforce.js', 'connectors/hubspot.js', 'connectors/odoo.js', 'connectors/rest.js', 'connectors/index.js']);
  assert.deepEqual(users.filter(f => !known.has(f)), [], 'only these files may mention the CRM write');
  for (const f of ['api-v1.js', 'api-caller.js', 'api-wiring.js', 'mcp.js']) assert.doesNotMatch(readFileSync(new URL('../src/' + f, import.meta.url), 'utf8'), /addOpportunityNote|crm-note|crmNoteSendPlan/, f);
});
