// ATL-108 follow-up: in tenant routing the subject-access export also reads the sealed `global` object, labelled, paged after the tenant object,
// and says so when that read fails. Global routing is unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library } from '../src/library.js';
import { libraryRoutes } from '../src/library-routes.js';
import { auditKey } from '../src/audit-chain.js';
import { memorySql } from './sqlite.js';
import { ENV, ORIGIN, session } from './security-harness.js';

const A = 'abcdefab-cdef-4abc-8def-0123456789ab', B = 'bbbbbbbb-cccc-4ddd-8eee-ffff00001111', OID1 = '66666666-7777-4888-8999-000000000001', OID2 = '66666666-7777-4888-8999-000000000002';
const key = auditKey({ LOG_SALT: 'synthetic-log-salt' });
const json = { 'content-type': 'application/json' };
const story = title => ({ localId: 'l-' + title.toLowerCase().replace(/\W+/g, '-'), reference: { title, stage: 'Pilot', sector: 'Insurance', consultant: { name: 'Ada Example', role: 'Consultant' },
  client: { name: 'Northwind Mutual', location: 'Example City', contact: 'Operations' }, details: { projectId: 'SYN-' + title.length, country: 'Exampleland', consultants: [] },
  answers: ['A fictional insurer had a slow queue.', 'Ada rebuilt one routing step.', 'The team kept a manual fallback.', 'The queue was shorter on a sample dashboard.', 'Sample dashboard export.', 'Similar fictional service desks.'],
  validation: { manager: { name: 'Sam Example', email: 'manager@example.test' }, managerStaff: false } } });

// One set of Library objects, reachable through an env of either routing mode. `wrap` can intercept a stub (name = object name).
function world(routing, libs = new Map(), wrap = x => x) {
  const libFor = name => { if (!libs.has(name)) libs.set(name, new Library(memorySql(), { auditKey: key })); return libs.get(name); };
  const LIBRARY = { idFromName: n => n, get: name => wrap({ fetch: r => libraryRoutes(r, libFor(name), { env: { ...ENV, ...(routing ? { LIBRARY_ROUTING: routing } : {}) } }) }, name) };
  const interview = { idFromName: n => n, get: () => ({ fetch: async () => new Response('{"ok":true}', { headers: json }) }) };
  return { libs, env: { ...ENV, IDENTITY_SOURCE: 'entra', ENTRA_TENANTS: A + ',' + B, ATLAS_ADMIN_ROLES: 'ATLAS.Admin', ATLAS_PRESALES_ROLES: 'ATLAS.Presales', ATLAS_REVIEWER_ROLES: 'ATLAS.Reviewer', LIBRARY, INTERVIEW: interview, ...(routing ? { LIBRARY_ROUTING: routing } : {}) } };
}
const as = (env, tid, oid, email) => session(env, { email, custom: { tid, oid, roles: [] } });
const save = async (s, title) => { const r = await s.go('/api/library', { method: 'POST', body: JSON.stringify(story(title)), headers: json }); assert.equal(r.status, 201, await r.clone().text()); };
const exp = (s, cursor) => s.go('/api/me/export' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''), { headers: { Origin: ORIGIN, 'X-Atlas-CSRF': s.csrf } });
const titles = o => (o.references || []).map(r => r.title);

test('tenant routing: a person with rows in both objects gets both, labelled, never merged', async () => {
  const libs = new Map();
  const old = world('global', libs), now = world('tenant', libs);
  await save(await as(old.env, A, OID1, 'ada@example.test'), 'Historic pilot'); // lands in the sealed global object
  const ada = await as(now.env, A, OID1, 'ada@example.test');
  await save(ada, 'Fresh pilot'); // lands in the tenant object
  const out = await (await exp(ada)).json();
  assert.deepEqual(titles(out), ['Fresh pilot'], 'top level stays the tenant object');
  assert.equal(out.source, 'tenant');
  assert.equal(out.sealedStoreIncluded, true);
  assert.equal(out.sealedStore.source, 'sealedStore');
  assert.deepEqual(titles(out.sealedStore), ['Historic pilot']);
  assert.ok(out.sealedStore.audit.length >= 1, 'the sealed audit rows are exported');
});

test('global routing: response keeps exactly the store export keys plus complete and notCovered', async () => {
  const w = world('global');
  const ada = await as(w.env, A, OID1, 'ada@example.test');
  await save(ada, 'Only pilot');
  const out = await (await exp(ada)).json();
  assert.equal(out.sealedStore, undefined); assert.equal(out.sealedStoreIncluded, undefined); assert.equal(out.source, undefined);
  assert.equal(out.complete, false); assert.ok(Array.isArray(out.notCovered));
  assert.deepEqual(Object.keys(out).sort(), ['aiProviderKeys', 'approvalsMade', 'audit', 'bids', 'complete', 'confirmationRequests', 'consentReceipts', 'evidence', 'exportedAt', 'gapRequests', 'invitations', 'listedOn', 'namedAsN1On', 'notCovered', 'note', 'outreach', 'privacyFlags', 'profile', 'references', 'revisions', 'schema', 'scim', 'staffing', 'subject', 'validatedByMeOn']); // scim: ATL-125b follow-up; aiProviderKeys: ATL-130
});

// A scripted store: one row per page per source so the boundary can be walked without writing thousands of rows.
function scripted(pages, seen) {
  return (stub, name) => ({ fetch: async r => {
    const u = new URL(r.url);
    if (!u.pathname.startsWith('/api/privacy/export')) return stub.fetch(r);
    const c = u.searchParams.get('cursor') || '';
    seen.push({ name, cursor: c, user: r.headers.get('x-atlas-user'), subj: r.headers.get('x-atlas-subj') });
    const list = pages[name === 'global' ? 'global' : 'tenant'];
    if (list instanceof Error) throw list;
    const i = c ? Number(c.slice(1)) : 0, last = i >= list.length - 1;
    return new Response(JSON.stringify({ schema: 'atlas.subject-export.v1', ...(c ? { continued: true } : {}), references: [{ title: list[i] }], ...(last ? {} : { nextCursor: 'p' + (i + 1) }) }), { headers: json });
  } });
}
async function walk(s) {
  const rows = []; let cursor = '', hops = 0;
  do {
    const out = await (await exp(s, cursor)).json();
    rows.push(...titles(out).map(t => ['tenant', t]), ...titles(out.sealedStore || {}).map(t => ['sealed', t]));
    cursor = out.nextCursor || ''; assert.ok(++hops < 20);
  } while (cursor);
  return rows;
}

test('paging across the tenant/global boundary returns every row exactly once', async () => {
  const seen = [], w = world('tenant', new Map(), scripted({ tenant: ['t0', 't1', 't2'], global: ['g0', 'g1'] }, seen));
  const ada = await as(w.env, A, OID1, 'ada@example.test');
  const rows = await walk(ada);
  assert.deepEqual(rows.map(r => r[1]).sort(), ['g0', 'g1', 't0', 't1', 't2']);
  assert.deepEqual(rows.filter(r => r[0] === 'sealed').map(r => r[1]), ['g0', 'g1']);
  assert.ok(seen.every(x => x.subj && x.user), 'every call carries the verified identity headers');
});

test('a failing global read is flagged incomplete with a reason code, tenant data still returned', async () => {
  const w = world('tenant', new Map(), scripted({ tenant: ['t0'], global: new Error('boom') }, []));
  const ada = await as(w.env, A, OID1, 'ada@example.test');
  const r = await exp(ada); assert.equal(r.status, 200);
  const out = await r.json();
  assert.deepEqual(titles(out), ['t0']);
  assert.equal(out.sealedStoreIncluded, false);
  assert.match(out.sealedStoreReason, /^[A-Z_]+$/);
  assert.equal(out.complete, false);
  assert.equal(out.sealedStore, undefined);
});

test('an edited cursor cannot reach another source or subject', async () => {
  const libs = new Map(), old = world('global', libs), now = world('tenant', libs);
  await save(await as(old.env, A, OID1, 'ada@example.test'), 'Ada historic');
  await save(await as(old.env, A, OID2, 'bob@example.test'), 'Bob historic');
  const ada = await as(now.env, A, OID1, 'ada@example.test');
  const inner = Buffer.from('{"s":["references"],"o":{"references":0},"a":0,"subj":"bob@example.test"}').toString('base64url');
  for (const bad of ['x:abc', 'g', 'tenant', 'g:' + 'A'.repeat(5000), 'g:@@@', 't:' + inner, 'g:' + inner]) {
    const r = await exp(ada, bad), text = await r.text();
    assert.ok(!text.includes('Bob historic'), 'never Bob: ' + bad.slice(0, 20));
    assert.ok(r.status === 400 || r.status === 200, bad.slice(0, 20) + ' -> ' + r.status);
  }
  for (const bad of ['x:abc', 'g', 'tenant', 'g:' + 'A'.repeat(5000)]) assert.equal((await exp(ada, bad)).status, 400, bad.slice(0, 12));
  const forged = await (await exp(ada, 'g:' + Buffer.from(JSON.stringify({ s: ['references', 'audit'], o: { references: 0 }, a: 0 })).toString('base64url'))).json();
  assert.equal(forged.source, 'sealedStore');
  assert.deepEqual(titles(forged.sealedStore), ['Ada historic']);
  assert.ok(!JSON.stringify(forged).includes('Bob historic'));
});

test('paging: first call and later pages reach the store as before (first without a cursor, then with it)', async () => {
  const seen = [], w = world('tenant', new Map(), scripted({ tenant: ['t0', 't1'], global: ['g0'] }, seen));
  const ada = await as(w.env, A, OID1, 'ada@example.test');
  const first = await (await exp(ada)).json();
  assert.ok(first.nextCursor);
  await exp(ada, first.nextCursor);
  assert.deepEqual(seen.filter(x => x.name !== 'global').map(x => x.cursor), ['', 'p1']);
});
