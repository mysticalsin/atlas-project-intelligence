// Grief swarm: POST /api/library without a usable localId. Found by dev/grief-fuzz.mjs (seed 84795222): the second such save of one owner
// answered 500, because the story was inserted with local_id '' and UNIQUE(owner, local_id, tenant) refused the next one. "No local id" means a
// new story each time (the lookup is skipped), so it is stored as NULL, which the unique index never matches (as an erased row already is).
// Property over the real Library and the real library routes: any sequence of saves with missing or blank or non-string localIds never
// answers 500, each one is a new story, and a real localId still updates its one story.
import test from 'node:test';
import assert from 'node:assert/strict';
import { forAll } from './prop.js';
import { Library } from '../src/library.js';
import { libraryRoutes } from '../src/library-routes.js';
import { memorySql } from './sqlite.js';
import { REF } from './swarm-grief-cases.js';

const T = '11111111-1111-4111-8111-111111111111';
const BLANK = [undefined, '', '   ', '\t\n', 0, 123, NaN, null, false, true, [], ['x'], {}, { a: 1 }];
const save = (lib, user, body) => libraryRoutes(new Request('https://atlas.internal/api/library', { method: 'POST', body: JSON.stringify(body),
  headers: { 'Content-Type': 'application/json', 'x-atlas-user': user.email, 'x-atlas-role': 'user', 'x-atlas-email': user.email, 'x-atlas-tenant': user.tenant, 'x-atlas-tenant-enforced': user.tenant ? '1' : '0' } }),
  lib, { waitUntil: () => {}, env: user.tenant ? { ATLAS_TENANT_ISOLATION: 'enforced' } : { ATLAS_TENANT_ISOLATION: 'local-synthetic' }, log: () => {} });

test('saves without a usable localId never answer 500 and each makes a new story (property)', async () => {
  await forAll('blank localId saves', r => ({
    tenant: r.bool() ? T : '',
    saves: r.array(x => ({ who: x.int(0, 1), blank: x.bool(0.8), localId: x.pick(BLANK), real: 'l' + x.int(0, 2), title: 'Story ' + x.int(0, 3) }), 1, 8),
  }), async ({ tenant, saves }) => {
    const lib = new Library(memorySql(':memory:'), { auditKey: 'salt' });
    const users = [0, 1].map(i => ({ email: `p${i}@mantu.com`, tenant }));
    const expected = new Set(), made = new Set();
    for (const s of saves) {
      const body = { reference: { ...REF(), title: s.title }, ...(s.blank ? (s.localId === undefined ? {} : { localId: s.localId }) : { localId: s.real }) };
      const res = await save(lib, users[s.who], body), out = await res.json();
      assert.ok(res.status === 200 || res.status === 201, `status ${res.status}: ${JSON.stringify(out)}`);
      made.add(out.id);
      expected.add(s.blank ? 'blank:' + out.id : `real:${s.who}:${s.real}`);
    }
    assert.equal(made.size, expected.size, 'one story per blank save, one per (owner, real localId)');
  }, { seed: 84795222, runs: 150 });
});

test('the fuzz seed: two concurrent saves without localId by one owner both succeed', async () => {
  const lib = new Library(memorySql(':memory:'), { auditKey: 'salt' }), user = { email: 'a'.repeat(300) + '@mantu.com', tenant: '' };
  const first = await save(lib, user, { reference: REF() });
  assert.equal(first.status, 201);
  const [a, b] = await Promise.all([save(lib, user, { reference: { ...REF(), title: 'Second' } }), save(lib, user, { reference: { ...REF(), title: 'Third' } })]);
  assert.deepEqual([a.status, b.status], [201, 201]);
});

// POST bodies that are valid JSON but not an object (fuzz seed 2534377927, then a sweep of every POST route: journey, validate, withdraw and
// studio simulate answered 500 on the JSON text null). Property over the real library routes: no such body is ever a 500.
const ROUTES = ['', 'journey', '{id}/validate', '{id}/withdraw', '{id}/reinstate', '{id}/review', '{id}/slides', 'recommend', 'merge', 'insights', 'import', 'invitations', 'invitations/x',
  'admin/studio/drafts/x/simulate', 'admin/studio/drafts/x/eval', 'admin/studio/drafts', 'admin/chain/acknowledge', 'erasure-holds/x/resolve', 'privacy/delete', 'profile', 'profile/consent',
  'profile/delete', 'people', 'directory/import', 'bids', 'ask', 'wins', 'gaps', 'claims', 'outreach', 'staffing', 'voice-runs', 'trigger', 'scan-stale', 'verify-chain', 'registry/walk'];
test('no POST route answers 500 to a JSON body that is not an object (property)', async () => {
  const lib = new Library(memorySql(':memory:'), { auditKey: 'salt' });
  const owner = { email: 'owner@mantu.com', tenant: '' };
  const made = await (await save(lib, owner, { localId: 'x', reference: REF() })).json();
  await forAll('non-object bodies', r => ({ route: r.pick(ROUTES), body: r.pick(['null', '[]', '[null]', '1', '-0', '"x"', 'true', 'false', '""']), role: r.pick(['user', 'reviewer', 'admin']), owner: r.bool() }), async ({ route, body, role, owner: own }) => {
    const email = own ? owner.email : 'other@mantu.com';
    const res = await libraryRoutes(new Request('https://atlas.internal/api/library' + (route ? '/' + route.replace('{id}', made.id) : ''), { method: 'POST', body,
      headers: { 'Content-Type': 'application/json', 'x-atlas-user': email, 'x-atlas-role': role, 'x-atlas-email': email, 'x-atlas-tenant': '', 'x-atlas-tenant-enforced': '0' } }),
    lib, { waitUntil: () => {}, env: { ATLAS_TENANT_ISOLATION: 'local-synthetic' }, log: () => {} });
    assert.notEqual(res.status, 500, JSON.stringify(await res.json()));
  }, { seed: 2534377927, runs: 400 });
});
