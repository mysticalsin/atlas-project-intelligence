// swarm/once: AI live tickets (ATL-130) across a fleet. Several Worker isolates (separate liveRoutes instances) share one operator store (the
// real ai-keys `ticket-use` word on SQLite, behind a fake Durable Object namespace that can be down or lose its answer). Clocks are controlled:
// the Worker clock, and the store clock with a skew that can jump (a Durable Object that moved to another machine).
// Invariants:
//   T1 single use: a ticket opens at most one session, whatever the number of isolates, concurrent upgrades, retries and store faults.
//   T2 expiry: no session opens at or after the ticket's expiry on the Worker clock.
//   T3 no burn by others: an attempt by another admin, a forgery, a ticket in the URL or a store outage before the store recorded the use leaves
//      the ticket usable by its admin.
// No network, no key: providerKey answers none, so an opened session ends at once with not_configured (no timers left behind).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { Library } from './hold.js';
import { memorySql } from './sqlite.js';
import { libraryRoutes } from '../src/library-routes.js';
import { liveRoutes, LIVE_PATH, LIVE_TICKET_PATH, TICKET_TTL_S } from '../src/ai-live.js';
import { useLiveTicket } from '../src/ai-keys.js';
import { forAll } from './prop.js';

const ORIGIN = 'https://atlas.example';
const TID = 'aaaaaaaa-0000-4000-8000-000000000001';
const T0 = Date.UTC(2026, 11, 12, 12, 0, 0);
const TTL = TICKET_TTL_S * 1000;
const ADMIN = { subject: `${TID}:bbbbbbbb-0000-4000-8000-000000000002`, identity: { user: 'a', tenant: TID, tenantEnforced: true } };
const OTHER = { subject: `${TID}:cccccccc-0000-4000-8000-000000000003`, identity: { user: 'b', tenant: TID, tenantEnforced: true } };
const sock = () => { const L = {}; return { send() {}, accept() {}, close(c, r) { (L.close || []).forEach(f => f({ code: c, reason: r })); }, addEventListener(t, f) { (L[t] ||= []).push(f); } }; };

export function fleet(n = 3) {
  const clock = { worker: T0, skew: 0 }, faults = { down: false, lose: false };
  const lib = new Library(memorySql(), { auditKey: 'synthetic-log-salt', now: () => new Date(clock.worker + clock.skew).toISOString() });
  const env = { ORIGIN, CSRF_SECRET: 'csrf-secret-for-tests-0123456789abcdef', ATLAS_SYSTEM_TENANT: TID, LOG_SALT: 'synthetic-log-salt' };
  env.LIBRARY = { idFromName: x => x, get: () => ({ fetch: async r => {
    await null;
    if (faults.down) throw new Error('operator store unreachable');
    const res = await libraryRoutes(r, lib, { env });
    if (faults.lose) throw new Error('the answer was lost on the way back');
    return res;
  } }) };
  const nodes = Array.from({ length: n }, () => {
    const who = { current: ADMIN };
    const routes = liveRoutes({ env, now: () => clock.worker, slog: { log() {} }, providerKey: async () => ({ key: null, source: 'none' }),
      verifyAdmin: async () => who.current, pair: () => ({ server: sock(), response: { status: 101 } }), connect: async () => sock(),
      consume: (id, exp) => useLiveTicket(env, id, exp) });
    return { routes, who };
  });
  const mint = async i => {
    const r = await nodes[i].routes(new Request(ORIGIN + LIVE_TICKET_PATH, { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' }, body: '{"engine":"openai-live"}' }));
    assert.equal(r.status, 200);
    return { ticket: (await r.json()).ticket, exp: clock.worker + TTL };
  };
  const open = async (i, ticket, { as = ADMIN, inUrl = false, forge = false } = {}) => {
    nodes[i].who.current = as;
    const t = forge ? ticket.replace(/.$/, c => (c === 'A' ? 'B' : 'A')) : ticket;
    const res = await nodes[i].routes(new Request(ORIGIN + LIVE_PATH + (inUrl ? '?ticket=' + t : ''), { headers: { Upgrade: 'websocket', Origin: ORIGIN, 'Sec-WebSocket-Protocol': 'atlas-live, ticket.' + t } }));
    nodes[i].who.current = ADMIN;
    return res.status;
  };
  return { clock, faults, lib, nodes, mint, open };
}

// The model: a random schedule of mints and batches of concurrent upgrades (some by another admin, forged, or with the ticket in the URL), store
// faults, Worker clock steps, and store skew jumps (forward or backward). Checks T1 and T2 after every batch.
export async function ticketRun(plan) {
  const f = fleet(plan.nodes);
  const tickets = [], opened = new Map(); // ticket index -> count of 101
  for (const step of plan.steps) {
    if (step.op === 'mint') tickets.push({ ...(await f.mint(step.node)), at: f.clock.worker });
    else if (step.op === 'tick') f.clock.worker += step.ms;
    else if (step.op === 'skew') f.clock.skew = step.ms;
    else if (step.op === 'fault') { f.faults.down = step.down; f.faults.lose = step.lose; }
    else if (step.op === 'batch' && tickets.length) {
      const atNow = f.clock.worker;
      const results = await Promise.all(step.tries.map(t => {
        const k = t.ticket % tickets.length;
        return f.open(t.node, tickets[k].ticket, { as: t.other ? OTHER : ADMIN, inUrl: t.url, forge: t.forge }).then(s => ({ k, s, t }));
      }));
      for (const { k, s, t } of results) {
        if (s !== 101) continue;
        assert.ok(!t.other && !t.url && !t.forge, 'only the right admin, with the real ticket in the subprotocol, opens a session');
        assert.ok(atNow < tickets[k].exp, `T2: a session opened ${atNow - tickets[k].exp} ms after the ticket expired`);
        opened.set(k, (opened.get(k) || 0) + 1);
        assert.ok(opened.get(k) <= 1, `T1: ticket ${k} opened ${opened.get(k)} sessions`);
      }
    }
  }
  return { opened, tickets, fleet: f };
}
const STEP = r => r.weighted([
  [3, { op: 'mint', node: r.int(0, 2) }],
  [5, { op: 'batch', tries: r.array(rr => ({ node: rr.int(0, 2), ticket: rr.int(0, 5), other: rr.bool(0.1), url: rr.bool(0.05), forge: rr.bool(0.05) }), 1, 5) }],
  [2, { op: 'tick', ms: r.pick([1, 500, 20000, TTL - 1500, TTL - 1, TTL, TTL + 1]) }],
  [1, { op: 'skew', ms: r.pick([0, -2000, 2000, -TTL - 5000, TTL + 5000, -10 * TTL]) }],
  [1, { op: 'fault', down: r.bool(0.3), lose: r.bool(0.3) }],
]);

test('property T1/T2: across isolates, concurrent upgrades, store faults and clock skew, a ticket opens at most one session and never after it expires', async () => {
  await forAll('live ticket single use', r => ({ nodes: 3, steps: [{ op: 'mint', node: 0 }, ...r.array(STEP, 3, 30)] }), async plan => { await ticketRun(plan); }, { seed: 0x71c, runs: 300 });
});

test('T1: five isolates race the same ticket at the same moment: exactly one session', async () => {
  for (let round = 0; round < 20; round++) {
    const f = fleet(5), { ticket } = await f.mint(0);
    const s = await Promise.all([0, 1, 2, 3, 4].map(i => f.open(i, ticket)));
    assert.deepEqual(s.filter(x => x === 101).length, 1, JSON.stringify(s));
    assert.ok(s.every(x => x === 101 || x === 403));
  }
});

test('T3: another admin, a forged signature, a ticket in the URL and a store that is down do not burn the ticket; a lost answer does (fail closed)', async () => {
  const f = fleet(2), { ticket } = await f.mint(0);
  assert.equal(await f.open(1, ticket, { as: OTHER }), 403);
  assert.equal(await f.open(1, ticket, { forge: true }), 403);
  assert.equal(await f.open(1, ticket, { inUrl: true }), 400);
  f.faults.down = true; assert.equal(await f.open(1, ticket), 503); f.faults.down = false;
  assert.equal(await f.open(0, ticket), 101, 'still usable by its admin');
  assert.equal(await f.open(1, ticket), 403, 'and then never again');
  const g = fleet(1), t2 = (await g.mint(0)).ticket;
  g.faults.lose = true; assert.equal(await g.open(0, t2), 503, 'the store recorded the use but the answer was lost: refused'); g.faults.lose = false;
  assert.equal(await g.open(0, t2), 403, 'the recorded use stands: the ticket is spent, never used twice');
});

test('T2: the expiry boundary on both clocks: one millisecond before opens, at expiry refuses; a store clock ahead refuses earlier, never later', async () => {
  const f = fleet(1), a = await f.mint(0);
  f.clock.worker = a.exp - 1; assert.equal(await f.open(0, a.ticket), 101);
  const b = await f.mint(0); f.clock.worker = b.exp; assert.equal(await f.open(0, b.ticket), 403);
  const c = await f.mint(0); f.clock.skew = 5000; f.clock.worker = c.exp - 1000; assert.equal(await f.open(0, c.ticket), 403, 'the store says expired');
});

// The counterexample shape: the operator store's clock runs 2 s ahead, so a later ticket's use sweeps the spent ticket's row 2 s before the ticket
// expires on the Worker clock; then the object moves to a machine whose clock runs 2 s behind, and the spent ticket is replayed before it expires.
export const SKEW_REPLAY = { nodes: 1, steps: [{ op: 'mint', node: 0 }, { op: 'batch', tries: [{ node: 0, ticket: 0 }] }, { op: 'skew', ms: 2000 },
  { op: 'tick', ms: TTL - 1500 }, { op: 'mint', node: 0 }, { op: 'batch', tries: [{ node: 0, ticket: 1 }] }, { op: 'skew', ms: -2000 }, { op: 'batch', tries: [{ node: 0, ticket: 0 }] }] };
test('T1 under clock skew between store instances: a spent ticket whose row was swept early is not reusable before it expires', async () => {
  const { opened } = await ticketRun(SKEW_REPLAY);
  assert.equal(opened.get(0), 1);
  assert.equal(opened.get(1), 1);
});

// Replay every saved counterexample of this area (fixtures/swarm-seeds/once/ticket-*.json), if any.
test('replay seeds: every saved ticket counterexample holds', async () => {
  const dir = new URL('./fixtures/swarm-seeds/once/', import.meta.url);
  for (const f of readdirSync(dir).filter(x => /^ticket-.*\.json$/.test(x))) await ticketRun(JSON.parse(readFileSync(new URL(f, dir), 'utf8')).input);
});
