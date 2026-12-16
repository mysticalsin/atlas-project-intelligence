// ATL-46 step 3: the Worker `fetch` and `scheduled` entry points see the stored kill switches. Every case of kill-switches.test.js runs twice, once with the
// switch in the environment and once stored, and must stop the same things. A stored switch is set through the store's own word, as the admin route does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handle, scheduled } from '../src/app.js';
import { tuning, SWITCH_TTL_MS, resetSwitchCache } from '../src/switches.js';
import { world, as, setupNet, TID, ORIGIN } from './switch-world.js';

const reset = () => { tuning.now = () => Date.now(); tuning.ttlMs = SWITCH_TTL_MS; tuning.timeoutMs = 1000; tuning.retryMs = 5000; };
// mode env: the variable in env. mode stored: set through the operator store before the first request of this isolate.
async function mk(mode, key, value, extra = {}) {
  const ENVVAR = { read_only: 'ATLAS_READ_ONLY', ai_off: 'ATLAS_AI_OFF', external_off: 'ATLAS_EXTERNAL_OFF', inbound_off: 'ATLAS_INBOUND_OFF', egress_off: 'ATLAS_EGRESS_OFF', blocked_subs: 'ATLAS_BLOCKED_SUBS' }[key];
  const w = world(mode === 'env' ? { [ENVVAR]: Array.isArray(value) ? value.join(',') : value === true ? '1' : value, ...extra } : extra);
  if (mode === 'stored') await w.setStored({ [key]: value });
  return w;
}
const MODES = ['env', 'stored'];
const MUTATIONS = [['/api/library', '{}'], ['/api/memory/settings', '{}'], ['/api/checkpoint/discard', ''], ['/api/sheet/draft', '{}'], ['/api/jev/classify', '{"project":{}}']];
const voiceCalls = w => w.env.INTERVIEW.calls.filter(c => new URL(c.request.url).pathname === '/api/voice').length;

for (const mode of MODES) {
  test(`[${mode}] read-only: every mutation and every new interview answers 503, reads keep working, bootstrap says readOnly`, async () => {
    const w = await mk(mode, 'read_only', true), me = await as(w.env, 'ATLAS.Presales');
    for (const [path, body] of MUTATIONS) {
      const r = await me.go(path, { method: 'POST', body: body || undefined });
      assert.equal(r.status, 503, path); assert.equal(r.headers.get('retry-after'), '300'); assert.equal((await r.json()).code, 'READ_ONLY');
    }
    const voice = await me.go('/api/voice', { headers: { Upgrade: 'websocket', Origin: ORIGIN } });
    assert.equal(voice.status, 503); assert.equal(voiceCalls(w), 0);
    assert.equal((await me.go('/')).status, 200);
    assert.equal((await (await me.go('/api/bootstrap')).json()).readOnly, true);
    assert.ok(me.logs.some(e => e.event === 'kill_switch' && e.reason === 'READ_ONLY'));
  });

  test(`[${mode}] ai-off: model routes and interview start refuse politely, bootstrap says aiOff, reading still works`, async () => {
    const w = await mk(mode, 'ai_off', true, { AI: { toMarkdown: async () => ({ format: 'markdown', data: 'x' }), run: async () => ({ response: '{}' }) } }), me = await as(w.env, 'ATLAS.Presales');
    for (const path of ['/api/sheet/draft', '/api/jev/classify']) {
      const r = await me.go(path, { method: 'POST', body: '{"project":{}}' }); assert.equal(r.status, 503, path); assert.equal((await r.json()).code, 'AI_OFF');
    }
    const v = await me.go('/api/voice', { headers: { Upgrade: 'websocket', Origin: ORIGIN } });
    assert.equal(v.status, 503); assert.match((await v.json()).error, /Interviews are paused/); assert.equal(voiceCalls(w), 0);
    assert.equal((await (await me.go('/api/bootstrap')).json()).aiOff, true);
  });

  test(`[${mode}] blocked subjects: the listed pseudonym (full key or the 16-character log value) gets 403, everyone else is untouched`, async () => {
    const probe = await as(world().env, 'ATLAS.Presales'), subjectKey = (await (await probe.go('/api/bootstrap')).json()).identity.subjectKey;
    for (const entry of [subjectKey, subjectKey.slice(0, 16)]) {
      const w = await mk(mode, 'blocked_subs', [entry]), me = await as(w.env, 'ATLAS.Presales');
      for (const path of ['/', '/api/bootstrap', '/api/library']) { const r = await me.go(path); assert.equal(r.status, 403, entry + path); assert.equal((await r.json()).code, 'BLOCKED'); }
      assert.ok(me.logs.some(e => e.event === 'subject_blocked' && e.subj === subjectKey.slice(0, 16)));
      const other = await as(w.env, 'ATLAS.Presales', 'dddddddd-0000-4000-8000-000000000004'); assert.equal((await other.go('/api/bootstrap')).status, 200);
    }
  });

  test(`[${mode}] external-off: the confirmation paths answer 403 for internal users and the external role alike`, async () => {
    const w = await mk(mode, 'external_off', true, { EXTERNAL_EMAILS: 'ext@example.com' }), me = await as(w.env, 'ATLAS.Presales');
    for (const path of ['/confirm', '/api/library/confirmations/x']) { const r = await me.go(path); assert.equal(r.status, 403, path); assert.equal((await r.json()).code, 'EXTERNAL_OFF'); }
    assert.equal((await me.go('/')).status, 200);
  });

  test(`[${mode}] inbound-off: triggers, DNA push and the Teams bot answer 503 before any secret is compared`, async () => {
    const w = await mk(mode, 'inbound_off', true, { TRIGGER_SECRET: 't'.repeat(16), DIRECTORY_PUSH_SECRET: 'd'.repeat(16), DIRECTORY_PUSH: 'on' }), logs = [];
    for (const [path, method] of [['/api/triggers', 'POST'], ['/api/directory/push', 'POST'], ['/api/teams/messages', 'POST'], ['/teams/tab', 'GET']]) {
      for (const auth of [{}, { Authorization: 'Bearer ' + 't'.repeat(16) }, { Authorization: 'Bearer wrong' }]) {
        const r = await handle(new Request(ORIGIN + path, { method, body: method === 'POST' ? '{}' : undefined, headers: auth }), w.env, '', { log: l => logs.push(JSON.parse(l)) });
        assert.equal(r.status, 503, path); assert.equal((await r.json()).code, 'INBOUND_OFF');
      }
    }
    assert.ok(logs.some(e => e.event === 'inbound_off') && !logs.some(e => e.event === 'bearer_fail'));
  });

  test(`[${mode}] egress-off: a named outbound target sends nothing and answers the refusal code; other targets still go`, async () => {
    const net = setupNet();
    try {
      const w = await mk(mode, 'egress_off', ['ai-keys'], { OPENAI_API_KEY: 'sk-test-env-not-real-CCCCCCCCCCCCCCCCCCCC' }), me = await as(w.env, 'ATLAS.Admin');
      const r = await me.go('/api/admin/ai/providers/openai/test', { method: 'POST', body: '{}' });
      assert.equal(r.status, 200); assert.deepEqual((await r.json()).code, 'upstream');
      assert.equal(net.calls.length, 0, 'no request left the Worker');
      const ctl = world({ OPENAI_API_KEY: 'sk-test-env-not-real-CCCCCCCCCCCCCCCCCCCC' }), me2 = await as(ctl.env, 'ATLAS.Admin');
      await me2.go('/api/admin/ai/providers/openai/test', { method: 'POST', body: '{}' });
      assert.equal(net.calls.length, 1, 'control: with the switch off the probe does go out');
    } finally { net.restore(); }
  });
}

test('an environment switch that is on cannot be turned off by storage; storage can add the others', async () => {
  const w = world({ ATLAS_AI_OFF: '1' }); await w.setStored({ ai_off: false, read_only: true });
  const me = await as(w.env, 'ATLAS.Presales');
  assert.equal((await me.go('/api/sheet/draft', { method: 'POST', body: '{"project":{}}' })).status, 503);
  const b = await (await me.go('/api/bootstrap')).json(); assert.equal(b.aiOff, true); assert.equal(b.readOnly, true);
});

test('a stored change reaches another isolate within the TTL and the same isolate at once (injected clock)', async () => {
  const c = { t: 5_000_000 }; tuning.now = () => c.t;
  try {
    const a = world(), b = world(); b.libs.set('global', a.libFor('global')); // two isolates (their own caches), one store
    const meA = await as(a.env, 'ATLAS.Presales'), meB = await as(b.env, 'ATLAS.Presales');
    assert.equal((await (await meA.go('/api/bootstrap')).json()).readOnly, undefined); assert.equal((await (await meB.go('/api/bootstrap')).json()).readOnly, undefined);
    await a.setStored({ read_only: true });
    c.t += SWITCH_TTL_MS - 1; assert.equal((await (await meB.go('/api/bootstrap')).json()).readOnly, undefined, 'not yet, inside the TTL');
    c.t += 1; assert.equal((await (await meB.go('/api/bootstrap')).json()).readOnly, true, 'at the TTL');
    assert.ok(SWITCH_TTL_MS + 5000 < 60_000, 'worst lag is under a minute');
  } finally { reset(); }
});

test('a store that fails never fails a request and never removes a switch that was on', async () => {
  const c = { t: 7_000_000 }; tuning.now = () => c.t; const prev = console.log; console.log = () => {};
  try {
    const w = world(); await w.setStored({ read_only: true });
    const me = await as(w.env, 'ATLAS.Presales');
    assert.equal((await me.go('/api/library', { method: 'POST', body: '{}' })).status, 503);
    w.hooks.switchRead = () => { throw new Error('store down'); };
    c.t += SWITCH_TTL_MS * 2;
    assert.equal((await me.go('/api/library', { method: 'POST', body: '{}' })).status, 503, 'fail-static: still read-only');
    assert.equal((await me.go('/api/bootstrap')).status, 200, 'and a read still answers');
    const none = world(); none.hooks.switchRead = () => { throw new Error('store down'); };
    assert.equal((await (await (await as(none.env, 'ATLAS.Presales')).go('/api/bootstrap')).json()).readOnly, undefined, 'no last known value: env only');
  } finally { console.log = prev; reset(); }
});

// ---- the cron ----
async function cron(mode) {
  const w = await mk(mode, 'read_only', true), seen = [];
  const lib = w.env.LIBRARY, wrapped = { idFromName: lib.idFromName, get: name => ({ fetch: async r => { const p = new URL(r.url).pathname; if (p !== '/api/library/kill-switches') seen.push(p); return lib.get(name).fetch(r); } }) };
  const waits = []; await scheduled({}, { ...w.env, LIBRARY: wrapped }, { waitUntil: p => waits.push(p) }); await Promise.all(waits);
  return seen;
}
test('scheduled: a stored read-only switch makes the daily cron verify the chain instead of scanning, exactly as the env switch does', async () => {
  const env = await cron('env'), stored = await cron('stored');
  assert.deepEqual(env, ['/api/library/verify-chain']); assert.deepEqual(stored, env);
  const w = world(), seen = []; const lib = w.env.LIBRARY;
  const waits = []; await scheduled({}, { ...w.env, LIBRARY: { idFromName: lib.idFromName, get: name => ({ fetch: async r => { const p = new URL(r.url).pathname; if (p !== '/api/library/kill-switches') seen.push(p); return lib.get(name).fetch(r); } }) } }, { waitUntil: p => waits.push(p) });
  await Promise.all(waits); assert.deepEqual(seen, ['/api/library/scan-stale'], 'control: no switch, the normal scan');
});

// ---- the two Worker doors that do not go through the browser session: SCIM and the bearer read API ----
import { KEY as APIKEY, delegated, appToken } from './api-helpers.js';
import { TID as ETID, OID as EOID, ORIGIN as EORIGIN, directEnv, network, mkDeps, run, hexLibrary, libraryNamespace } from './wire-helpers.js';
import { isSwitchRead } from './switch-skip.js';
const stub = (inner, stored) => ({ requests: inner.requests, idFromName: inner.idFromName, get: name => ({ fetch: r => (isSwitchRead(r) ? new Response(JSON.stringify({ switches: stored }), { headers: { 'content-type': 'application/json' } }) : inner.get(name).fetch(r)) }) });

test('SCIM: a stored inbound-off answers 503 before the bearer check, like the env switch; with nothing stored the door works', async () => {
  const SCIM_TOKEN = 'scim-test-token-0123456789-abcdefghijklmnop-not-real', lib = await hexLibrary();
  const mkEnv = stored => { resetSwitchCache(); const env = directEnv({ IDENTITY_SOURCE: 'entra', SCIM_ENABLED: '1', SCIM_TOKEN, SCIM_TENANT: ETID, ATLAS_SYSTEM_TENANT: ETID }); env.LIBRARY = stub(libraryNamespace(lib, env), stored); return env; };
  const call = (env, token) => run(new Request(EORIGIN + '/scim/v2/ServiceProviderConfig', { headers: token ? { authorization: 'Bearer ' + token } : {} }), env, mkDeps(network({ keys: [APIKEY] })));
  for (const token of [SCIM_TOKEN, 'wrong', null]) { const r = await call(mkEnv({ inbound_off: true }), token); assert.equal(r.status, 503, String(token)); }
  assert.equal((await call(mkEnv({}), SCIM_TOKEN)).status, 200, 'control');
  assert.equal((await call(mkEnv({}), 'wrong')).status, 401, 'control: the bearer check still runs when nothing is stored');
});

test('bearer read API and MCP: a stored blocked subject is refused 403 on the bearer path; another caller is not', async () => {
  const lib = await hexLibrary(), key = await crypto.subtle.importKey('raw', new TextEncoder().encode('synthetic-log-salt'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const subj = Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${ETID}:${EOID}`))).toString('hex').slice(0, 32);
  const mkEnv = stored => { resetSwitchCache(); const env = directEnv({ IDENTITY_SOURCE: 'entra', ENTRA_CLIENT_SECRET: undefined, SESSION_SECRET: undefined, ATLAS_SYSTEM_TENANT: ETID }); env.LIBRARY = stub(libraryNamespace(lib, env), stored); return env; };
  const api = (token, path = '/api/v1/stories') => run(new Request(EORIGIN + path, { headers: { authorization: 'Bearer ' + token } }), mkEnv({ blocked_subs: [subj.slice(0, 16)] }), mkDeps(network({ keys: [APIKEY] })));
  assert.equal((await api(await delegated())).status, 403);
  assert.equal((await api(await appToken())).status, 200, 'another caller is not affected');
  const ctl = await run(new Request(EORIGIN + '/api/v1/stories', { headers: { authorization: 'Bearer ' + await delegated() } }), mkEnv({}), mkDeps(network({ keys: [APIKEY] })));
  assert.equal(ctl.status, 200, 'control: nothing stored');
});
