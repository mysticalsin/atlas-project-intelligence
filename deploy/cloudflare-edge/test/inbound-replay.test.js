// ATL-23 step 0: what a replayed inbound call does today, through the real Worker `handle` and the real library object.
// The calls carry an Idempotency-Key. Before step 3 the Worker ignores it, so the "closed invitation" test fails on that code (the claim holds);
// the open-invitation and push-replay tests pass on it and stay as regression tests. No network; the secrets and addresses are synthetic.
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
  const post = async (path, secret, body, key) => {
    const headers = { Authorization: 'Bearer ' + secret, ...(key ? { 'Idempotency-Key': key } : {}) };
    const r = await handle(new Request(ORIGIN + path, { method: 'POST', body: JSON.stringify(body), headers }), env, '', { log: () => {} });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  return {
    lib, env,
    trigger: (body, key) => post('/api/triggers', env.TRIGGER_SECRET, body, key),
    push: (body, key) => post('/api/directory/push', env.DIRECTORY_PUSH_SECRET, body, key),
    q: (sql, ...p) => sqlOf(lib).exec(sql, ...p).toArray(),
  };
}
const EVENT = { email: 'ana@example.com', reason: 'project_end', projectId: 'PRJ-1', title: 'Rollout' };
const PERSON = { email: 'ana@example.com', role: 'consultant', tenant: TID, tenantEnforced: true };

test('a replayed trigger while the invitation is open answers that invitation (natural key, already true today)', async () => {
  const w = edge();
  const a = await w.trigger(EVENT, 'k-open-1'), b = await w.trigger(EVENT, 'k-open-1');
  assert.equal(a.status, 201); assert.equal(b.status, 201);
  assert.equal(b.body.id, a.body.id);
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
