// ATL-23 step 0: what a replayed inbound call does today, through the real Worker `handle` and the real library object.
// The calls carry an Idempotency-Key. Before step 3 the Worker ignores it, so the "closed invitation" test failed on that code (the claim held);
// the open-invitation and push-replay tests passed on it and stay as regression tests. Step 3 adds the contract itself (header required,
// replay, reuse, in progress, no content in the log). No network; the secrets and addresses are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library, sqlOf } from './hold.js';
import { memorySql } from './sqlite.js';
import { libraryRoutes } from '../src/library-routes.js';
import { handle } from '../src/app.js';
import { ORIGIN, ENV } from './security-harness.js';

const TID = '11111111-1111-4111-8111-111111111111';
function edge() {
  const lib = new Library(memorySql(), { auditKey: 'synthetic-log-salt' });
  const env = { ...ENV, TRIGGER_SECRET: 'trigger-secret-not-real', DIRECTORY_PUSH_SECRET: 'push-secret-not-real', ATLAS_SYSTEM_TENANT: TID };
  env.LIBRARY = { idFromName: n => n, get: () => ({ fetch: r => libraryRoutes(r, lib, { env }) }) };
  const logs = [];
  const post = async (path, secret, body, key) => {
    const headers = { Authorization: 'Bearer ' + secret, ...(key ? { 'Idempotency-Key': key } : {}) };
    const r = await handle(new Request(ORIGIN + path, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers }), env, '', { log: line => logs.push(JSON.parse(line)) });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  return {
    lib, env, logs,
    trigger: (body, key) => post('/api/triggers', env.TRIGGER_SECRET, body, key),
    push: (body, key) => post('/api/directory/push', env.DIRECTORY_PUSH_SECRET, body, key),
    q: (sql, ...p) => sqlOf(lib).exec(sql, ...p).toArray(),
  };
}
const EVENT = { email: 'ana@example.com', reason: 'project_end', projectId: 'PRJ-1', title: 'Rollout' };
const PERSON = { email: 'ana@example.com', role: 'consultant', tenant: TID, tenantEnforced: true };

test('a replayed trigger while the invitation is open makes no second one, with the same key or a new one (the natural key held already)', async () => {
  const w = edge();
  const a = await w.trigger(EVENT, 'k-open-1'), b = await w.trigger(EVENT, 'k-open-1');
  assert.equal(a.status, 201); assert.equal(b.status, 201);
  assert.deepEqual(b.body, { replayed: true }); // the key answers; the natural key is the second line of defence (a new key still finds the open invitation)
  const c = await w.trigger(EVENT, 'k-open-2');
  assert.equal(c.body.id, a.body.id);
  assert.equal(w.q('SELECT COUNT(*) AS n FROM invitations')[0].n, 1);
});

test('a replayed trigger after the invitation was closed creates no second invitation (fails today: the natural key covers open and scheduled only)', async () => {
  const w = edge();
  const a = await w.trigger(EVENT, 'k-closed-1');
  assert.equal(a.status, 201);
  w.lib.updateInvitation(PERSON, a.body.id, { action: 'dismiss' });
  assert.equal(w.q("SELECT status FROM invitations WHERE id = ?", a.body.id)[0].status, 'dismissed');
  await w.trigger(EVENT, 'k-closed-1'); // the same delivery again (a sender retry after a timeout)
  assert.equal(w.q('SELECT COUNT(*) AS n FROM invitations')[0].n, 1, 'a replay made a second invitation');
});

test('a DNA push part and its final part delivered again change nothing (batch and part receipts, already true today)', async () => {
  const w = edge();
  const batch = 'a'.repeat(32), rows = [{ email: 'p1@example.com', name: 'Person One' }, { email: 'p2@example.com', name: 'Person Two' }];
  assert.equal((await w.push({ batch, part: 1, final: true, rows }, 'k-push-1')).status, 200);
  const before = w.q('SELECT key, source, name FROM directory ORDER BY key');
  await w.push({ batch, part: 1, final: true, rows }, 'k-push-1');
  assert.deepEqual(w.q('SELECT key, source, name FROM directory ORDER BY key'), before);
});

// ---- step 3: the contract on both routes ----
const ROUTES = [['trigger', w => (b, k) => w.trigger(b, k), EVENT], ['directory push', w => (b, k) => w.push(b, k), { batch: 'c'.repeat(32), part: 1, final: true, rows: [{ email: 'p1@example.com', name: 'Person One' }] }]];
for (const [name, send, body] of ROUTES.map(([n, f, b]) => [n, f, b])) {
  test(`${name}: no Idempotency-Key is 400 IDEMPOTENCY_KEY_REQUIRED, logged as a code, and nothing is written`, async () => {
    const w = edge(), call = send(w);
    const r = await call(body);
    assert.equal(r.status, 400); assert.equal(r.body.code, 'IDEMPOTENCY_KEY_REQUIRED'); assert.match(r.body.error, /Idempotency-Key/);
    assert.equal(w.q('SELECT COUNT(*) AS n FROM invitations')[0].n, 0);
    assert.equal(w.q('SELECT COUNT(*) AS n FROM inbound_keys')[0].n, 0);
    const line = w.logs.find(l => l.reason === 'IDEMPOTENCY_KEY_REQUIRED');
    assert.ok(line, 'one log line with the code'); assert.equal(line.status, 400);
    assert.ok(!JSON.stringify(w.logs).includes('example.com'), 'no address in the log');
  });
  test(`${name}: a key that is too long, or has a space or a control character, is 400 IDEMPOTENCY_KEY_INVALID`, async () => {
    const w = edge(), call = send(w);
    for (const bad of ['x'.repeat(201), 'has space', 'caf\u00e9']) {
      const r = await call(body, bad);
      assert.equal(r.status, 400, bad); assert.equal(r.body.code, 'IDEMPOTENCY_KEY_INVALID');
    }
    assert.ok(w.logs.some(l => l.reason === 'IDEMPOTENCY_KEY_INVALID'));
    assert.equal(w.q('SELECT COUNT(*) AS n FROM inbound_keys')[0].n, 0);
  });
  test(`${name}: a wrong bearer is 401 before the key is looked at`, async () => {
    const w = edge();
    const r = await handle(new Request(ORIGIN + (name === 'trigger' ? '/api/triggers' : '/api/directory/push'), { method: 'POST', body: '{}', headers: { Authorization: 'Bearer nope' } }), w.env, '', { log: () => {} });
    assert.equal(r.status, 401);
  });
  test(`${name}: the same key with another body is 409 IDEMPOTENCY_KEY_REUSED, and the first request stands`, async () => {
    const w = edge(), call = send(w);
    assert.ok([200, 201].includes((await call(body, 'k-reuse')).status));
    const before = w.q('SELECT COUNT(*) AS n FROM inbound_keys')[0].n;
    const other = name === 'trigger' ? { ...body, projectId: 'PRJ-9' } : { ...body, rows: [{ email: 'p9@example.com' }] };
    const r = await call(other, 'k-reuse');
    assert.equal(r.status, 409); assert.equal(r.body.code, 'IDEMPOTENCY_KEY_REUSED');
    assert.equal(w.q('SELECT COUNT(*) AS n FROM inbound_keys')[0].n, before);
    if (name === 'trigger') assert.equal(w.q('SELECT COUNT(*) AS n FROM invitations')[0].n, 1);
  });
  test(`${name}: a replay answers the first status and { replayed: true }, and the key row holds hashes only`, async () => {
    const w = edge(), call = send(w);
    const first = await call(body, 'k-replay');
    const again = await call(body, 'k-replay');
    assert.equal(again.status, first.status); assert.deepEqual(again.body, { replayed: true });
    const rows = w.q('SELECT * FROM inbound_keys');
    assert.equal(rows.length, 1); assert.equal(rows[0].status, 'done'); assert.equal(rows[0].tenant, TID);
    assert.match(rows[0].key, /^[0-9a-f]{64}$/); assert.match(rows[0].body_hash, /^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(rows).includes('example.com') && !JSON.stringify(rows).includes('k-replay'), 'no address, no key as sent');
  });
}

test('trigger: a delivery with a new key is a new request, so a closed invitation can be invited again on purpose', async () => {
  const w = edge();
  const a = await w.trigger(EVENT, 'k-new-1');
  w.lib.updateInvitation(PERSON, a.body.id, { action: 'dismiss' });
  const b = await w.trigger(EVENT, 'k-new-2');
  assert.equal(b.status, 201); assert.notEqual(b.body.id, a.body.id);
  assert.equal(w.q('SELECT COUNT(*) AS n FROM invitations')[0].n, 2);
});

test('trigger: a failed request on a fresh store (the outreach tables not yet created) is 400, its key is free again, and the retry works', async () => {
  const w = edge();
  const bad = await w.trigger({ reason: 'milestone' }, 'k-fix');
  assert.equal(bad.status, 400);
  assert.equal(w.q('SELECT COUNT(*) AS n FROM inbound_keys')[0].n, 0);
  const good = await w.trigger({ ...EVENT, reason: 'milestone' }, 'k-fix');
  assert.equal(good.status, 201);
  const staffed = await w.trigger({ ...EVENT, projectId: 'PRJ-7', managerEmail: 'boss@example.com', managerName: 'Boss', endDate: '2026-12-20' }, 'k-staff');
  assert.equal(staffed.status, 201);
  assert.equal(w.q('SELECT COUNT(*) AS n FROM outreach')[0].n, 4, 'two channels for each of the two invitations');
});

test('directory push: a final part refused for missing parts is not remembered; sent again after the missing part it applies', async () => {
  const w = edge(), batch = 'd'.repeat(32);
  const final = { batch, part: 2, final: true, rows: [{ email: 'p2@example.com' }] }, first = { batch, part: 1, final: false, rows: [{ email: 'p1@example.com' }] };
  const early = await w.push(final, 'k-final');
  assert.equal(early.status, 409); assert.equal(early.body.code, 'PARTS_MISSING');
  assert.equal((await w.push(first, 'k-part-1')).status, 200);
  const late = await w.push(final, 'k-final');
  assert.equal(late.status, 200); assert.notEqual(late.body.replayed, true);
  assert.equal(w.q("SELECT COUNT(*) AS n FROM directory WHERE source = 'dna'")[0].n, 2);
});

test('the library object runs an internal trigger with no key as before (the key is required at the Worker, not inside)', async () => {
  const w = edge();
  const res = await libraryRoutes(new Request('https://atlas.internal/api/library/trigger', { method: 'POST', body: JSON.stringify(EVENT),
    headers: { 'x-atlas-user': 'pm-system', 'x-atlas-role': 'system', 'x-atlas-tenant': TID, 'x-atlas-tenant-enforced': '1', 'x-atlas-idp': 'e30' } }), w.lib, { env: w.env });
  assert.equal(res.status, 201);
  assert.equal(w.q('SELECT COUNT(*) AS n FROM inbound_keys')[0].n, 0);
});

// ---- review fix L2: the library hashes the bytes it parsed, whatever x-atlas-body-hash says ----
const direct = (w, body, key, extra = {}) => libraryRoutes(new Request('https://atlas.internal/api/library/trigger', { method: 'POST', body: JSON.stringify(body),
  headers: { 'x-atlas-user': 'pm-system', 'x-atlas-role': 'system', 'x-atlas-tenant': TID, 'x-atlas-tenant-enforced': '1', 'x-atlas-idp': 'e30', 'Idempotency-Key': key, ...extra } }), w.lib, { env: w.env });
test('a forwarded x-atlas-body-hash is not trusted: two bodies under one key with the same forged hash are still 409 IDEMPOTENCY_KEY_REUSED', async () => {
  const w = edge(), forged = { 'x-atlas-body-hash': 'f'.repeat(64) };
  assert.equal((await direct(w, EVENT, 'k-forge', forged)).status, 201);
  const other = await direct(w, { ...EVENT, projectId: 'PRJ-9' }, 'k-forge', forged);
  assert.equal(other.status, 409); assert.equal((await other.json()).code, 'IDEMPOTENCY_KEY_REUSED');
  assert.equal(w.q('SELECT COUNT(*) AS n FROM invitations')[0].n, 1);
  const same = await direct(w, EVENT, 'k-forge', { 'x-atlas-body-hash': '0'.repeat(64) }); // the same bytes with another header: a replay
  assert.deepEqual(await same.json(), { replayed: true });
});

// ---- review fix L4: refusals made inside the library object reach the security log, as a code and a status only ----
test('a reuse refusal from the library is logged as inbound_reject with its code and 409, never the key or the body', async () => {
  const w = edge();
  await w.trigger(EVENT, 'k-log-1');
  assert.equal((await w.trigger({ ...EVENT, projectId: 'PRJ-9' }, 'k-log-1')).status, 409);
  const line = w.logs.find(l => l.reason === 'IDEMPOTENCY_KEY_REUSED');
  assert.ok(line, 'logged'); assert.equal(line.event, 'inbound_reject'); assert.equal(line.status, 409);
  const text = JSON.stringify(w.logs);
  assert.ok(!text.includes('k-log-1') && !text.includes('example.com') && !text.includes('PRJ-9'));
});
test('an in-progress refusal on the push is logged the same way, and an ordinary 409 is not', async () => {
  const w = edge(), batch = 'e'.repeat(32), part = { batch, part: 1, final: false, rows: [{ email: 'p1@example.com' }] };
  const early = await w.push({ batch, part: 2, final: true, rows: [{ email: 'p2@example.com' }] }, 'k-log-2'); // PARTS_MISSING
  assert.equal(early.status, 409);
  assert.ok(!w.logs.some(l => l.event === 'inbound_reject'), 'a PARTS_MISSING 409 is not an idempotency refusal');
  const { sha256Hex, identify } = await import('../src/inbound-keys.js');
  const id = await identify({ tenant: TID, source: 'directory', key: 'k-log-3', bodyHash: await sha256Hex(JSON.stringify(part)) });
  w.lib.recorded(() => w.lib.exec("INSERT INTO inbound_keys (tenant, source, key, body_hash, status, response_status, created_at) VALUES (?, ?, ?, ?, 'processing', 0, ?)", id.tenant, id.source, id.key, id.bodyHash, w.lib.now()));
  const r = await w.push(part, 'k-log-3');
  assert.equal(r.status, 409); assert.equal(r.body.code, 'IDEMPOTENCY_IN_PROGRESS');
  assert.ok(w.logs.some(l => l.event === 'inbound_reject' && l.reason === 'IDEMPOTENCY_IN_PROGRESS' && l.status === 409));
});
