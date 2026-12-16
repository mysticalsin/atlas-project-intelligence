// ATL-23 step 2: the Idempotency-Key rules of an inbound dock, on the store side (Stripe style).
//   same key + same body    -> the stored status and a small stable body, the work is not run again
//   same key + other body   -> 409 IDEMPOTENCY_KEY_REUSED, nothing runs
//   atomic (trigger)        -> claim, work and settle commit together; a throw leaves neither a key nor any work
//   staged (directory push) -> claim as 'processing', run, settle; a duplicate while processing is 409 IDEMPOTENCY_IN_PROGRESS
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library } from './hold.js';
import { memorySql } from './sqlite.js';
import * as inbound from '../src/inbound-keys.js';

const T = '11111111-1111-4111-8111-111111111111', U = '22222222-2222-4222-8222-222222222222', B1 = 'a'.repeat(64), B2 = 'b'.repeat(64);
const make = () => new Library(memorySql(), { auditKey: 'synthetic-log-salt' });
const ID = (key = 'k-1', bodyHash = B1, tenant = T, source = 'trigger') => inbound.identify({ tenant, source, key, bodyHash });
const rowsOf = lib => lib.rows('SELECT tenant, source, key, body_hash, status, response_status, created_at FROM inbound_keys');
const invite = lib => lib.invite('pm-system', { email: 'ana@example.com', projectId: 'PRJ-1', reason: 'project_end', tenant: T });
const invitations = lib => lib.rows('SELECT COUNT(*) AS n FROM invitations')[0].n;
const coded = code => e => e.status === 409 && e.code === code;
const boom = () => Object.assign(new Error('boom'), { status: 500 });

test('validKey: 1 to 200 printable characters, no spaces, no control or non-ASCII characters', () => {
  for (const ok of ['a', 'k-1', 'abc:123_DEF.x~', 'x'.repeat(200)]) assert.equal(inbound.validKey(ok), true, ok);
  for (const bad of ['', 'x'.repeat(201), 'has space', 'tab\t', 'new\nline', 'café', 'nul\u0000', null, undefined, 12345, ['a']]) assert.equal(inbound.validKey(bad), false, JSON.stringify(bad));
});

test('identify stores hashes only: the key is hashed, the body hash must be 64 hex characters, the tenant is lower case, the source is known', async () => {
  const id = await inbound.identify({ tenant: T.toUpperCase(), source: 'trigger', key: 'ana@example.com', bodyHash: B1 });
  assert.equal(id.tenant, T); assert.equal(id.source, 'trigger'); assert.equal(id.bodyHash, B1);
  assert.match(id.key, /^[0-9a-f]{64}$/); assert.ok(!id.key.includes('ana'), 'the key is not stored as sent');
  assert.equal((await ID('ana@example.com', B2)).key, id.key, 'the key hash does not depend on the body');
  assert.notEqual((await ID('ana2')).key, id.key);
  assert.equal(await ID('bad key'), null);
  assert.equal(await ID('k', 'nothex'), null);
  assert.equal(await ID('k', B1, T, 'other'), null);
});

test('atomic: the first call runs the work and stores the status; a replay returns that status and a stable small body, without running the work', async () => {
  const lib = make(); let runs = 0;
  const work = () => { runs++; return { status: 201, body: invite(lib) }; };
  const id = await ID();
  const first = inbound.atomic(lib, id, work);
  assert.equal(first.status, 201); assert.equal(first.body.email, 'ana@example.com');
  assert.deepEqual(rowsOf(lib).map(r => [r.status, r.response_status]), [['done', 201]]);
  assert.deepEqual(inbound.atomic(lib, id, work), { status: 201, body: { replayed: true } });
  assert.deepEqual(inbound.atomic(lib, id, work), { status: 201, body: { replayed: true } });
  assert.equal(runs, 1);
  assert.equal(invitations(lib), 1);
});

test('atomic: the same key with another body is 409 IDEMPOTENCY_KEY_REUSED and nothing runs; other tenants and sources are independent', async () => {
  const lib = make(); let runs = 0;
  const work = () => { runs++; return { status: 200, body: {} }; };
  inbound.atomic(lib, await ID('k', B1), work);
  const other = await ID('k', B2);
  assert.throws(() => inbound.atomic(lib, other, work), coded('IDEMPOTENCY_KEY_REUSED'));
  assert.equal(runs, 1);
  inbound.atomic(lib, await ID('k', B2, U), work); // another tenant
  inbound.atomic(lib, await ID('k', B2, T, 'directory'), work); // another source
  assert.equal(runs, 3); assert.equal(rowsOf(lib).length, 3);
});

test('atomic: a throw in the work leaves neither the key nor any write of the work, and the retry runs again', async () => {
  const lib = make(); let runs = 0; const id = await ID();
  assert.throws(() => inbound.atomic(lib, id, () => { runs++; invite(lib); throw boom(); }), /boom/);
  assert.equal(rowsOf(lib).length, 0, 'no key without work');
  assert.equal(invitations(lib), 0, 'no work without a key');
  const out = inbound.atomic(lib, id, () => { runs++; return { status: 201, body: invite(lib) }; });
  assert.equal(out.status, 201); assert.equal(runs, 2); assert.equal(invitations(lib), 1); assert.equal(rowsOf(lib).length, 1);
});

test('atomic: an error answer (status 400 or more) is not remembered, so the sender can retry with the same key', async () => {
  const lib = make(); const id = await ID();
  assert.deepEqual(inbound.atomic(lib, id, () => ({ status: 422, body: { error: 'no' } })), { status: 422, body: { error: 'no' } });
  assert.equal(rowsOf(lib).length, 0);
});

test('atomic: the claim, the work and the settle are one transaction (a failure while settling undoes the work)', async () => {
  const lib = make(); const id = await ID();
  // a work answer with no status cannot be stored: the settle fails, so the invitation the work wrote is undone with the claim
  assert.throws(() => inbound.atomic(lib, id, () => ({ status: null, body: invite(lib) })));
  assert.equal(invitations(lib), 0); assert.equal(rowsOf(lib).length, 0);
});

test('staged: the claim is visible as processing while the work runs; a duplicate then is 409 IDEMPOTENCY_IN_PROGRESS; the first settles', async () => {
  const lib = make(); const id = await ID('k', B1, T, 'directory'); let release, runs = 0;
  const gate = new Promise(r => { release = r; });
  const first = inbound.staged(lib, id, async () => { runs++; await gate; return { status: 200, body: { accepted: 2 } }; });
  assert.deepEqual(rowsOf(lib).map(r => [r.status, r.response_status]), [['processing', 0]]);
  await assert.rejects(inbound.staged(lib, id, async () => { runs++; return { status: 200, body: {} }; }), coded('IDEMPOTENCY_IN_PROGRESS'));
  release();
  assert.deepEqual(await first, { status: 200, body: { accepted: 2 } });
  assert.deepEqual(rowsOf(lib).map(r => [r.status, r.response_status]), [['done', 200]]);
  assert.deepEqual(await inbound.staged(lib, id, async () => { runs++; return { status: 200, body: {} }; }), { status: 200, body: { replayed: true } });
  assert.equal(runs, 1);
});

test('staged: another body while processing is the reuse error, and a throw or an error answer releases the claim', async () => {
  const lib = make(); const id = await ID('k', B1, T, 'directory'); let release;
  const gate = new Promise(r => { release = r; });
  const first = inbound.staged(lib, id, async () => { await gate; return { status: 200, body: {} }; });
  await assert.rejects(inbound.staged(lib, await ID('k', B2, T, 'directory'), async () => ({ status: 200, body: {} })), coded('IDEMPOTENCY_KEY_REUSED'));
  release(); await first;
  const thrown = await ID('t', B1, T, 'directory');
  await assert.rejects(inbound.staged(lib, thrown, async () => { throw boom(); }), /boom/);
  assert.deepEqual(rowsOf(lib).map(r => r.key), [id.key], 'the failed call left no claim');
  assert.deepEqual(await inbound.staged(lib, thrown, async () => ({ status: 409, body: { error: 'parts missing' } })), { status: 409, body: { error: 'parts missing' } });
  assert.deepEqual(rowsOf(lib).map(r => r.key), [id.key]);
});

test('staged: a claim left processing by a crash is taken over after a minute, and is in progress before that', async () => {
  const lib = make(); const id = await ID('k', B1, T, 'directory'); let runs = 0;
  const work = async () => { runs++; return { status: 200, body: { accepted: 1 } }; };
  const stale = new Date(Date.parse(lib.now()) - inbound.IN_PROGRESS_MS - 1000).toISOString(), fresh = lib.now();
  const put = at => lib.recorded(() => lib.exec("INSERT INTO inbound_keys (tenant, source, key, body_hash, status, response_status, created_at) VALUES (?, ?, ?, ?, 'processing', 0, ?)", id.tenant, id.source, id.key, id.bodyHash, at));
  put(fresh);
  await assert.rejects(inbound.staged(lib, id, work), coded('IDEMPOTENCY_IN_PROGRESS'));
  lib.recorded(() => lib.exec('DELETE FROM inbound_keys'));
  put(stale);
  assert.deepEqual(await inbound.staged(lib, id, work), { status: 200, body: { accepted: 1 } });
  assert.equal(runs, 1); assert.deepEqual(rowsOf(lib).map(r => r.status), ['done']);
});

// ---- review fix L3: a stale owner cannot settle or release a newer claim ----
const clocked = () => { const c = { t: Date.parse('2026-12-15T06:00:00.000Z') }; const lib = new Library(memorySql(), { auditKey: 'synthetic-log-salt', now: () => new Date(c.t).toISOString() }); return { c, lib }; };
test('staged: after a takeover, the first owner finishing late neither settles nor releases the new claim', async () => {
  for (const lateOutcome of ['settle', 'throw']) {
    const { c, lib } = clocked(); const id = await ID('k', B1, T, 'directory');
    let freeA, freeB; const gateA = new Promise(r => { freeA = r; }), gateB = new Promise(r => { freeB = r; });
    const a = inbound.staged(lib, id, async () => { await gateA; if (lateOutcome === 'throw') throw boom(); return { status: 200, body: { who: 'a' } }; });
    c.t += inbound.IN_PROGRESS_MS + 1000; // A is slow: its claim is now stale
    const b = inbound.staged(lib, id, async () => { await gateB; return { status: 200, body: { who: 'b' } }; });
    const claimedAt = rowsOf(lib)[0].created_at;
    assert.equal(claimedAt, new Date(c.t).toISOString(), 'B took the claim over');
    freeA();
    if (lateOutcome === 'throw') await assert.rejects(a, /boom/); else await a;
    assert.deepEqual(rowsOf(lib).map(r => [r.status, r.created_at]), [['processing', claimedAt]], `A (${lateOutcome}) left B's claim alone`);
    await assert.rejects(inbound.staged(lib, id, async () => ({ status: 200, body: {} })), coded('IDEMPOTENCY_IN_PROGRESS'), 'B is still in progress');
    freeB(); await b;
    assert.deepEqual(rowsOf(lib).map(r => [r.status, r.response_status]), [['done', 200]]);
  }
});
