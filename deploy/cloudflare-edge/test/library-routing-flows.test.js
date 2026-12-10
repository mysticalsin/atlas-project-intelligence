// ATL-107: the same library flows, through the real Worker handle() and real Library objects, in both routing modes. What a person sees is the
// same; only the object that holds the rows differs. (The wider app.test.js flows run in the default mode, which is unchanged.)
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

function world(routing) {
  const libs = new Map(), opened = [];
  const libFor = name => { if (!libs.has(name)) libs.set(name, new Library(memorySql(), { auditKey: key })); return libs.get(name); };
  const LIBRARY = { idFromName: n => n, get: name => ({ fetch: r => { if (!opened.includes(name)) opened.push(name); return libraryRoutes(r, libFor(name), { env: { ...ENV, ...(routing ? { LIBRARY_ROUTING: routing } : {}) } }); } }) };
  const interview = { idFromName: n => n, get: () => ({ fetch: async () => new Response('{"ok":true}', { headers: json }) }) };
  const env = { ...ENV, IDENTITY_SOURCE: 'entra', ENTRA_TENANTS: A + ',' + B, ATLAS_ADMIN_ROLES: 'ATLAS.Admin', ATLAS_PRESALES_ROLES: 'ATLAS.Presales', ATLAS_REVIEWER_ROLES: 'ATLAS.Reviewer', LIBRARY, INTERVIEW: interview, ...(routing ? { LIBRARY_ROUTING: routing } : {}) };
  return { env, opened, libs };
}
const as = (env, tid, oid, email) => session(env, { email, custom: { tid, oid, roles: [] } });

for (const routing of [undefined, 'global', 'tenant']) {
  test(`library flows give the same answers with LIBRARY_ROUTING=${routing ?? '(unset)'}: save, list, read, export, other tenant sees nothing`, async () => {
    const w = world(routing);
    const ada = await as(w.env, A, OID1, 'ada@example.test'), bob = await as(w.env, B, OID2, 'bob@example.test');
    const saved = await ada.go('/api/library', { method: 'POST', body: JSON.stringify(story('Northwind queue pilot')), headers: json });
    assert.equal(saved.status, 201, await saved.clone().text());
    const { id } = await saved.json();
    const list = await (await ada.go('/api/library')).json();
    assert.deepEqual(list.items.map(i => i.id), [id]);
    const one = await ada.go('/api/library/' + id);
    assert.equal(one.status, 200); assert.equal((await one.json()).title, 'Northwind queue pilot');
    const exp = await ada.go('/api/me/export', { headers: { Origin: ORIGIN, 'X-Atlas-CSRF': ada.csrf } });
    assert.equal(exp.status, 200);
    const theirs = await (await bob.go('/api/library')).json();
    assert.deepEqual(theirs.items, [], 'tenant B sees none of tenant A');
    assert.notEqual((await bob.go('/api/library/' + id)).status, 200, "tenant B cannot read tenant A's story by id");
    const expected = routing === 'tenant' ? ['tenant:' + A, 'tenant:' + B, 'global'] : ['global']; // tenant routing: the subject export also reads the sealed global object (ATL-108)
    assert.deepEqual([...w.opened].sort(), expected.sort());
    if (routing === 'tenant') {
      assert.equal(w.libs.get('global').rows('SELECT COUNT(*) AS n FROM refs')[0].n, 0, 'the global object holds no story of this flow');
      assert.equal(w.libs.get('tenant:' + A).rows('SELECT COUNT(*) AS n FROM refs')[0].n, 1);
      assert.equal(w.libs.get('tenant:' + B).rows('SELECT COUNT(*) AS n FROM refs')[0].n, 0, "tenant B's object holds no row of tenant A");
    }
  });
}
