// ATL-46 step 5: GET and PUT /api/admin/switches. Verified admin of the operator tenant, CSRF on the write, strict validation, no self-block, audited, exempt from READ_ONLY
// (so an operator can turn read-only off again) and nothing else exempted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sqlOf } from './hold.js';
import { tuning, SWITCH_TTL_MS } from '../src/switches.js';
import { LIMITS } from '../src/ratelimit.js';
import { TARGETS } from '../src/egress.js';
import { world, as, TID, BY } from './switch-world.js';

const P = '/api/admin/switches';
const OTHER = 'dddddddd-0000-4000-8000-000000000004', HEX = 'abcdef0123456789';
// The PUT carries the updatedAt the admin saw (M3). `put` reads it first, as the panel does; `putRaw` sends exactly the body given.
const putRaw = (me, body, extra = {}) => me.go(P, { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body), ...extra });
const put = async (me, body, extra = {}) => {
  if (!body || typeof body !== 'object' || Array.isArray(body) || 'updatedAt' in body) return putRaw(me, body, extra);
  const g = await me.go(P); const seen = g.status === 200 ? (await g.json()).updatedAt : null;
  return putRaw(me, { ...body, updatedAt: seen }, extra);
};
const audit = w => { const l = w.libs.get('global'); return l ? sqlOf(l).exec('SELECT actor, action, detail FROM audit ORDER BY seq').toArray().filter(a => a.action === 'kill switch changed') : []; };
const reset = () => { tuning.now = () => Date.now(); tuning.ttlMs = SWITCH_TTL_MS; };
const knownNames = () => [...new Set(Object.entries(TARGETS).filter(([, t]) => t.group !== 'auth').flatMap(([n, t]) => [n, ...(t.family ? [t.family] : [])]))];
const by = (j, key) => j.switches.find(s => s.key === key);

test('access: a non-admin gets 403 on both verbs; an admin of another tenant 403 AI_KEYS_SCOPE-style; the shape is 404; no write happens', async () => {
  const w = world();
  for (const role of ['ATLAS.Presales', 'ATLAS.Reviewer', null]) {
    const me = await as(w.env, role);
    assert.equal((await me.go(P)).status, 403, String(role)); assert.equal((await put(me, { ai_off: true })).status, 403);
  }
  const foreign = await as(w.env, 'ATLAS.Admin', OTHER);
  for (const r of [await foreign.go(P), await put(foreign, { ai_off: true })]) { assert.equal(r.status, 403); assert.equal((await r.json()).code, 'SWITCHES_SCOPE'); }
  const me = await as(w.env, 'ATLAS.Admin');
  assert.equal((await me.go(P + '/x')).status, 404); assert.equal((await me.go(P, { method: 'POST', body: '{}' })).status, 404); assert.equal((await me.go(P, { method: 'DELETE' })).status, 404);
  assert.equal(audit(w).length, 0);
  const local = world({ ATLAS_TENANT_ISOLATION: 'local-synthetic', ATLAS_SYSTEM_TENANT: '' });
  assert.equal((await (await as(local.env, 'ATLAS.Admin')).go(P)).status, 200, 'the no-Entra sandbox keeps one blank tenant');
});

test('PUT refuses a missing CSRF token or a foreign Origin before anything is stored', async () => {
  const w = world(), me = await as(w.env, 'ATLAS.Admin');
  for (const bad of [{ csrf: false }, { origin: 'https://evil.example' }, { csrf: 'x'.repeat(64) }]) assert.equal((await put(me, { ai_off: true }, bad)).status, 403);
  assert.equal(audit(w).length, 0);
});

test('GET lists every switch with env, stored and effective state and the source; env-forced switches are locked', async () => {
  const w = world({ ATLAS_AI_OFF: '1', ATLAS_EGRESS_OFF: 'teams' }); await w.setStored({ ai_off: true, read_only: true, egress_off: ['crm'], blocked_subs: [HEX] });
  const me = await as(w.env, 'ATLAS.Admin'), r = await me.go(P), j = await r.json();
  assert.equal(r.status, 200); assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.deepEqual(j.switches.map(s => s.key), ['read_only', 'ai_off', 'external_off', 'inbound_off', 'egress_off', 'blocked_subs']);
  assert.deepEqual([by(j, 'ai_off').env, by(j, 'ai_off').stored, by(j, 'ai_off').effective, by(j, 'ai_off').source, by(j, 'ai_off').locked], [true, true, true, 'both', true]);
  assert.deepEqual([by(j, 'read_only').env, by(j, 'read_only').stored, by(j, 'read_only').source, by(j, 'read_only').locked], [false, true, 'stored', false]);
  assert.deepEqual([by(j, 'external_off').effective, by(j, 'external_off').source], [false, 'off']);
  const eg = by(j, 'egress_off'); assert.deepEqual([eg.env, eg.stored, eg.effective, eg.kind], [['teams'], ['crm'], ['crm', 'teams'], 'list']); assert.ok(eg.known.includes('hindsight') && eg.known.includes('crm'));
  assert.deepEqual(by(j, 'blocked_subs').stored, [HEX]);
  assert.ok(!eg.known.includes('entra') && !eg.known.includes('teams-openid'), 'auth targets are never offered');
  assert.equal(j.ttlSeconds, 15); assert.equal(typeof j.updatedAt, 'number'); assert.ok(by(j, 'ai_off').stops.length > 20, 'each switch says what it stops');
  assert.ok(!JSON.stringify(j).includes('@'), 'no address in the answer');
});

test('PUT sets stored switches: answers the new state, audits one row per change with the admin pseudonym, logs kill_switch lines with names only, refreshes this isolate at once', async () => {
  const w = world(), me = await as(w.env, 'ATLAS.Admin');
  const r = await put(me, { read_only: true, egress_off: ['crm', 'hindsight'] }), j = await r.json();
  assert.equal(r.status, 200); assert.equal(by(j, 'read_only').effective, true); assert.equal(by(j, 'read_only').source, 'stored'); assert.deepEqual(by(j, 'egress_off').stored, ['crm', 'hindsight']);
  const rows = audit(w); assert.equal(rows.length, 1); assert.match(rows[0].actor, /^[0-9a-f]{32}$/); assert.match(rows[0].detail, /read_only off->on/); assert.match(rows[0].detail, /egress_off 0->2/);
  const lines = me.logs.filter(e => e.event === 'kill_switch' && /^STORED_/.test(e.reason)).map(e => e.reason).sort();
  assert.deepEqual(lines, ['STORED_EGRESS_OFF_ON', 'STORED_READ_ONLY_ON']);
  assert.ok(!JSON.stringify(me.logs).includes('hindsight'), 'names of the switches only, not their values');
  assert.equal((await me.go('/api/library', { method: 'POST', body: '{}' })).status, 503, 'the handling isolate is read-only at once, not after the TTL');
  const again = await put(me, { read_only: true }); assert.equal(again.status, 200); assert.equal(audit(w).length, 1, 'no change, no audit row');
  assert.equal(me.logs.filter(e => e.reason === 'STORED_READ_ONLY_ON').length, 1, 'no change, no log line');
});

test('turning read-only back off works while read-only is stored (the exemption) and an env switch cannot be cleared this way', async () => {
  const w = world({ ATLAS_AI_OFF: '1' }), me = await as(w.env, 'ATLAS.Admin');
  await put(me, { read_only: true, ai_off: true });
  assert.equal((await me.go('/api/library', { method: 'POST', body: '{}' })).status, 503);
  const off = await put(me, { read_only: false, ai_off: false }), j = await off.json();
  assert.equal(off.status, 200, 'the switch route itself is not refused by read-only');
  assert.equal(by(j, 'read_only').effective, false); assert.equal(by(j, 'ai_off').effective, true, 'env on stays on'); assert.equal(by(j, 'ai_off').stored, false);
  assert.notEqual((await me.go('/api/library', { method: 'POST', body: '{}' })).status, 503, 'read-only is lifted');
  assert.equal((await me.go('/api/sheet/draft', { method: 'POST', body: '{"project":{}}' })).status, 503, 'ai-off from the env still refuses');
});

test('only the switch route is exempt from read-only: every other admin write is still refused', async () => {
  const w = world({ ATLAS_READ_ONLY: '1', OPENAI_API_KEY: 'sk-test-env-not-real-CCCCCCCCCCCCCCCCCCCC' }), me = await as(w.env, 'ATLAS.Admin');
  assert.equal((await put(me, { ai_off: true })).status, 200);
  for (const [method, path] of [['PUT', '/api/admin/ai/providers/openai/key'], ['DELETE', '/api/admin/ai/providers/openai/key'], ['POST', '/api/admin/ai/providers/openai/test'], ['POST', '/api/library'], ['POST', P], ['PATCH', P]]) {
    const r = await me.go(path, { method, body: '{}' }); assert.equal(r.status, 503, method + ' ' + path); assert.equal((await r.json()).code, 'READ_ONLY');
  }
  assert.equal((await me.go(P)).status, 200, 'a GET was never gated');
});

test('the switch route is not an AI route: it works while ai-off is on, and ai-off still refuses the AI admin routes', async () => {
  const w = world({ ATLAS_AI_OFF: '1' }), me = await as(w.env, 'ATLAS.Admin');
  assert.equal((await put(me, { inbound_off: true })).status, 200);
  assert.equal((await me.go('/api/admin/ai/providers/openai/test', { method: 'POST', body: '{}' })).status, 503);
});

test('validation: unknown egress names are 400 with the known list; blocked_subs must be 12 to 64 hex; flags are booleans; nothing is stored', async () => {
  const w = world(), me = await as(w.env, 'ATLAS.Admin');
  const bad = await put(me, { egress_off: ['hindsight', 'nope'] }), bj = await bad.json();
  assert.equal(bad.status, 400); assert.equal(bj.code, 'bad_egress'); assert.ok(bj.known.includes('hindsight') && bj.known.includes('graph'));
  for (const body of [{ egress_off: ['entra'] }, { blocked_subs: ['short'] }, { blocked_subs: ['g'.repeat(16)] }, { blocked_subs: ['a'.repeat(65)] }, { ai_off: 'yes' }, { read_only: 1 }, { egress_off: 'crm' }, {}, { nope: true }, [], 'x', '{"ai_off": tru']) {
    const r = await put(me, body); assert.equal(r.status, 400, JSON.stringify(body));
  }
  assert.equal((await put(me, 'x'.repeat(40000))).status, 413);
  for (const name of Object.keys(TARGETS).filter(k => TARGETS[k].group !== 'auth')) assert.equal((await put(me, { egress_off: [name] })).status, 200, name);
  assert.equal(audit(w).length > 0, true); assert.deepEqual((await (await me.go(P)).json()).switches.find(s => s.key === 'blocked_subs').stored, []);
});

test('an admin cannot block their own pseudonym (full key, the 16-character log value or a 12-character prefix); another subject can be blocked', async () => {
  const w = world(), me = await as(w.env, 'ATLAS.Admin');
  const key = (await (await me.go('/api/bootstrap')).json()).identity.subjectKey;
  for (const mine of [key, key.slice(0, 16), key.slice(0, 12).toUpperCase()]) {
    const r = await put(me, { blocked_subs: [HEX, mine] }); assert.equal(r.status, 400, mine); assert.equal((await r.json()).code, 'SELF_BLOCK');
  }
  assert.deepEqual((await (await me.go(P)).json()).switches.find(s => s.key === 'blocked_subs').stored, [], 'nothing was stored');
  const ok = await put(me, { blocked_subs: [HEX, 'ffffffffffff'] }); assert.equal(ok.status, 200);
  assert.deepEqual(by(await ok.json(), 'blocked_subs').stored, ['abcdef0123456789', 'ffffffffffff']);
  void BY; void TID;
});

test('a store that does not answer: GET and PUT say so (503) and never claim a change; nothing else breaks', async () => {
  const w = world(), me = await as(w.env, 'ATLAS.Admin'), prev = console.log; console.log = () => {};
  try {
    w.hooks.switchRead = () => { throw new Error('down'); };
    const g = await me.go(P); assert.equal(g.status, 503); assert.equal((await g.json()).code, 'SWITCH_STORE');
    const orig = w.env.LIBRARY.get; w.env.LIBRARY.get = name => { const s = orig(name); return { fetch: r => (r.method === 'POST' ? Promise.reject(new Error('down')) : s.fetch(r)) }; };
    const p = await put(me, { ai_off: true }); assert.equal(p.status, 503); assert.equal((await p.json()).code, 'SWITCH_STORE');
    assert.equal(me.logs.filter(e => e.event === 'kill_switch' && /^STORED_/.test(e.reason)).length, 0, 'no change line for a change that did not happen');
    assert.equal((await me.go('/api/bootstrap')).status, 200);
  } finally { console.log = prev; reset(); }
});

test('bootstrap: an admin gets securityFlags (effective, by name, as the runbook says); a consultant does not', async () => {
  const w = world({ ATLAS_CSP: 'report-only' }); await w.setStored({ ai_off: true, egress_off: ['crm'] });
  const admin = await as(w.env, 'ATLAS.Admin'), user = await as(w.env, 'ATLAS.Presales');
  const a = await (await admin.go('/api/bootstrap')).json(), u = await (await user.go('/api/bootstrap')).json();
  assert.deepEqual(a.securityFlags, ['ATLAS_AI_OFF', 'ATLAS_EGRESS_OFF', 'ATLAS_CSP:report-only']);
  assert.equal(Object.hasOwn(u, 'securityFlags'), false); assert.equal(Object.hasOwn(u, 'switchAdmin'), false);
  assert.equal(a.switchAdmin, true, 'the page shows the Kill switches tab to this admin');
  assert.ok(!JSON.stringify(a.securityFlags).includes('crm'), 'names, never values');
  const clean = await (await (await as(world().env, 'ATLAS.Admin')).go('/api/bootstrap')).json();
  assert.deepEqual(clean.securityFlags, [], 'an admin of a clean deployment gets an empty list');
});

// ---- review round: M3 (lost update), L7 (body cap), L6 (rate limit) ----
test('M3: a PUT must carry the updatedAt the admin saw; a stale one is 409 stale and stores nothing, a fresh one goes through', async () => {
  const w = world(), me = await as(w.env, 'ATLAS.Admin'), seen = async () => (await (await me.go(P)).json()).updatedAt;
  assert.equal(await seen(), null, 'nothing stored yet');
  const u0 = await seen();
  assert.equal((await putRaw(me, { ai_off: true })).status, 400, 'no updatedAt at all is refused');
  assert.equal((await putRaw(me, { ai_off: true, updatedAt: 'x' })).status, 400);
  assert.equal((await putRaw(me, { updatedAt: null })).status, 400, 'the stamp alone changes nothing');
  assert.equal(audit(w).length, 0);
  const first = await putRaw(me, { ai_off: true, updatedAt: u0 }); assert.equal(first.status, 200);
  const u1 = (await first.json()).updatedAt; assert.ok(Number.isFinite(u1)); assert.equal(u1, await seen(), 'the answer carries the stamp a later GET shows');
  // A second admin saved from the same view: their list would overwrite the first admin's change.
  const lost = await putRaw(me, { read_only: true, updatedAt: u0 }), lj = await lost.json();
  assert.equal(lost.status, 409); assert.equal(lj.code, 'stale'); assert.match(lj.error, /reload/i);
  assert.equal(audit(w).length, 1, 'nothing was written by the stale request');
  assert.equal(by(await (await me.go(P)).json(), 'read_only').stored, false);
  assert.equal((await putRaw(me, { read_only: true, updatedAt: u1 })).status, 200);
  const u2 = await seen(); assert.ok(u2 > u1, 'two saves in one millisecond still move the stamp');
  const same = await putRaw(me, { read_only: true, updatedAt: u2 }); assert.equal(same.status, 200, 'a save that changes nothing');
  assert.equal((await same.json()).updatedAt, u2, 'and leaves the stamp as the store has it');
  assert.equal((await putRaw(me, { ai_off: false, updatedAt: u1 })).status, 409, 'the old stamp is stale for good');
});

test('L7: the body cap fits the validator maximum (200 blocked entries of 64 characters plus every known outbound target)', async () => {
  const w = world(), me = await as(w.env, 'ATLAS.Admin');
  const blocked = Array.from({ length: 200 }, (_, i) => String(i + 1).padStart(4, '0').repeat(16)), body = { blocked_subs: blocked, egress_off: knownNames() };
  assert.ok(JSON.stringify(body).length > 4096, 'larger than the old cap');
  const r = await put(me, body); assert.equal(r.status, 200);
  assert.equal(by(await r.json(), 'blocked_subs').stored.length, 200);
  assert.equal((await put(me, 'x'.repeat(40000))).status, 413);
});

test('L6: the PUT spends the per-admin switches budget (30 per hour, RL_SWITCHES_HOUR overrides), then 429; reading is free', async () => {
  assert.equal(LIMITS.SWITCHES_HOUR, 30);
  const w = world({ RL_SWITCHES_HOUR: '2' }), me = await as(w.env, 'ATLAS.Admin');
  assert.equal((await put(me, { ai_off: true })).status, 200); assert.equal((await put(me, { ai_off: false })).status, 200);
  const third = await put(me, { ai_off: true }); assert.equal(third.status, 429); assert.ok(Number(third.headers.get('retry-after')) >= 1);
  assert.equal((await me.go(P)).status, 200); assert.equal(by(await (await me.go(P)).json(), 'ai_off').stored, false, 'the refused write stored nothing');
  assert.ok(me.logs.some(l => l.event === 'rate_limited' && l.bucket === 'switches'));
  assert.equal((await putRaw(me, '{"nope":1}')).status, 400, 'a malformed body is refused before it costs budget');
});

test('L5: an admin of another tenant, and anyone who is not an admin, gets neither the switchAdmin flag (no tab) nor securityFlags in bootstrap', async () => {
  const w = world({ ATLAS_CSP: 'report-only' }); await w.setStored({ ai_off: true });
  for (const [who, role, tid] of [['admin of another tenant', 'ATLAS.Admin', OTHER], ['presales', 'ATLAS.Presales', TID], ['reviewer', 'ATLAS.Reviewer', TID]]) {
    const b = await (await (await as(w.env, role, tid)).go('/api/bootstrap')).json();
    assert.equal(Object.hasOwn(b, 'securityFlags'), false, who); assert.equal(Object.hasOwn(b, 'switchAdmin'), false, who);
  }
  const op = await (await (await as(w.env, 'ATLAS.Admin')).go('/api/bootstrap')).json();
  assert.equal(op.switchAdmin, true); assert.ok(Array.isArray(op.securityFlags));
  const local = world({ ATLAS_TENANT_ISOLATION: 'local-synthetic', ATLAS_SYSTEM_TENANT: '' });
  assert.equal((await (await (await as(local.env, 'ATLAS.Admin')).go('/api/bootstrap')).json()).switchAdmin, true, 'the no-Entra sandbox has one blank tenant: its admin is the operator');
});
