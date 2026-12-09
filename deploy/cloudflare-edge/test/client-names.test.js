// ATL-114 problem A: the client-name matcher is built from a small incrementally maintained table (src/client-names.js),
// not from a scan of every story. The old scan stays here as the oracle: same names, same matching.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library } from './hold.js';
import { memorySql } from './sqlite.js';
import { libraryNames, pseudonymise, clientMatcher, scanNames } from '../src/scrub.js';
import * as cn from '../src/client-names.js';
import { nameMatcher, norm } from '../src/name-match.js';
import { contactLead } from '../src/review.js';
import { eraseRefContent } from '../src/subject-rights.js';

const KEY = 'names-key', T1 = '11111111-1111-4111-8111-111111111111';
const REVIEW = JSON.stringify({ score: 90, client_value_clear: true, issues: [], recommendations: [], summary: 'Strong.' });
const REF = (title, client) => ({ title, stage: 'Production', sector: 'Insurance', consultant: { name: 'Alex', role: 'Data engineer' }, client,
  details: { projectId: 'PRJ-' + title, country: 'France', start: '2024-03', end: '2024-11', teamSize: 6, teamRoles: ['Data engineer'], technologies: ['Python'], deliverables: ['Routing model'], serviceLines: ['Data & AI'], confidential: false },
  answers: ['The client had claims bouncing between three teams, slowing payouts for customers across the region.', 'I designed and built the routing model and ran the pilot with two teams.',
    'We compared rules against a model, chose the model, and kept a manual fallback for edge cases.', 'Triage fell from 40 to 12 minutes per claim according to the operations dashboard.',
    'Operations dashboard export v3, before and after quarters.', 'Any insurer or service desk with manual routing and a measurable queue would benefit.'],
  validation: { manager: { name: 'Sam', email: 'manager@mantu.com' }, managerStaff: false } });
const user = (email, role = 'user') => ({ email, role, tenant: T1, tenantEnforced: true });
function make() {
  let clock = 0;
  const raw = memorySql();
  const lib = new Library(raw, { now: () => new Date(Date.UTC(2026, 8, 27, 0, 0, clock++)).toISOString(), auditKey: KEY, complete: async () => REVIEW });
  return { lib, raw };
}
// The old path, verbatim: every story's data, parsed.
function oracleNames(lib) {
  const clients = new Set(), contacts = new Set();
  for (const r of lib.rows('SELECT data FROM refs')) {
    let d; try { d = JSON.parse(r.data); } catch { continue; }
    const name = norm(d?.client?.name || ''), contact = norm(d?.client?.contact || '');
    if (name.length >= 2) clients.add(name);
    for (const c of [contact, contactLead(contact)]) if (c.length >= 2) contacts.add(c);
  }
  const longest = s => [...s].sort((a, b) => b.length - a.length || a.localeCompare(b));
  return { clients: longest(clients), contacts: longest(contacts) };
}
const CLIENTS = [
  { name: 'Zebracorp', location: 'Lyon', contact: 'Jane Doe (Head of Claims)' }, { name: 'Zebracorp', location: 'Paris', contact: 'Head of Claims' },
  { name: 'Orange', location: 'Paris', contact: 'Luc Martin' }, { name: 'Ab', location: 'X', contact: 'Zo' }, { name: 'Café Léon', location: 'Nice', contact: 'Amélie Poulain, CFO' },
  { name: 'Delta Air', location: 'Atlanta', contact: 'Sam Lee' }, { name: '', location: '', contact: '' },
];
async function seed(lib) { for (const [i, c] of CLIENTS.entries()) await lib.upsert(user('owner' + i + '@mantu.com'), { localId: 'l' + i, reference: REF('S' + i, c) }); }
const TEXTS = ['Zebracorp and Orange asked Jane Doe about Café Léon in Nice.', 'Luc Martin of ORANGE met Sam Lee; AB and ab and zo and ZO.', 'Delta Air flew Amélie Poulain over Lyon with no names.', 'Nothing here to hide'];

test('the incremental names equal the old scan for seeded data, and the matcher finds the same spans', async () => {
  const { lib } = make(); await seed(lib);
  assert.deepEqual(libraryNames(lib), oracleNames(lib));
  const oracle = nameMatcher(oracleNames(lib).clients);
  for (const t of TEXTS) assert.deepEqual(clientMatcher(lib).spans(t), oracle.spans(t));
  const out = pseudonymise(lib, TEXTS[0]);
  assert.match(out.text, /\[Company \d\] and \[Company \d\] asked \[Person \d\] about \[Company \d\] in Nice\./);
});

test('the names live in a small table: one row per distinct name with the number of stories that carry it', async () => {
  const { lib } = make(); await seed(lib);
  const rows = lib.rows('SELECT kind, name, n FROM client_names ORDER BY kind, name');
  assert.equal(rows.find(r => r.kind === 'c' && r.name === 'Zebracorp').n, 2);
  assert.equal(new Set(rows.map(r => r.kind + r.name)).size, rows.length);
});

test('an edit that changes the client removes the old name when no other story uses it, and keeps it when one does', async () => {
  const { lib } = make(); await seed(lib);
  assert.ok(libraryNames(lib).clients.includes('Orange'));
  await lib.upsert(user('owner2@mantu.com'), { localId: 'l2', reference: REF('S2', { name: 'Zebracorp', location: 'Paris', contact: 'Head of Claims' }) });
  assert.ok(!libraryNames(lib).clients.includes('Orange'), 'Orange was only on that story');
  assert.ok(libraryNames(lib).clients.includes('Zebracorp'));
  assert.equal(lib.rows("SELECT n FROM client_names WHERE kind = 'c' AND name = 'Zebracorp'")[0].n, 3);
  assert.deepEqual(libraryNames(lib), oracleNames(lib));
});

test('erasure removes the erased story\'s client and contact names when no other story uses them', async () => {
  const { lib } = make(); await seed(lib);
  const id = lib.rows("SELECT id FROM refs WHERE title = 'S4'")[0].id;
  assert.ok(libraryNames(lib).clients.includes('Café Léon') && libraryNames(lib).contacts.includes('Amélie Poulain, CFO'));
  eraseRefContent(lib, id, 'erased-token', '2026-12-01T00:00:00.000Z');
  const after = libraryNames(lib);
  assert.ok(!after.clients.includes('Café Léon'));
  assert.ok(!after.contacts.includes('Amélie Poulain, CFO') && !after.contacts.includes('Amélie Poulain'));
  assert.equal(lib.rows("SELECT COUNT(*) AS n FROM client_names WHERE name LIKE '%Léon%' OR name LIKE '%Poulain%'")[0].n, 0);
  assert.equal(lib.rows('SELECT COUNT(*) AS n FROM ref_names WHERE id = ?', id)[0].n, 0);
  assert.doesNotMatch(pseudonymise(lib, 'Café Léon is not hidden any more').text, /Company/);
  // A name another story also carries stays.
  eraseRefContent(lib, lib.rows("SELECT id FROM refs WHERE title = 'S0'")[0].id, 'erased-token', '2026-12-01T00:00:00.000Z');
  assert.ok(libraryNames(lib).clients.includes('Zebracorp'));
  assert.deepEqual(libraryNames(lib), oracleNames(lib));
});

test('the backfill is resumable and bounded, and the old scan answers until it is complete', async () => {
  const { lib, raw } = make(); await seed(lib);
  const expected = oracleNames(lib);
  // An older database: the tables hold nothing and the backfill has not run.
  raw.exec('DELETE FROM client_names'); raw.exec('DELETE FROM ref_names');
  raw.exec("DELETE FROM ref_index_state WHERE name IN ('names_complete', 'names_cursor', 'names_ver')");
  const r1 = lib.backfillNames(3);
  assert.equal(r1.complete, false); assert.equal(r1.done, 3);
  assert.equal(cn.version(lib), null, 'the table is not trusted until the backfill has covered every story');
  assert.deepEqual(scanNames(lib), expected, 'until then the scan answers');
  while (!lib.backfillNames(3).complete);
  assert.ok(raw.exec('SELECT COUNT(*) AS n FROM client_names').toArray()[0].n > 0);
  assert.deepEqual(libraryNames(lib), expected);
  // The first read after the wipe catches up by itself (one bounded chunk) and answers right.
  raw.exec('DELETE FROM client_names'); raw.exec('DELETE FROM ref_names');
  raw.exec("DELETE FROM ref_index_state WHERE name IN ('names_complete', 'names_cursor', 'names_ver')");
  assert.deepEqual(libraryNames(lib), expected);
  assert.ok(cn.version(lib) !== null);
});

test('a revision that leaves the set of names alone does not move the version, so the matcher is not rebuilt', async () => {
  const { lib } = make(); await seed(lib);
  const ver = () => lib.rows("SELECT value FROM ref_index_state WHERE name = 'names_ver'")[0].value;
  const before = ver(), matcher = clientMatcher(lib);
  await lib.upsert(user('owner0@mantu.com'), { localId: 'l0', reference: REF('S0 revised', CLIENTS[0]) });
  assert.equal(ver(), before);
  assert.equal(clientMatcher(lib), matcher, 'the same compiled matcher');
  await lib.upsert(user('owner9@mantu.com'), { localId: 'l9', reference: REF('S9', { name: 'Brand New Corp', location: 'Rome', contact: 'Gina Rossi' }) });
  assert.notEqual(ver(), before);
  assert.ok(libraryNames(lib).clients.includes('Brand New Corp'));
});
