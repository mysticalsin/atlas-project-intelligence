// ATL-112: the point-in-time restore of ONE LibraryStore object, through the real Worker handle() and real Library objects over a fake
// storage that implements the documented PITR API (test/fake-pitr-storage.js). No Cloudflare call is made.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { libraryRoutes } from '../src/library-routes.js';
import { auditKey } from '../src/audit-chain.js';
import { ENV, ORIGIN, session } from './security-harness.js';
import { FakeObject, FakeAbort } from './fake-pitr-storage.js';

const A = 'abcdefab-cdef-4abc-8def-0123456789ab', B = 'bbbbbbbb-cccc-4ddd-8eee-ffff00001111', OID1 = '66666666-7777-4888-8999-000000000001', OID2 = '66666666-7777-4888-8999-000000000002';
const key = auditKey({ LOG_SALT: 'synthetic-log-salt' });
const jsonH = { 'content-type': 'application/json' };
const HOUR = 36e5;
const REASON = 'rolling back a bad import of 2026-12-08';
const story = title => ({ localId: 'l-' + title.toLowerCase().replace(/\W+/g, '-'), reference: { title, stage: 'Pilot', sector: 'Insurance', consultant: { name: 'Ada Example', role: 'Consultant' },
  client: { name: 'Northwind Mutual', location: 'Example City', contact: 'Operations' }, details: { projectId: 'SYN-' + title.length, country: 'Exampleland', consultants: [] },
  answers: ['A fictional insurer had a slow queue.', 'Ada rebuilt one routing step.', 'The team kept a manual fallback.', 'The queue was shorter on a sample dashboard.', 'Sample dashboard export.', 'Similar fictional services.'],
  validation: { manager: { name: 'Sam Example', email: 'manager@example.test' }, managerStaff: false } } });

// Three objects (global, tenant A, tenant B), each with its own fake storage. The route gets the storage and an abort hook, like the Durable Object does.
function world({ routing = 'tenant', enabled = true, extraEnv = {} } = {}) {
  const objects = new Map(), opened = [], secLines = [], order = [];
  const objFor = name => { if (!objects.has(name)) objects.set(name, new FakeObject(key)); return objects.get(name); };
  const routeEnv = { ...ENV, LIBRARY_ROUTING: routing, ...(enabled ? { ATLAS_RESTORE_ENABLED: '1' } : {}), ...extraEnv };
  const LIBRARY = { idFromName: n => n, get: name => ({ fetch: r => {
    if (!opened.includes(name)) opened.push(name);
    const o = objFor(name);
    return libraryRoutes(r, o.lib, { env: routeEnv, storage: o.storage, abort: () => { order.push('abort'); o.storage.abort(); }, log: line => { secLines.push(JSON.parse(line)); order.push('sec:' + JSON.parse(line).reason); } });
  } }) };
  routeEnv.LIBRARY = LIBRARY; // the object's own env has the binding too: the restore route reaches the registry object (the restore ledger) through it
  const interview = { idFromName: n => n, get: () => ({ fetch: async () => new Response('{"ok":true}', { headers: jsonH }) }) };
  const env = { ...routeEnv, IDENTITY_SOURCE: 'entra', ENTRA_TENANTS: A + ',' + B, ATLAS_ADMIN_ROLES: 'ATLAS.Admin', LIBRARY, INTERVIEW: interview };
  return { env, routeEnv, objects, opened, secLines, order, objFor };
}
const adminOf = (env, tid, oid, email) => session(env, { email, custom: { tid, oid, roles: ['ATLAS.Admin'] } });
const userOf = (env, tid, oid, email) => session(env, { email, custom: { tid, oid, roles: [] } });
const rowsHash = o => createHash('sha256').update(JSON.stringify(o.storage.sql.exec('SELECT seq, hash FROM audit ORDER BY seq').toArray())).digest('hex');
const storyCount = o => o.storage.sql.exec('SELECT COUNT(*) AS n FROM refs').toArray()[0].n;
const post = (me, path, body, headers = {}) => me.go('/api/library/admin/restore' + path, { method: 'POST', body: JSON.stringify(body), headers: { ...jsonH, ...headers } });

// Tenant A has two stories at "an hour ago" (recovery point P1), then a third and fourth ("the bad import"). B and global hold their own rows.
async function seeded(opts) {
  const w = world(opts);
  const ada = await adminOf(w.env, A, OID1, 'ada@example.test');
  const save = async (me, t) => assert.equal((await me.go('/api/library', { method: 'POST', body: JSON.stringify(story(t)), headers: jsonH })).status, 201);
  await save(ada, 'Northwind queue pilot'); await save(ada, 'Northwind second pilot');
  const tenantA = w.objFor('tenant:' + A);
  const p1 = tenantA.storage.mark(Date.now() - HOUR);
  await save(ada, 'Bad import one'); await save(ada, 'Bad import two');
  const bob = await adminOf(w.env, B, OID2, 'bob@example.test');
  await save(bob, 'Contoso story');
  const tenantB = w.objFor('tenant:' + B);
  tenantB.storage.mark(Date.now() - HOUR / 2);
  w.secLines.length = 0; w.order.length = 0; w.opened.length = 0;
  return { w, ada, bob, tenantA, tenantB, p1 };
}
const at = () => new Date(Date.now() - HOUR / 2).toISOString(); // between P1 (1 h ago) and now

test('dry run returns the bookmark for the requested time and what would happen, and changes nothing', async () => {
  const { w, ada, tenantA, tenantB, p1 } = await seeded();
  const before = { a: rowsHash(tenantA), b: rowsHash(tenantB), refs: storyCount(tenantA) };
  const res = await post(ada, '/dry-run', { at: at() });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json();
  assert.equal(body.dryRun, true);
  assert.equal(body.bookmark, p1, 'the bookmark of the recovery point at or before the time');
  assert.equal(body.enabled, true);
  assert.ok(body.chain.n > 0 && /^[0-9a-f]{16,}$/.test(body.chain.head), 'the chain position that a restore would rewind from');
  assert.ok(Array.isArray(body.wouldDo) && body.wouldDo.length >= 3);
  assert.deepEqual(w.opened, ['tenant:' + A], 'only the admin\'s own tenant object was opened');
  assert.equal(tenantA.storage.pendingRestore, null);
  assert.ok(!tenantA.storage.calls.includes('onNextSessionRestoreBookmark') && !tenantA.storage.calls.includes('abort'));
  assert.deepEqual({ a: rowsHash(tenantA), b: rowsHash(tenantB), refs: storyCount(tenantA) }, before, 'no row changed');
  assert.deepEqual(w.secLines.filter(l => l.event === 'audit_restore'), [], 'a dry run writes no restore line');
});

test('dry run still works while the switch is off, and says so', async () => {
  const { ada } = await seeded({ enabled: false });
  const body = await (await post(ada, '/dry-run', { at: at() })).json();
  assert.equal(body.enabled, false);
});

test('a real restore is refused unless ATLAS_RESTORE_ENABLED is 1', async () => {
  for (const enabled of [false]) {
    const { ada, tenantA, w } = await seeded({ enabled });
    const dry = await (await post(ada, '/dry-run', { at: at() })).json();
    const res = await post(ada, '', { at: at(), confirmBookmark: dry.bookmark, reason: REASON });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, 'RESTORE_DISABLED');
    assert.equal(tenantA.storage.pendingRestore, null);
    assert.ok(!tenantA.storage.calls.includes('abort'));
    assert.deepEqual(w.secLines.filter(l => l.event === 'audit_restore').map(l => l.reason), ['RESTORE_REFUSED']);
  }
  for (const value of ['0', 'true', 'yes', ' 1 ']) {
    const { ada, tenantA } = await seeded({ enabled: false, extraEnv: { ATLAS_RESTORE_ENABLED: value } });
    const dry = await (await post(ada, '/dry-run', { at: at() })).json();
    assert.equal((await post(ada, '', { at: at(), confirmBookmark: dry.bookmark, reason: REASON })).status, 409, `value ${JSON.stringify(value)} does not enable it`);
    assert.equal(tenantA.storage.pendingRestore, null);
  }
});

test('a real restore is refused without the confirmation, with a wrong one, or without a reason', async () => {
  const { ada, tenantA } = await seeded();
  const dry = await (await post(ada, '/dry-run', { at: at() })).json();
  const cases = [
    [{ at: at(), reason: REASON }, 'CONFIRMATION_REQUIRED'],
    [{ at: at(), confirmBookmark: 'not-the-bookmark', reason: REASON }, 'CONFIRMATION_MISMATCH'],
    [{ at: at(), confirmBookmark: dry.bookmark }, 'REASON_REQUIRED'],
    [{ at: at(), confirmBookmark: dry.bookmark, reason: '   ' }, 'REASON_REQUIRED'],
    [{ confirmBookmark: dry.bookmark, reason: REASON }, 'TIME_REQUIRED'],
    [{ at: new Date(Date.now() + HOUR).toISOString(), confirmBookmark: dry.bookmark, reason: REASON }, 'TIME_IN_FUTURE'],
    [{ at: new Date(Date.now() - 31 * 24 * HOUR).toISOString(), confirmBookmark: dry.bookmark, reason: REASON }, 'TIME_TOO_OLD'],
  ];
  for (const [body, code] of cases) {
    const res = await post(ada, '', body);
    assert.ok(res.status >= 400 && res.status < 500, code + ' ' + res.status);
    assert.equal((await res.json()).code, code);
  }
  assert.equal(tenantA.storage.pendingRestore, null);
  assert.ok(!tenantA.storage.calls.includes('abort'));
  assert.equal(storyCount(tenantA), 4);
});

test('a confirmed restore writes the security lines BEFORE it restarts, rewinds only the admin\'s own tenant object, and leaves the others untouched', async () => {
  const { w, ada, tenantA, tenantB, p1 } = await seeded();
  const glob = w.objFor('global'); glob.lib; // the global object exists too (its constructor creates the schema)
  const globalBefore = rowsHash(glob), bBefore = rowsHash(tenantB), bStories = storyCount(tenantB), nBefore = tenantA.lib.chainStatus().n;
  const dry = await (await post(ada, '/dry-run', { at: at() })).json();
  w.secLines.length = 0; w.order.length = 0;
  const res = await post(ada, '', { at: at(), confirmBookmark: dry.bookmark, reason: REASON });
  assert.ok(ada.logs.some(l => l.event === 'audit_restore' && l.reason === 'RESTORE_FORWARDED' && /^[0-9a-f]{16}$/.test(l.subj)), 'the Worker leaves a pseudonymous who line');
  assert.equal(res.status, 500, 'the object restarted under the request (a FakeAbort), the Worker answers its generic error');
  // (the fake's abort is a throw the route's catch-all logs as internal_error; the real ctx.abort() is not catchable, so that line is the fake's only)
  const upToAbort = w.order.slice(0, w.order.indexOf('abort') + 1);
  assert.deepEqual(upToAbort, ['sec:RESTORE_REQUESTED', 'sec:RESTORE_ARMED', 'abort'], 'both lines are written before the restart, and abort follows them');
  const requested = w.secLines.find(l => l.reason === 'RESTORE_REQUESTED'), armed = w.secLines.find(l => l.reason === 'RESTORE_ARMED');
  assert.equal(requested.event, 'audit_restore'); assert.equal(requested.n, nBefore); assert.equal(requested.head, dry.chain.head.slice(0, 40));
  assert.match(armed.undo, /^[0-9a-f-]+$/, 'the bookmark that undoes this restore is logged');
  assert.equal(armed.bookmark, p1);
  assert.ok(!JSON.stringify(w.secLines).includes('ada@example.test') && !JSON.stringify(w.secLines).includes(REASON), 'no e-mail and no free text in the security log');
  // the restart applied the restore
  assert.equal(storyCount(tenantA), 2, 'tenant A is back at the recovery point');
  assert.equal(rowsHash(glob), globalBefore, 'the global object is untouched');
  assert.equal(rowsHash(tenantB), bBefore, "tenant B's audit chain is untouched");
  assert.equal(storyCount(tenantB), bStories);
  assert.ok(!tenantB.storage.calls.includes('abort') && !glob.storage.calls.includes('abort'));
  assert.deepEqual(w.opened.filter(n => n !== 'tenant:' + A), ['registry'], 'only tenant A\'s object was opened, plus the registry object that holds the restore ledger');
  const ledger = JSON.parse(w.objFor('registry').storage.sql.exec("SELECT value FROM vector_state WHERE name = ?", 'restore:tenant:' + A).toArray()[0].value);
  assert.deepEqual({ state: ledger.state, n: ledger.n, undo: ledger.undo }, { state: 'armed', n: nBefore, undo: armed.undo }, 'the restore is recorded where the restore cannot rewind it');
});

test('a tenant in a header or in the body is ignored: the object is the verified admin\'s own tenant', async () => {
  const { w, ada, tenantB } = await seeded();
  const dry = await (await post(ada, '/dry-run', { at: at(), tenant: B }, { 'x-atlas-tenant': B, 'x-atlas-tenant-enforced': '0' })).json();
  assert.ok(dry.bookmark);
  await post(ada, '', { at: at(), tenant: B, confirmBookmark: dry.bookmark, reason: REASON }, { 'x-atlas-tenant': B });
  assert.deepEqual(w.opened.filter(n => n !== 'registry'), ['tenant:' + A]);
  assert.ok(!tenantB.storage.calls.includes('getBookmarkForTime'), "tenant B's storage was never asked for a bookmark");
  assert.equal(storyCount(tenantB), 1);
});

test('global routing targets the global object', async () => {
  const w = world({ routing: 'global', extraEnv: { ATLAS_SYSTEM_TENANT: A } });
  const ada = await adminOf(w.env, A, OID1, 'ada@example.test');
  await ada.go('/api/library', { method: 'POST', body: JSON.stringify(story('Only story')), headers: jsonH });
  w.objFor('global').storage.mark(Date.now() - HOUR);
  const dry = await (await post(ada, '/dry-run', { at: at() })).json();
  assert.ok(dry.bookmark);
  assert.deepEqual(w.opened, ['global']);
});

test('a person who is not an admin gets 403 on every restore route and nothing is touched', async () => {
  const { w, tenantA } = await seeded();
  const eve = await userOf(w.env, A, OID2, 'eve@example.test');
  for (const [path, body] of [['/dry-run', { at: at() }], ['', { at: at(), confirmBookmark: 'x', reason: REASON }], ['/reconcile', { reason: REASON, undo: 'x', from: { n: 99, head: 'a'.repeat(32) } }], ['/witnesses', { witnesses: [] }]]) {
    assert.equal((await post(eve, path, body)).status, 403, path);
  }
  assert.equal((await eve.go('/api/library/admin/restore')).status, 403);
  assert.equal(tenantA.storage.calls.length, 0, 'the object was not asked for anything');
  assert.equal(tenantA.storage.pendingRestore, null);
  assert.ok(!tenantA.storage.calls.includes('abort'));
});

test('the restore routes need the CSRF token and a same-origin request like every admin write', async () => {
  const { ada, tenantA } = await seeded();
  assert.equal((await ada.go('/api/library/admin/restore/dry-run', { method: 'POST', body: '{}', headers: jsonH, csrf: false })).status, 403);
  assert.equal((await ada.go('/api/library/admin/restore/dry-run', { method: 'POST', body: '{}', headers: jsonH, origin: 'https://evil.example' })).status, 403);
  assert.equal(tenantA.storage.calls.length, 0);
});

test('restore is rate limited per admin: the bucket is spent before the object is touched', async () => {
  const w = world({ extraEnv: { RL_RESTORE_HOUR: '2' } });
  const ada = await adminOf(w.env, A, OID1, 'ada@example.test');
  const o = w.objFor('tenant:' + A);
  o.storage.mark(Date.now() - HOUR);
  const spent = [];
  w.env.INTERVIEW = { idFromName: n => n, get: () => ({ fetch: async r => {
    const check = (await r.json()).checks[0]; spent.push(check.bucket);
    return spent.filter(b => b === check.bucket).length > check.max ? new Response('{"retryAfter":60}', { status: 429, headers: jsonH }) : new Response('{"ok":true}', { headers: jsonH });
  } }) };
  assert.equal((await post(ada, '/dry-run', { at: at() })).status, 200);
  assert.equal((await post(ada, '/dry-run', { at: at() })).status, 200);
  const calls = o.storage.calls.length;
  const third = await post(ada, '/dry-run', { at: at() });
  assert.equal(third.status, 429);
  assert.deepEqual([...new Set(spent)], ['restore']);
  assert.equal(o.storage.calls.length, calls, 'the limited request never reached the object');
});

test('without the PITR API (local dev) the route answers 501 and does nothing', async () => {
  const w = world();
  const ada = await adminOf(w.env, A, OID1, 'ada@example.test');
  await ada.go('/api/library', { method: 'POST', body: JSON.stringify(story('Only story')), headers: jsonH });
  const o = w.objFor('tenant:' + A);
  o.storage.getBookmarkForTime = undefined; o.storage.onNextSessionRestoreBookmark = undefined;
  const res = await post(ada, '/dry-run', { at: at() });
  assert.equal(res.status, 501);
  assert.equal((await res.json()).code, 'PITR_UNAVAILABLE');
});

test('after a restore to T-1 the chain verifies, and the witness that is ahead is reconciled by an explicit, signed rewind record', async () => {
  const { w, ada, tenantA, p1 } = await seeded();
  // what the nightly job logged outside the database before the restore: the chain position and head at that time
  const ahead = tenantA.lib.chainStatus();
  const headRow = tenantA.storage.sql.exec('SELECT head FROM audit_checkpoint WHERE id = 1').toArray()[0].head;
  const witness = { n: ahead.n, head: headRow.slice(0, 32), at: Date.now() - 1000 };
  const dry = await (await post(ada, '/dry-run', { at: at() })).json();
  w.secLines.length = 0;
  await post(ada, '', { at: at(), confirmBookmark: dry.bookmark, reason: REASON });
  const undo = w.secLines.find(l => l.reason === 'RESTORE_ARMED').undo;
  // after the restart: internally consistent...
  const verdict = tenantA.lib.dailyChain({ slice: 1000, maxSlices: 1 });
  assert.equal(verdict.ok, true, JSON.stringify(verdict));
  assert.ok(verdict.checked < ahead.n);
  // ...but the witness is ahead: nothing explains it yet, so it is reported, never silently accepted
  let rep = await (await post(ada, '/witnesses', { witnesses: [witness] })).json();
  assert.equal(rep.reconciled, false);
  assert.equal(rep.results[0].status, 'UNEXPLAINED');
  // reconcile: refused if it is not a rewind, refused without a reason
  assert.equal((await post(ada, '/reconcile', { reason: REASON, undo, from: { n: 1, head: witness.head } })).status, 409);
  assert.equal((await post(ada, '/reconcile', { undo, from: { n: witness.n, head: witness.head } })).status, 400);
  const done = await post(ada, '/reconcile', { reason: REASON, undo, from: { n: witness.n, head: witness.head } });
  assert.equal(done.status, 200, await done.clone().text());
  const d = await done.json();
  assert.equal(d.reconciled, true); assert.equal(d.fromN, witness.n); assert.ok(d.toN < witness.n);
  const rewind = tenantA.storage.sql.exec("SELECT action, detail FROM audit WHERE action = 'chain rewound'").toArray();
  assert.equal(rewind.length, 1, 'one signed chain row records the rewind');
  assert.equal(JSON.parse(rewind[0].detail).fromHead, witness.head);
  assert.ok(w.secLines.some(l => l.event === 'audit_restore' && l.reason === 'RESTORE_RECONCILED'));
  // the chain is still sound with that row in it, and now the old witness is explained, explicitly
  assert.equal(tenantA.lib.dailyChain({ slice: 1000, maxSlices: 1 }).ok, true);
  rep = await (await post(ada, '/witnesses', { witnesses: [witness, { n: 1, head: 'f'.repeat(32) }] })).json();
  assert.equal(rep.results[0].status, 'REWOUND_EXPLAINED');
  assert.equal(rep.results[1].status, 'MISMATCH', 'a witness inside the kept prefix that does not match is still a failure');
  assert.equal(rep.reconciled, false);
  // the same rewind cannot be recorded twice
  assert.equal((await post(ada, '/reconcile', { reason: REASON, undo, from: { n: witness.n, head: witness.head } })).status, 409);
  // and a witness that matches the chain is a MATCH
  const row = tenantA.storage.sql.exec('SELECT hash FROM audit ORDER BY seq LIMIT 1 OFFSET 1').toArray()[0];
  const ok = await (await post(ada, '/witnesses', { witnesses: [{ n: 2, head: row.hash.slice(0, 32) }] })).json();
  assert.equal(ok.results[0].status, 'MATCH'); assert.equal(ok.reconciled, true);
  void p1;
});

test('a reconcile with no restore ahead of it (fromN not past the chain) is refused: it cannot be used to excuse a truncation', async () => {
  const { ada, tenantA } = await seeded();
  const n = tenantA.lib.chainStatus().n;
  const res = await post(ada, '/reconcile', { reason: REASON, undo: 'x', from: { n, head: 'a'.repeat(32) } });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).code, 'NOT_A_REWIND');
  assert.equal(tenantA.storage.sql.exec("SELECT COUNT(*) AS n FROM audit WHERE action = 'chain rewound'").toArray()[0].n, 0);
});

test('FakeAbort is what the fake throws, so no code after abort() runs', () => { assert.throws(() => new FakeObject(key).storage.abort(), FakeAbort); });

// Global routing: the one object holds every tenant, so a restore rewinds them all. Only an admin of the operator tenant (ATLAS_SYSTEM_TENANT)
// may arm it; an admin of any other tenant is refused before anything is armed, and the dry run says so.
test('global routing: only an admin of the operator tenant can restore the shared object; another tenant\'s admin is refused and nothing is armed', async () => {
  const w = world({ routing: 'global', extraEnv: { ATLAS_SYSTEM_TENANT: B } });
  const ada = await adminOf(w.env, A, OID1, 'ada@example.test'), bob = await adminOf(w.env, B, OID2, 'bob@example.test');
  await ada.go('/api/library', { method: 'POST', body: JSON.stringify(story('Shared story')), headers: jsonH });
  const g = w.objFor('global'); g.storage.mark(Date.now() - HOUR);
  const dryA = await (await post(ada, '/dry-run', { at: at() })).json();
  assert.equal(dryA.allowed, false, 'the dry run tells a non-operator admin the restore is not theirs to run');
  const refused = await post(ada, '', { at: at(), confirmBookmark: dryA.bookmark, reason: REASON });
  assert.equal(refused.status, 403);
  assert.equal((await refused.json()).code, 'RESTORE_SCOPE');
  assert.ok(!g.storage.calls.includes('onNextSessionRestoreBookmark'), 'nothing was armed');
  assert.ok(!w.order.includes('abort'), 'the object was not restarted');
  assert.ok(w.secLines.some(l => l.reason === 'RESTORE_REFUSED'), 'the refusal is logged');
  // the operator tenant's admin can
  const dryB = await (await post(bob, '/dry-run', { at: at() })).json();
  assert.equal(dryB.allowed, true);
  const ok = await post(bob, '', { at: at(), confirmBookmark: dryB.bookmark, reason: REASON });
  assert.equal(ok.status, 500, 'the object restarted under the request, as in tenant routing');
  assert.ok(g.storage.calls.includes('onNextSessionRestoreBookmark') && w.order.includes('abort'));
});

test('global routing with tenant enforcement and no ATLAS_SYSTEM_TENANT: every restore of the shared object is refused', async () => {
  const w = world({ routing: 'global' });
  const ada = await adminOf(w.env, A, OID1, 'ada@example.test');
  await ada.go('/api/library', { method: 'POST', body: JSON.stringify(story('Shared story')), headers: jsonH });
  const g = w.objFor('global'); g.storage.mark(Date.now() - HOUR);
  const dry = await (await post(ada, '/dry-run', { at: at() })).json();
  const res = await post(ada, '', { at: at(), confirmBookmark: dry.bookmark, reason: REASON });
  assert.equal(res.status, 403);
  assert.ok(!g.storage.calls.includes('onNextSessionRestoreBookmark'));
});

// ---- Review fixes F1 and F11: the rewind record must be proved by a real armed restore; the operator gate covers every restore route. ----
const headOf = o => o.storage.sql.exec('SELECT head FROM audit_checkpoint WHERE id = 1').toArray()[0].head.slice(0, 32);
const rewindRows = o => o.storage.sql.exec("SELECT COUNT(*) AS n FROM audit WHERE action = 'chain rewound'").toArray()[0].n;
// Global routing, operator tenant A (ada), another tenant B (bob).
async function globalWorld({ enabled = true } = {}) {
  const w = world({ routing: 'global', enabled, extraEnv: { ATLAS_SYSTEM_TENANT: A } });
  const ada = await adminOf(w.env, A, OID1, 'ada@example.test'), bob = await adminOf(w.env, B, OID2, 'bob@example.test');
  const save = async (me, t) => assert.equal((await me.go('/api/library', { method: 'POST', body: JSON.stringify(story(t)), headers: jsonH })).status, 201);
  await save(ada, 'Kept one'); await save(ada, 'Kept two');
  const g = w.objFor('global');
  g.storage.mark(Date.now() - HOUR);
  await save(ada, 'Lost one'); await save(ada, 'Lost two');
  return { w, ada, bob, g, save };
}
async function genuineRestore({ w, ada, g }) {
  const fromN = g.lib.chainStatus().n, fromHead = headOf(g);
  const preWitness = { n: fromN, head: fromHead, at: Date.now() - 1000 };
  const dry = await (await post(ada, '/dry-run', { at: at() })).json();
  w.secLines.length = 0;
  await post(ada, '', { at: at(), confirmBookmark: dry.bookmark, reason: REASON });
  const undo = w.secLines.find(l => l.reason === 'RESTORE_ARMED').undo;
  return { fromN, fromHead, preWitness, undo };
}

test('F1 repro: a tenant-B admin in global routing with the switch off cannot write a rewind row, and a later tampered witness is not explained', async () => {
  const w = world({ routing: 'global', enabled: false, extraEnv: { ATLAS_SYSTEM_TENANT: A } });
  const ada = await adminOf(w.env, A, OID1, 'ada@example.test'), bob = await adminOf(w.env, B, OID2, 'bob@example.test');
  const g = w.objFor('global');
  for (let i = 0; i < 3; i++) await ada.go('/api/library', { method: 'POST', body: JSON.stringify(story('S' + i)), headers: jsonH });
  const res = await post(bob, '/reconcile', { reason: 'cover', undo: 'x', from: { n: 1000000, head: 'a'.repeat(32) } });
  assert.equal(res.status, 403, await res.clone().text());
  assert.equal(rewindRows(g), 0, 'no rewind row was written');
  for (let i = 3; i < 6; i++) await ada.go('/api/library', { method: 'POST', body: JSON.stringify(story('S' + i)), headers: jsonH });
  const n = g.lib.chainStatus().n;
  const c = await (await post(ada, '/witnesses', { witnesses: [{ n, head: 'f'.repeat(32), at: Date.now() }, { n: n - 1, head: 'f'.repeat(32) }] })).json();
  assert.ok(c.results.every(r => r.status !== 'REWOUND_EXPLAINED'), JSON.stringify(c.results));
});

test('F1: even the operator admin with the switch on cannot record a rewind when no restore was armed', async () => {
  const { ada, g } = await globalWorld();
  const n = g.lib.chainStatus().n;
  const res = await post(ada, '/reconcile', { reason: 'cover', undo: 'x', from: { n: n + 5, head: 'a'.repeat(32) } });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).code, 'NO_RESTORE_ARMED');
  assert.equal(rewindRows(g), 0);
});

test('F1: reconcile needs the switch on, like the restore itself', async () => {
  const { w, ada, g } = await globalWorld();
  const r = await genuineRestore({ w, ada, g });
  w.routeEnv.ATLAS_RESTORE_ENABLED = '0';
  const res = await post(ada, '/reconcile', { reason: REASON, undo: r.undo, from: { n: r.fromN, head: r.fromHead } });
  assert.equal(res.status, 409); assert.equal((await res.json()).code, 'RESTORE_DISABLED');
  assert.equal(rewindRows(g), 0);
});

test('F1: genuine restore, then reconcile works once; witnesses from before the restore are explained, anything after it is not', async () => {
  const { w, ada, g, save } = await globalWorld();
  const r = await genuineRestore({ w, ada, g });
  const toN = g.lib.chainStatus().n;
  assert.ok(toN < r.fromN);
  for (const bad of [{ undo: 'nope', from: { n: r.fromN, head: r.fromHead } }, { undo: r.undo, from: { n: r.fromN + 3, head: r.fromHead } }, { undo: r.undo, from: { n: r.fromN, head: 'a'.repeat(32) } }]) {
    const res = await post(ada, '/reconcile', { reason: REASON, ...bad });
    assert.equal(res.status, 409, JSON.stringify(bad)); assert.equal((await res.json()).code, 'RESTORE_MISMATCH');
  }
  assert.equal(rewindRows(g), 0);
  const ok = await post(ada, '/reconcile', { reason: REASON, undo: r.undo, from: { n: r.fromN, head: r.fromHead } });
  assert.equal(ok.status, 200, await ok.clone().text());
  const twice = await post(ada, '/reconcile', { reason: REASON, undo: r.undo, from: { n: r.fromN, head: r.fromHead } });
  assert.equal(twice.status, 409); assert.equal((await twice.json()).code, 'ALREADY_RECORDED');
  assert.equal(rewindRows(g), 1);
  // a witness taken before the restore is explained; one with no time, or taken after the restore, is not
  let rep = await (await post(ada, '/witnesses', { witnesses: [r.preWitness, { n: r.fromN, head: r.fromHead }, { n: r.fromN, head: r.fromHead, at: Date.now() + 5000 }] })).json();
  assert.deepEqual(rep.results.map(x => x.status), ['REWOUND_EXPLAINED', 'UNEXPLAINED', 'UNEXPLAINED']);
  // rows written after the restore: a witness for them with a wrong head is never explained
  await save(ada, 'After one'); await save(ada, 'After two'); await save(ada, 'After three');
  const n = g.lib.chainStatus().n;
  assert.ok(n > toN + 1 && n <= r.fromN + 3);
  rep = await (await post(ada, '/witnesses', { witnesses: [{ n, head: 'f'.repeat(32), at: Date.now() }, { n: toN + 2, head: 'e'.repeat(32), at: Date.now() }, { n: toN + 2, head: 'e'.repeat(32) }] })).json();
  assert.ok(rep.results.every(x => x.status === 'MISMATCH' || x.status === 'UNEXPLAINED'), JSON.stringify(rep.results));
  assert.equal(rep.reconciled, false);
  rep = await (await post(ada, '/witnesses', { witnesses: [{ ...r.preWitness, n: toN + 1, head: 'd'.repeat(32) }] })).json();
  assert.equal(rep.results[0].status, 'REWOUND_EXPLAINED', 'a witness from before the restore, for a row the restore removed');
});

test('F11: in global routing a non-operator admin is refused on status, witnesses and reconcile, and the dry run shows no bookmark or chain position', async () => {
  const { bob, g } = await globalWorld();
  const calls = g.storage.calls.length;
  const st = await bob.go('/api/library/admin/restore');
  assert.equal(st.status, 403); assert.equal((await st.json()).code, 'RESTORE_SCOPE');
  const dry = await (await post(bob, '/dry-run', { at: at() })).json();
  assert.equal(dry.allowed, false); assert.ok(dry.refusedBecause);
  assert.equal(dry.bookmark, undefined); assert.equal(dry.currentBookmark, undefined); assert.equal(dry.chain, undefined);
  for (const [p, b] of [['/witnesses', { witnesses: [] }], ['/reconcile', { reason: REASON, undo: 'x', from: { n: 9, head: 'a'.repeat(32) } }]]) assert.equal((await post(bob, p, b)).status, 403, p);
  assert.equal(g.storage.calls.length, calls, 'the object was not asked for a bookmark');
});
