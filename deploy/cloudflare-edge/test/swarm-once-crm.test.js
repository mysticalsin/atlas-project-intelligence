// swarm/once: exactly-once CRM write-back (ATL-123), through the real Worker `handle` and the real library object (bids.js on SQLite).
// Invariant: an approved CRM note reaches the CRM at most once. Two approvals of the same note (two tabs, a double submit, a client retry
// while the first is in flight, a retry after the CRM accepted but ATLAS could not record it, a retry after an answer that leaves the outcome
// unknown) never write it twice while the send lock is held; a note is written only on an approval of the digest the library builds now.
// The CRM is a recording fake fetch that can accept, refuse, drop the connection after it stored the note, answer 5xx, or answer garbage.
// No network, no secret: every key here is a fake test value.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Library, sqlOf } from './hold.js';
import { memorySql } from './sqlite.js';
import { libraryRoutes } from '../src/library-routes.js';
import * as bids from '../src/bids.js';
import { limitRoute } from '../src/ratelimit.js';
import { FakeStorage } from './reconnect-harness.js';
import { ORIGIN, TEAM, session, ns } from './security-harness.js';
import { jsonRes } from './connectors-fake.js';
import { REF } from './maint-fixture.js';
import { forAll } from './prop.js';

const LEASE = bids.CRM_CLAIM_LEASE_MS ?? 5 * 60 * 1000;
const CRM = { CRM_PROVIDER: 'hubspot', HUBSPOT_SERVICE_KEY: 'HS-KEY-NOT-REAL', CRM_WRITE_ENABLED: '1' };
const LIBENV = { ATLAS_TENANT_ISOLATION: 'local-synthetic', ORIGIN, ...CRM };
const T0 = Date.UTC(2026, 11, 12, 9, 0, 0);
const pause = ms => new Promise(r => setTimeout(r, ms));
const CLAIM_PATH = /^\/api\/library\/crm-sent\/(claim|release)$/;

// One bid owned by the signed-in presales person, linked to HubSpot deal 55, whose stored shortlist names one published story.
async function world({ jitter = [0], crm = [], record = [], claimDown = false } = {}) {
  const clock = { t: T0 };
  const lib = new Library(memorySql(), { auditKey: 'synthetic-log-salt', now: () => new Date(clock.t).toISOString() });
  const author = { email: 'tony@example.com', role: 'presales', tenant: '', tenantEnforced: false };
  const story = await lib.upsert(author, { localId: 's1', reference: REF() });
  sqlOf(lib).exec("UPDATE refs SET status = 'published' WHERE id = ?", story.id);
  bids.ensure(lib);
  sqlOf(lib).exec(`INSERT INTO bids (id, owner, title, alias, requirements, customer, status, outcome, created_at, updated_at, opportunity_ref, pseudo, match, tenant)
    VALUES ('b1', 'tony@example.com', 'T', 'A', '[]', '{}', 'open', 'pending', 'n', 'n', '{"provider":"hubspot","id":"55"}', '{}', ?, '')`,
  JSON.stringify({ results: [{ id: story.id, why: 'It fits the brief.' }] }));
  let step = 0, recordCall = 0;
  const wait = () => pause(jitter[step++ % jitter.length] || 0);
  const stores = new Map(), stFor = n => stores.get(n) || stores.set(n, new FakeStorage()).get(n);
  const itv = ns(async (r, name) => (new URL(r.url).pathname === '/api/limit' ? limitRoute(r, stFor(name)) : new Response('{}')));
  const library = ns(async r => {
    const p = new URL(r.url).pathname;
    await wait();
    if (claimDown && CLAIM_PATH.test(p)) throw new Error('library object unreachable');
    if (p === '/api/library/crm-sent') {
      const fault = record[recordCall++] || 'ok'; // the Worker dies, or the object is unreachable, after the CRM accepted the note
      if (fault === 'fail') return jsonRes({ error: 'x' }, 500);
      if (fault === 'throw') throw new Error('library object unreachable');
    }
    const res = await libraryRoutes(r, lib, { env: LIBENV });
    await wait();
    return res;
  });
  const env = { ORIGIN, ACCESS_AUD: 'aud-123', ACCESS_TEAM_DOMAIN: TEAM, CSRF_SECRET: 'test-secret', LOG_SALT: 'synthetic-log-salt', ATLAS_TENANT_ISOLATION: 'local-synthetic',
    ATLAS_ADMIN_ROLES: 'ATLAS.Admin', ATLAS_PRESALES_ROLES: 'ATLAS.Presales', ATLAS_REVIEWER_ROLES: 'ATLAS.Reviewer', RL_CRM_WRITE_HOUR: '1000', INTERVIEW: itv, LIBRARY: library, ...CRM };
  // The CRM: `committed` counts notes it stored. Behaviour per note call (index): ok | refuse (400) | e500 (500, nothing stored) |
  // e500c (stored, then 500) | drop (stored, then the connection fails) | garbled (stored, 200 with a body that is not JSON).
  const crmState = { committed: 0, calls: 0, commitTimes: [] };
  const prev = globalThis.fetch;
  const fakeCrm = async (url, init = {}) => {
    if (String(url).startsWith(`https://${TEAM}/`)) return prev(url, init);
    if (!/\/notes$/.test(String(url)) || init.method !== 'POST') return jsonRes({ id: '55', properties: {} });
    const how = crm[crmState.calls++] || 'ok';
    await wait();
    if (how === 'refuse') return jsonRes({ message: 'bad' }, 400);
    if (how === 'e500') return jsonRes({}, 500);
    crmState.committed++; crmState.commitTimes.push(clock.t);
    if (how === 'e500c') return jsonRes({}, 500);
    if (how === 'drop') throw new TypeError('fetch failed');
    if (how === 'garbled') return new Response('<html>ok</html>', { status: 200 });
    return jsonRes({ id: 'n' + crmState.committed });
  };
  const me = await session(env, { custom: { roles: ['ATLAS.Presales'] } });
  const digest = (await (await me.go('/api/library/bids/b1/crm-note/preview', { method: 'POST', body: '{}' })).json()).digest;
  assert.match(String(digest), /^[0-9a-f]{64}$/, 'the fixture builds a note');
  const send = (d = digest) => me.go('/api/library/bids/b1/crm-note', { method: 'POST', body: JSON.stringify({ digest: d }) });
  const quiet = async fn => { const log = console.log; console.log = () => {}; globalThis.fetch = fakeCrm; try { return await fn(); } finally { globalThis.fetch = prev; console.log = log; } };
  return { env, lib, clock, crmState, me, digest, send, quiet, library, itv, sent: () => sqlOf(lib).exec("SELECT crm_sent_digest AS d FROM bids WHERE id = 'b1'").toArray()[0].d };
}
const answer = async res => ({ status: res.status, body: await res.json().catch(() => ({})) });

// The round model: each round fires k approvals of the same note at once; the clock moves by less than the lease between rounds.
export async function crmRounds(input) {
  const w = await world(input);
  const out = [];
  await w.quiet(async () => {
    for (const round of input.rounds) {
      w.clock.t += round.dt;
      out.push(...await Promise.all(Array.from({ length: round.k }, async () => answer(await w.send()))));
    }
  });
  return { w, out };
}
// Inside one lease window the CRM holds at most one copy. Across windows (`spaced`), two copies are always at least one lease apart: a second
// copy needs the first lock to have ended without a release, which only an unknown outcome or a lost record leaves behind (the residual).
export function crmRoundsHold({ w, out }, { spaced = false } = {}) {
  const ok = out.filter(a => a.status === 200 && a.body.ok === true).length, t = w.crmState.commitTimes;
  const why = `the CRM holds ${w.crmState.committed} copies of one approved note at ${JSON.stringify(t.map(x => x - T0))} (answers ${JSON.stringify(out.map(a => [a.status, a.body.code ?? a.body.ok]))})`;
  if (!spaced) assert.ok(w.crmState.committed <= 1, why);
  for (let i = 1; i < t.length; i++) assert.ok(t[i] - t[i - 1] >= LEASE, why);
  assert.ok(ok <= w.crmState.committed, 'an ok answer is a note the CRM stored');
  for (const a of out) {
    assert.ok([200, 409, 502, 503, 504].includes(a.status), `unexpected status ${a.status}`);
    if (a.status === 409) assert.ok(['already_sent', 'sending'].includes(a.body.code), `409 ${a.body.code}`);
  }
}
// One lease window: the rounds' clock steps add up to less than the lease. `spaced`: steps of up to two leases each.
const roundGen = (spaced = false) => r => {
  const rounds = r.array(rr => ({ k: rr.int(1, 4), dt: spaced ? rr.int(0, 2 * LEASE) : rr.int(0, Math.floor((LEASE - 1) / 4)) }), 1, 4);
  rounds[0].dt = 0;
  const calls = rounds.reduce((n, x) => n + x.k, 0);
  return { rounds, jitter: r.array(rr => rr.int(0, 3), 4, 12),
    crm: Array.from({ length: calls }, () => r.weighted([[5, 'ok'], [1, 'refuse'], [1, 'e500'], [1, 'e500c'], [1, 'drop'], [1, 'garbled']])),
    record: Array.from({ length: calls }, () => r.weighted([[6, 'ok'], [1, 'fail'], [1, 'throw']])) };
};

test('property: concurrent approvals, crashes after the CRM accepted, unknown outcomes and retries inside the lease never write a note twice', async () => {
  await forAll('crm note at most once', roundGen(), async input => crmRoundsHold(await crmRounds(input)), { seed: 0xc4a, runs: 60 });
});

test('property: across lease windows, two copies of one note are never less than a lease apart (the residual is bounded by the lease)', async () => {
  await forAll('crm copies a lease apart', roundGen(true), async input => crmRoundsHold(await crmRounds(input), { spaced: true }), { seed: 0x5eed, runs: 60 });
});

test('two simultaneous approvals of the same note: one note in the CRM, one ok, the other 409 (sending or already_sent)', async () => {
  for (let k = 2; k <= 4; k++) {
    const { w, out } = await crmRounds({ rounds: [{ k, dt: 0 }], jitter: [0, 1, 2] });
    crmRoundsHold({ w, out });
    assert.equal(w.crmState.committed, 1, `k=${k}`);
    assert.equal(out.filter(a => a.status === 200).length, 1);
    assert.equal(w.sent(), w.digest, 'the send is recorded on the bid');
  }
});

test('a crash after the CRM accepted (the record is lost): a retry inside the lease is 409 sending, never a second note', async () => {
  for (const fault of ['fail', 'throw']) {
    const { w, out } = await crmRounds({ rounds: [{ k: 1, dt: 0 }, { k: 1, dt: 1000 }, { k: 2, dt: LEASE - 2000 }], record: [fault] });
    assert.equal(out[0].status, 200, 'the CRM result is still the answer');
    assert.equal(w.crmState.committed, 1, fault);
    assert.deepEqual(out.slice(1).map(a => [a.status, a.body.code]), [[409, 'sending'], [409, 'sending'], [409, 'sending']]);
  }
});

test('an answer that leaves the outcome unknown (dropped connection, 5xx, unreadable 2xx) keeps the lock: a retry inside the lease sends nothing', async () => {
  for (const how of ['drop', 'e500c', 'garbled', 'e500']) {
    const { w, out } = await crmRounds({ rounds: [{ k: 1, dt: 0 }, { k: 1, dt: 1 }, { k: 1, dt: LEASE - 10 }], crm: [how, 'ok', 'ok'] });
    assert.equal(out[0].body.ok, false, how);
    assert.deepEqual(out.slice(1).map(a => [a.status, a.body.code]), [[409, 'sending'], [409, 'sending']], how);
    assert.equal(w.crmState.calls, 1, `${how}: one CRM call in the lease`);
  }
});

test('a definite refusal (4xx) releases the lock at once: the person may approve again and the note is written exactly once', async () => {
  const { w, out } = await crmRounds({ rounds: [{ k: 1, dt: 0 }, { k: 1, dt: 1 }, { k: 1, dt: 1 }], crm: ['refuse', 'ok'] });
  assert.equal(out[0].body.ok, false);
  assert.equal(out[1].status, 200); assert.equal(out[1].body.ok, true);
  assert.deepEqual([out[2].status, out[2].body.code], [409, 'already_sent']);
  assert.equal(w.crmState.committed, 1);
});

test('after the lease a held lock no longer blocks: a deliberate approval may send (the documented residual when the first outcome was unknown)', async () => {
  const { w, out } = await crmRounds({ rounds: [{ k: 1, dt: 0 }, { k: 1, dt: LEASE + 1 }], crm: ['e500', 'ok'] });
  assert.equal(out[0].body.ok, false);
  assert.equal(out[1].status, 200);
  assert.equal(w.crmState.calls, 2);
  assert.equal(w.crmState.committed, 1, 'a 500 that stored nothing: one note');
});

test('a lock that cannot be taken (the object does not answer) sends nothing: 503, no CRM call, no rate-limit spend', async () => {
  const w = await world({ claimDown: true });
  await w.quiet(async () => {
    const before = w.itv.calls.length, r = await answer(await w.send());
    assert.equal(r.status, 503); assert.equal(r.body.code, 'crm_lock');
    assert.equal(w.crmState.calls, 0); assert.equal(w.itv.calls.length, before);
  });
});

test('only on approval of the current digest: a stale or malformed digest writes nothing and takes no lock', async () => {
  const w = await world();
  await w.quiet(async () => {
    assert.equal((await answer(await w.send('b'.repeat(64)))).body.code, 'stale');
    assert.equal((await w.send('nothex')).status, 400);
    assert.equal(w.crmState.calls, 0);
    assert.equal((await answer(await w.send())).status, 200, 'no lock was left behind by the refused approvals');
    assert.equal(w.crmState.committed, 1);
  });
});

test('the lock words are system only: a browser POST to crm-sent/claim or crm-sent/release is 404 and changes nothing', async () => {
  const w = await world();
  await w.quiet(async () => {
    const people = [w.me, await session(w.env, { custom: { roles: ['ATLAS.Admin'] } }), await session(w.env, { custom: { roles: ['ATLAS.Reviewer'] } })];
    for (const me of people) {
      for (const path of ['/api/library/crm-sent/claim', '/api/library/crm-sent/release', '/api/library/crm-sent/claim/']) {
        const r = await me.go(path, { method: 'POST', body: JSON.stringify({ bidId: 'b1', digest: w.digest, token: 'x' }), headers: { 'x-atlas-role': 'system', 'x-atlas-user': 'crm-write' } });
        assert.equal(r.status, 404, path);
      }
    }
    const claims = sqlOf(w.lib).exec("SELECT name FROM sqlite_master WHERE name = 'bid_crm_claims'").toArray().length ? sqlOf(w.lib).exec('SELECT COUNT(*) AS n FROM bid_crm_claims').toArray()[0].n : 0;
    assert.equal(claims, 0, 'no lock was taken by a browser');
    assert.equal((await answer(await w.send())).status, 200);
  });
});

// Library half, unit level: the claim is tenant scoped, refuses a purged bid and a sent digest, and release needs the token it handed out.
test('library claim word: tenant scope, purged bid, sent digest, live lock, token-bound release, lease end', async () => {
  const w = await world();
  const sys = (tenant = '') => ({ email: 'crm-write', role: 'system', tenant, tenantEnforced: false });
  const call = (op, body, user = sys()) => bids.crmSent({ lib: w.lib, user, method: 'POST', parts: ['crm-sent', op], body });
  const status = async p => { try { await p; return 200; } catch (e) { return [e.status, e.code]; } };
  const d = w.digest;
  assert.deepEqual(await status(call('claim', { bidId: 'nope', digest: d })), [404, undefined]);
  assert.deepEqual(await status(call('claim', { bidId: 'b1', digest: 'x' })), [400, undefined]);
  const first = await call('claim', { bidId: 'b1', digest: d });
  assert.equal(first.body.claimed, true); assert.match(first.body.token, /^[0-9a-f]{32}$/);
  assert.deepEqual(await status(call('claim', { bidId: 'b1', digest: d })), [409, 'sending']);
  assert.equal((await call('release', { bidId: 'b1', token: 'f'.repeat(32) })).body.released, false, 'another token releases nothing');
  assert.deepEqual(await status(call('claim', { bidId: 'b1', digest: d })), [409, 'sending']);
  w.clock.t += LEASE + 1;
  const second = await call('claim', { bidId: 'b1', digest: d });
  assert.equal(second.body.claimed, true, 'an expired lock is taken over');
  assert.equal((await call('release', { bidId: 'b1', token: first.body.token })).body.released, false, 'a late release of the expired lock does not free the new one');
  assert.deepEqual(await status(call('claim', { bidId: 'b1', digest: d })), [409, 'sending']);
  assert.equal((await call('release', { bidId: 'b1', token: second.body.token })).body.released, true);
  await bids.crmSent({ lib: w.lib, user: sys(), method: 'POST', parts: ['crm-sent'], body: { bidId: 'b1', digest: d, provider: 'hubspot', storyIds: ['s1'], by: 'x' } });
  assert.deepEqual(await status(call('claim', { bidId: 'b1', digest: d })), [409, 'already_sent']);
  assert.equal((await call('claim', { bidId: 'b1', digest: 'c'.repeat(64) })).body.claimed, true, 'a changed note is a new approval');
  sqlOf(w.lib).exec("UPDATE bids SET purged_at = 'x' WHERE id = 'b1'");
  assert.equal((await status(call('claim', { bidId: 'b1', digest: 'e'.repeat(64) })))[0], 409);
  const enforced = { email: 'crm-write', role: 'system', tenant: 'aaaaaaaa-0000-4000-8000-000000000001', tenantEnforced: true };
  assert.equal((await status(call('claim', { bidId: 'b1', digest: 'e'.repeat(64) }, enforced)))[0], 404, 'a bid of another tenant is not found');
});

// Replay every saved counterexample of this area (fixtures/swarm-seeds/once/crm-*.json).
test('replay seeds: every saved CRM counterexample now holds', async () => {
  const dir = new URL('./fixtures/swarm-seeds/once/', import.meta.url);
  const { readdirSync } = await import('node:fs');
  const files = readdirSync(dir).filter(f => /^crm-.*\.json$/.test(f));
  assert.ok(files.length >= 1, 'at least one saved seed');
  for (const f of files) {
    const seed = JSON.parse(readFileSync(new URL(f, dir), 'utf8'));
    assert.equal(seed.area, 'crm', f);
    crmRoundsHold(await crmRounds(seed.input));
  }
});
