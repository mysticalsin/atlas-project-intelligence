// ATL-122: a story's client can be linked to a CRM account ref. The name stays the identity for matching and masking;
// the ref is never text, never evidence, and goes with the name wherever the client is masked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library, cleanReference } from '../src/library.js';
import { validCrmRef } from '../src/connectors/index.js';
import { storyTerms } from '../src/library-index.js';
import { memorySql } from './sqlite.js';

const GUID = '00000000-0000-4000-8000-0000000000a1', SF = '0015g00000AbCdEFGH', NUM = '4711', REST_ID = 'acct/42-ü';
const OWNER = { email: 'alex@mantu.com', role: 'user' }, N1 = { email: 'sam@mantu.com', role: 'user' }, OTHER = { email: 'kim@mantu.com', role: 'user' },
  REV = { email: 'rev@mantu.com', role: 'reviewer' }, PRE = { email: 'pre@mantu.com', role: 'presales' }, EXT = { email: 'ext@partner.com', role: 'external' },
  APP = { email: 'app:abc', role: 'user', via: 'app' };
const SYS = { email: 'directory', role: 'system' };
const GOOD = JSON.stringify({ score: 90, client_value_clear: true, issues: [], recommendations: [], summary: 'Strong.', unsupported: [] });
const REF = ref => ({ title: 'Claims triage alias', stage: 'Production', sector: 'Insurance', consultant: { name: 'Alex', role: 'Data engineer' },
  client: { name: 'Zebracorp', location: 'Lyon', contact: 'Head of Claims', ...(ref === undefined ? {} : { ref }) },
  details: { projectId: 'PRJ-1', country: 'France', start: '2024-03', end: '2024-11', teamSize: 6, teamRoles: ['Data engineer'], technologies: ['Python'], deliverables: ['Routing model'], serviceLines: ['Data & AI'], consultants: [], links: [] },
  answers: ['Zebracorp had claims bouncing between three teams, slowing payouts for customers across the region.', 'I designed and built the routing model and ran the pilot with two teams.',
    'We compared rules against a model, chose the model, and kept a manual fallback for edge cases.', 'Triage fell from 40 to 12 minutes per claim according to the operations dashboard.',
    'Operations dashboard export v3, before and after quarters.', 'Any insurer or service desk with manual routing and a measurable queue would benefit.'],
  validation: { manager: { name: 'Sam', email: 'sam@mantu.com' }, managerStaff: false } });
function lib() {
  let t = 0; const seen = [];
  const l = new Library(memorySql(), { now: () => new Date(Date.UTC(2026, 8, 27, 0, 0, t++)).toISOString(), embed: async () => null,
    complete: async m => { seen.push(JSON.stringify(m)); return m[0].content.startsWith('You match past') ? JSON.stringify({ results: [] }) : GOOD; } });
  return { l, seen };
}
const publish = async (l, id) => {
  await l.review(OWNER, id);
  l.bindTrust(SYS, { owner: OWNER.email, email: N1.email, source: 'directory', sandbox: true });
  l.validate(N1, id, { decision: 'validate', lane: 'manager' }); l.validate(PRE, id, { decision: 'validate', lane: 'presales' });
};

test('validCrmRef: known provider and that adapter\'s id shape only', () => {
  assert.deepEqual(validCrmRef({ provider: 'dynamics', id: GUID }), { provider: 'dynamics', id: GUID });
  assert.deepEqual(validCrmRef({ provider: 'salesforce', id: SF }), { provider: 'salesforce', id: SF });
  assert.deepEqual(validCrmRef({ provider: 'hubspot', id: NUM }), { provider: 'hubspot', id: NUM });
  assert.deepEqual(validCrmRef({ provider: 'odoo', id: NUM }), { provider: 'odoo', id: NUM });
  assert.deepEqual(validCrmRef({ provider: 'rest', id: REST_ID }), { provider: 'rest', id: REST_ID });
  for (const bad of [null, undefined, '', 'dynamics', [], { provider: 'sap', id: '1' }, { provider: 'constructor', id: '1' }, { provider: 'dynamics', id: 'nope' }, { provider: 'dynamics', id: SF },
    { provider: 'salesforce', id: 'short' }, { provider: 'hubspot', id: 'abc' }, { provider: 'odoo', id: '1 OR 1=1' }, { provider: 'rest', id: '' }, { provider: 'rest', id: 'x'.repeat(129) },
    { provider: 'rest', id: 'a\nb' }, { provider: 'hubspot', id: 4711 }, { provider: 'rest' }]) assert.equal(validCrmRef(bad), null, JSON.stringify(bad));
});

test('cleanReference keeps a valid client ref, adds nothing when absent, drops extra keys, and refuses a bad one with 400', () => {
  assert.ok(!('ref' in cleanReference(REF()).client), 'a story without a link is byte-identical to before');
  assert.ok(!('ref' in cleanReference(REF(null)).client) && !('ref' in cleanReference(REF('')).client), 'null or empty means unlinked');
  assert.deepEqual(cleanReference(REF({ provider: 'dynamics', id: GUID, name: 'Zebracorp SA', extra: 1 })).client.ref, { provider: 'dynamics', id: GUID });
  for (const bad of [{ provider: 'sap', id: '1' }, { provider: 'dynamics', id: 'x' }, 'dynamics', [1], { provider: 'hubspot', id: '12a' }]) {
    assert.throws(() => cleanReference(REF(bad)), e => e.status === 400 && /CRM/.test(e.message), JSON.stringify(bad));
  }
});

test('link, persist, relink and unlink: the name is untouched, each change is a revision with an audit line', async () => {
  const { l } = lib();
  const a = await l.upsert(OWNER, { localId: 'p1', reference: REF() });
  assert.ok(!('ref' in l.get(OWNER, a.id).data.client));
  const b = await l.upsert(OWNER, { localId: 'p1', reference: REF({ provider: 'hubspot', id: NUM }) });
  assert.equal(b.revision, 2); assert.equal(b.unchanged, undefined);
  let full = l.get(OWNER, a.id);
  assert.deepEqual(full.data.client, { name: 'Zebracorp', location: 'Lyon', contact: 'Head of Claims', ref: { provider: 'hubspot', id: NUM } });
  assert.equal((await l.upsert(OWNER, { localId: 'p1', reference: REF({ provider: 'hubspot', id: NUM }) })).unchanged, true);
  await l.upsert(OWNER, { localId: 'p1', reference: REF() });
  full = l.get(OWNER, a.id);
  assert.ok(!('ref' in full.data.client)); assert.equal(full.revision, 3);
  const lines = full.audit.map(x => x.detail);
  assert.match(lines[0], /CRM account link removed/); assert.match(lines[1], /CRM account linked \(hubspot\)/);
  assert.doesNotMatch(JSON.stringify(full.audit), new RegExp(NUM), 'the audit never carries the CRM id');
  await assert.rejects(l.upsert(OWNER, { localId: 'p9', reference: REF({ provider: 'nope', id: '1' }) }), e => e.status === 400);
  await assert.rejects(l.upsert(OTHER, { id: a.id, reference: REF({ provider: 'hubspot', id: '5' }) }), /cannot edit/, 'only who may edit the client may link it');
  assert.equal((await l.upsert(REV, { id: a.id, reference: REF({ provider: 'hubspot', id: '5' }) })).revision, 4);
});

test('masking: the ref goes wherever the client name is masked, for every reader class', async () => {
  const { l } = lib();
  const a = await l.upsert(OWNER, { localId: 'p1', reference: REF({ provider: 'salesforce', id: SF }) });
  await publish(l, a.id);
  const leak = new RegExp(SF + '|salesforce|Zebracorp', 'i');
  for (const [who, user] of [['outsider', OTHER], ['external', EXT], ['api app caller', APP]]) {
    const got = l.get(user, a.id), listed = l.list(user);
    assert.equal(got.access, 'public', who); assert.ok(!('client' in got.data), who);
    assert.doesNotMatch(JSON.stringify(got), leak, who); assert.doesNotMatch(JSON.stringify(listed), leak, who);
    assert.equal(listed.items[0].client, '', who);
    assert.doesNotMatch(JSON.stringify(await l.recommend(user, { query: 'claims triage for an insurer with manual routing' })), leak, who);
  }
  for (const [who, user] of [['owner', OWNER], ['reviewer', REV], ['presales', PRE], ['trusted manager', N1]]) {
    const got = l.get(user, a.id);
    assert.equal(got.access, 'full', who); assert.deepEqual(got.data.client.ref, { provider: 'salesforce', id: SF }, who);
  }
  assert.equal(l.revision(OWNER, a.id, 1).data.client.ref.id, SF);
});

test('the ref is not text: not searched, not indexed, never in a model input, recommend unchanged by it', async () => {
  const withRef = lib(), without = lib();
  const a = await withRef.l.upsert(OWNER, { localId: 'p1', reference: REF({ provider: 'hubspot', id: '918273645' }) });
  const b = await without.l.upsert(OWNER, { localId: 'p1', reference: REF() });
  await publish(withRef.l, a.id); await publish(without.l, b.id);
  assert.equal(withRef.l.list(REV, { q: '918273645' }).total, 0, 'the CRM id finds nothing');
  assert.equal(withRef.l.list(REV, { q: 'hubspot' }).total, 0);
  assert.equal(withRef.l.list(REV, { q: 'zebracorp' }).total, 1, 'the name still matches as today');
  assert.doesNotMatch(JSON.stringify(storyTerms(withRef.l.row(a.id).data, {})), /918273645|hubspot/);
  const q = 'claims triage for an insurer with manual routing';
  const r1 = await withRef.l.recommend(OTHER, { query: q }), r2 = await without.l.recommend(OTHER, { query: q });
  assert.deepEqual(r1.results.map(x => x.title), r2.results.map(x => x.title));
  assert.equal(withRef.seen.some(s => /918273645|hubspot/.test(s)), false, 'no model input carries the ref');
});
