// swarm/once: SCIM provisioning and lockout (ATL-125b) under retries, duplicates and races.
// Invariants:
//   L1 (the documented contract, src/scim.js): a SCIM write handled by an isolate refreshes that isolate's verdict at once. After the write is
//      acknowledged, a lockout check that starts on that isolate never answers with a verdict older than the write (until another write or the TTL).
//   L2: a person last known on this isolate to be deprovisioned stays blocked when the store cannot answer.
//   P1: Entra's retries are idempotent: every SCIM operation delivered twice (in a row or at the same time) leaves the store, the lockout answer and
//      the audit trail exactly as one delivery does.
// No network, no secret: every token here is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { TID, OID, ORIGIN, PAGE, directEnv, network, mkDeps, get, sessionCookie, hexLibrary } from './wire-helpers.js';
import { KEY as APIKEY } from './api-helpers.js';
import { sqlOf } from './hold.js';
import { handle } from '../src/app.js';
import { libraryRoutes } from '../src/library-routes.js';
import { subjectDeprovisioned, noteVerdict, resetLockoutCache, LOCKOUT_TTL_MS } from '../src/scim.js';
import { forAll } from './prop.js';

const NOW = Date.UTC(2026, 11, 12, 10, 0, 0);
const SUB = `${TID}:${OID}`;
const base = { SCIM_ENABLED: '1', SCIM_TENANT: TID, IDENTITY_SOURCE: 'entra', ENTRA_TENANTS: TID };
const flush = async (n = 8) => { for (let i = 0; i < n; i++) await null; };
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

// ---- L1/L2 at the unit level: one isolate, one person, a store that is linearizable, checks whose read and answer are scheduled by the test ----
// steps: req (a page request starts a lockout check), write (a SCIM write on THIS isolate commits to the store; its noteVerdict comes at a
// later `note` step, as in scimRoutes), ext (a SCIM write on another isolate: the store only), read (the in-flight check reads the store now),
// answer | fail (the in-flight check returns what it read, or throws), tick (the clock moves).
export async function lockoutRun(steps) {
  resetLockoutCache();
  const store = { value: false, seq: 0 }, notes = [], pendingNotes = [], results = [], slog = { log() {} };
  let t = NOW, flight = null;
  const check = () => { flight = { d: deferred(), read: null }; return flight.d.promise; };
  const lastNote = () => notes.at(-1) || null;
  for (const s of steps) {
    if (s[0] === 'req') {
      const note = lastNote(), start = t, entry = { start, note, value: undefined, readSeq: undefined };
      results.push(entry);
      subjectDeprovisioned({ env: base, sub: SUB, check, now: () => t, slog, timeoutMs: 1e9 }).then(v => { entry.value = v; });
    } else if (s[0] === 'write') { store.value = s[1]; store.seq++; pendingNotes.push({ value: s[1], seq: store.seq }); }
    else if (s[0] === 'ext') { store.value = s[1]; store.seq++; }
    else if (s[0] === 'note' && pendingNotes.length) { const n = pendingNotes.shift(); noteVerdict(TID, OID, n.value, () => t); notes.push({ ...n, at: t }); }
    else if (s[0] === 'read' && flight && !flight.read) flight.read = { value: store.value, seq: store.seq };
    else if ((s[0] === 'answer' || s[0] === 'fail') && flight) {
      const f = flight; flight = null;
      if (s[0] === 'fail') f.d.reject(new Error('store down'));
      else { const r = f.read || { value: store.value, seq: store.seq }; f.d.resolve({ deprovisioned: r.value }); }
    } else if (s[0] === 'tick') t += s[1];
    await flush();
  }
  if (flight) { const r = flight.read || { value: store.value }; flight.d.resolve({ deprovisioned: r.value }); }
  await flush(20);
  return { results, notes, store };
}
// L1: a request that starts within the TTL of the latest verdict this isolate acknowledged (a SCIM write it handled) answers exactly that
// verdict. (Writes on other isolates may stay unseen for the TTL: that is the documented cross-isolate delay, not checked here.)
export function lockoutHolds({ results }) {
  for (const r of results) {
    assert.notEqual(r.value, undefined, 'every check answered');
    if (!r.note || r.start - r.note.at >= LOCKOUT_TTL_MS) continue;
    assert.equal(r.value, r.note.value, `a check that started ${r.start - r.note.at} ms after this isolate acknowledged "deprovisioned: ${r.note.value}" answered ${r.value}`);
  }
}

test('L1 counterexample: a check in flight when this isolate handles a deprovision must not overwrite the fresher verdict with its stale answer', async () => {
  const steps = [['req'], ['read'], ['write', true], ['note'], ['answer'], ['tick', 1000], ['req']];
  const run = await lockoutRun(steps);
  assert.equal(run.results[1].value, true, 'the leaver is blocked on the isolate that handled the deprovision');
  lockoutHolds(run);
});

test('L2: a deprovision acknowledged while a failing check is in flight keeps the person blocked through the store outage', async () => {
  const steps = [['tick', LOCKOUT_TTL_MS + 1], ['req'], ['write', true], ['note'], ['fail'], ['req']];
  const run = await lockoutRun(steps);
  assert.equal(run.results[0].value, true, 'the failing check falls back to the verdict this isolate knows now');
  assert.equal(run.results[1].value, true);
});

const STEP = r => r.weighted([[3, ['req']], [2, ['write', r.bool()]], [2, ['note']], [1, ['ext', r.bool()]], [3, ['read']], [3, ['answer']], [1, ['fail']], [1, ['tick', r.pick([1, 1000, 30000, LOCKOUT_TTL_MS + 1])]]]);
test('property L1: under any interleaving of checks, store reads, writes on this and other isolates, failures and clock steps, no check answers older than an acknowledged write', async () => {
  await forAll('lockout never older than an acknowledged write', r => r.array(STEP, 4, 40), async steps => lockoutHolds(await lockoutRun(steps)), { seed: 0x5c1, runs: 400 });
});

// ---- the same race end to end: the Worker's page path and its /scim/v2 PATCH on one isolate, the real store behind a gated namespace ----
const TOKEN = 'scim-test-token-0123456789-abcdefghijklmnop-not-real';
const USER = 'urn:ietf:params:scim:schemas:core:2.0:User', PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
const deps = () => mkDeps(network({ keys: [APIKEY] }));
function gated(lib, env) {
  const gate = { hold: null, reached: false, arrived: deferred() };
  const ns = { idFromName: n => n, get: () => ({ fetch: async request => {
    const res = await libraryRoutes(request, lib, { env });
    if (new URL(request.url).pathname === '/api/library/scim/check' && gate.hold) { const g = gate.hold; gate.hold = null; gate.reached = true; gate.arrived.resolve(); await g.promise; }
    return res;
  } }) };
  return { ns, gate };
}
async function scimWorld() {
  resetLockoutCache();
  const lib = await hexLibrary(), env = directEnv({ SCIM_ENABLED: '1', SCIM_TOKEN: TOKEN, SCIM_TENANT: TID });
  const { ns, gate } = gated(lib, env); env.LIBRARY = ns;
  const call = request => handle(request, env, PAGE, { entra: deps() });
  const scim = (path, method = 'GET', body) => call(new Request(ORIGIN + '/scim/v2' + path, { method, headers: { authorization: 'Bearer ' + TOKEN, ...(body ? { 'content-type': 'application/scim+json' } : {}) }, body: body ? JSON.stringify(body) : undefined }));
  return { lib, env, gate, call, scim };
}

test('end to end: the deprovision PATCH lands while a page request\'s lockout check is in flight; the next page request on this isolate is 403 BLOCKED', async () => {
  const w = await scimWorld();
  const made = await (await w.scim('/Users', 'POST', { schemas: [USER], userName: 'ada@example.test', displayName: 'Ada', externalId: OID, active: true })).json();
  resetLockoutCache(); // the create's verdict is gone (another isolate, or the TTL passed)
  const cookie = await sessionCookie();
  const hold = deferred(); w.gate.hold = hold;
  const first = w.call(get('/api/bootstrap', { cookie })); // its check reads "active" in the store, then its answer is held
  // Wait for the check to reach the gate by signal, not a tick count: the sign-in crypto takes real time on a slow runner.
  await Promise.race([w.gate.arrived.promise, new Promise(r => setTimeout(r, 5000))]);
  assert.equal(w.gate.reached, true);
  const patched = await w.scim('/Users/' + made.id, 'PATCH', { schemas: [PATCH], Operations: [{ op: 'replace', path: 'active', value: 'False' }] });
  assert.equal(patched.status, 200);
  hold.resolve();
  await first;
  const next = await w.call(get('/api/bootstrap', { cookie }));
  assert.equal(next.status, 403, 'the isolate that acknowledged the deprovision lets the leaver in');
  assert.equal((await next.json()).code, 'BLOCKED');
});

// ---- P1: Entra retries. Every operation is delivered twice, in a row or at once; the result must be what one delivery gives. ----
const OIDS = [OID, 'cccccccc-cccc-4ccc-8ccc-cccccccccc01', 'cccccccc-cccc-4ccc-8ccc-cccccccccc02'];
const OP = r => ({ who: r.int(0, OIDS.length - 1), kind: r.weighted([[3, 'create'], [3, 'deactivate'], [2, 'reactivate'], [1, 'rename'], [2, 'delete']]), twice: r.pick(['seq', 'together']), inactive: r.bool(0.2) });
export async function provisionRun(ops) {
  const w = await scimWorld();
  const model = OIDS.map(() => ({ id: null, active: false, deleted: false, exists: false, name: '' }));
  let changes = 0, gen = 0;
  const send = (op, m, i) => {
    if (op.kind === 'create') return w.scim('/Users', 'POST', { schemas: [USER], userName: `p${i}.${m.nameN ?? 0}@example.test`, displayName: 'P' + i, externalId: OIDS[i], active: !op.inactive });
    if (!m.id) return null;
    if (op.kind === 'delete') return w.scim('/Users/' + m.id, 'DELETE');
    const ops = op.kind === 'rename' ? [{ op: 'replace', path: 'userName', value: `p${i}.${op.nameN}@example.test` }] : [{ op: 'replace', path: 'active', value: op.kind === 'deactivate' ? 'False' : 'True' }];
    return w.scim('/Users/' + m.id, 'PATCH', { schemas: [PATCH], Operations: ops });
  };
  for (const op of ops) {
    const m = model[op.who];
    if (op.kind === 'rename') op.nameN = ++gen;
    if (op.kind !== 'create' && !m.id) continue; // a PATCH or DELETE before the person was ever created: Entra has no id to call
    const once = () => send(op, m, op.who);
    const answers = op.twice === 'together' ? await Promise.all([once(), once()]) : [await once(), await once()];
    const status = answers.map(a => a.status).sort();
    // The model: one delivery's effect.
    const live = m.exists && !m.deleted;
    if (op.kind === 'create') {
      if (live) assert.deepEqual(status, [409, 409], 'a create of a live person is a uniqueness conflict');
      else { assert.deepEqual(status, [201, 409], 'one create, the retry is a conflict'); const body = await answers.find(a => a.status === 201).json(); m.id = body.id; m.exists = true; m.deleted = false; m.active = !op.inactive; m.nameN = 0; changes += op.inactive ? 2 : 1; }
    } else if (op.kind === 'delete') {
      if (live) { assert.deepEqual(status, [204, 404]); m.deleted = true; m.active = false; changes += 1; }
      else assert.deepEqual(status, [404, 404]);
    } else if (!live) assert.deepEqual(status, [404, 404]);
    else {
      assert.deepEqual(status, [200, 200], 'a PATCH is idempotent');
      if (op.kind === 'deactivate' && m.active) { m.active = false; changes += 1; }
      if (op.kind === 'reactivate' && !m.active) { m.active = true; changes += 1; }
      if (op.kind === 'rename') { m.nameN = op.nameN; changes += 1; }
    }
    // The store and the lockout answer equal the model after every operation.
    for (let i = 0; i < OIDS.length; i++) {
      const row = sqlOf(w.lib).exec("SELECT name FROM sqlite_master WHERE name = 'scim_users'").toArray().length ? sqlOf(w.lib).exec('SELECT * FROM scim_users WHERE oid = ?', OIDS[i]).toArray() : [];
      assert.ok(row.length <= 1, 'one record per objectId');
      const mi = model[i];
      if (!mi.exists) { assert.equal(row.length, 0); continue; }
      assert.equal(Number(row[0].active) === 1, mi.active, `active of ${i}`); assert.equal(Number(row[0].deleted) === 1, mi.deleted, `deleted of ${i}`);
      const check = await libraryRoutes(new Request('https://atlas.internal/api/library/scim/check?oid=' + OIDS[i], { headers: { 'x-atlas-user': 'scim', 'x-atlas-role': 'system', 'x-atlas-tenant': TID, 'x-atlas-tenant-enforced': '1' } }), w.lib, { env: w.env });
      assert.equal((await check.json()).deprovisioned, !mi.active || mi.deleted, `lockout of ${i}`);
    }
    const audited = sqlOf(w.lib).exec("SELECT COUNT(*) AS n FROM audit WHERE actor = 'scim'").toArray()[0].n;
    assert.equal(audited, changes, 'one audit row per effective change: a retried delivery adds none');
  }
}
test('property P1: SCIM operations delivered twice (in a row or at the same time) have exactly the effect of one delivery', async () => {
  await forAll('scim retries idempotent', r => r.array(OP, 3, 10), async ops => provisionRun(ops), { seed: 0x5c2, runs: 25 });
});

// Replay every saved counterexample of this area (fixtures/swarm-seeds/once/scim-*.json).
test('replay seeds: every saved SCIM counterexample now holds', async () => {
  const dir = new URL('./fixtures/swarm-seeds/once/', import.meta.url);
  const files = readdirSync(dir).filter(f => /^scim-.*\.json$/.test(f));
  assert.ok(files.length >= 1);
  for (const f of files) {
    const seed = JSON.parse(readFileSync(new URL(f, dir), 'utf8'));
    if (seed.kind === 'lockout') lockoutHolds(await lockoutRun(seed.input));
    else await provisionRun(seed.input);
  }
});
