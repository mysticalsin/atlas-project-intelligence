// ATL-122/123, the library side: a bid keeps one CRM opportunity reference, and the exact CRM note is built server-side from the
// bid's shortlist (published stories only, masked as for a reader outside the story's access). No CRM call is made here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as bids from '../src/bids.js';
import { Library, sqlOf } from './hold.js';
import { memorySql } from './sqlite.js';
import { libraryRoutes } from '../src/library-routes.js';
import { verifyChain } from '../src/audit-chain.js';

const PRES = { email: 'pat@mantu.com', role: 'presales' }, REV = { email: 'rev@mantu.com', role: 'reviewer' }, ADMIN = { email: 'tony@mantu.com', role: 'admin' };
const PLAIN = { email: 'alex@mantu.com', role: 'user' }, OTHER = { email: 'kim@mantu.com', role: 'presales' }, LEE = { email: 'lee@mantu.com', role: 'user' };
const ENV = { CRM_PROVIDER: 'hubspot', HUBSPOT_SERVICE_KEY: 'HS-SECRET', CRM_WRITE_ENABLED: '1', ORIGIN: 'https://atlas.test' };
const BRIEF = 'Acme Prospect, a regional insurer, needs to fix claims triage before its renewal.\nThe supplier must have proven experience in the insurance sector.';
const NEW_BID = { title: 'Acme Prospect claims renewal', alias: 'Blue Heron', prospectNames: ['Acme Prospect'], briefText: BRIEF };
const ref = (title, client, answer) => ({ title, stage: 'Production', sector: 'Insurance', consultant: { name: 'Lee Chen', role: 'Data engineer' }, client: { name: client, location: 'Lyon', contact: '' },
  details: { projectId: '', country: 'France', consultants: [], technologies: ['Python'], deliverables: [], serviceLines: ['Data & AI'], teamRoles: [], links: [] },
  answers: [answer, '', '', '', '', ''], sources: [], report: null, validation: { manager: { name: '', email: '' }, managerStaff: true } });
async function publish(l, data) {
  const s = await l.upsert(LEE, { localId: data.title, reference: data }), row = l.row(s.id);
  l.setState(row, { ...row.state, quality: { status: 'ready', score: 90 }, validation: { status: 'validated', managerDecision: 'approved', presalesDecision: 'approved', by: 'test', at: '', note: '' } }, 'test', 'validated', '');
  return s.id;
}
const call = async (l, user, method, path, body, env = ENV) => {
  const url = new URL('https://atlas.test/api/library/' + path);
  try { const r = await bids.routes({ method, url, parts: url.pathname.replace('/api/library/', '').split('/').filter(Boolean), body: body || {}, user: { mail: user.email, ...user }, lib: l, env, waitUntil: p => p });
    return { status: r.status || 200, body: r.body }; }
  catch (e) { if (!e.status) throw e; return { status: e.status, body: { error: e.message, ...(e.code ? { code: e.code } : {}) } }; }
};
const sha = (text, ids, p, id) => createHash('sha256').update(JSON.stringify([text, ids, p, id])).digest('hex');
const result = (id, why, relevance = 80) => ({ id, relevance, similarity: 0.5, retrieval: 'semantic', covers: [], why, transferable: [], caveat: '' });

// A library with: s1 and s2 published, a draft, a withdrawn story; and a bid (owned by PRES) whose stored match lists them all.
async function world(extra = {}) {
  let t = 0;
  const l = new Library(memorySql(), { now: () => new Date(Date.UTC(2026, 11, 10, 8, 0, t++)).toISOString() });
  const s1 = await publish(l, ref('Claims triage rollout', 'Zebracorp', 'Zebracorp had claims bouncing between three teams.'));
  const s2 = await publish(l, ref('Payout routing redesign', 'Brightwave', 'Brightwave had slow payouts.'));
  const gone = await publish(l, ref('Withdrawn pilot', 'Goneco', 'A pilot.'));
  l.withdraw(LEE, gone, { note: 'pause' });
  const draft = (await l.upsert(LEE, { localId: 'draft', reference: ref('Draft story', 'Draftco', 'Draft text.') })).id;
  const created = await call(l, PRES, 'POST', 'bids', { ...NEW_BID, opportunityRef: { provider: 'hubspot', id: '55' }, ...extra });
  const bid = created.body;
  const match = { runAt: 'x', verdict: 'strong', method: 'semantic + model ranking', coverage: [], note: '', label: 'l',
    results: [result(s1, 'Same claims routing problem, solved for Zebracorp.'), result(draft, 'Draft is not proof.'), result(gone, 'Withdrawn is not proof.'), result(s2, 'Payout routing with a measurable queue.', 60)] };
  sqlOf(l).exec('UPDATE bids SET match = ? WHERE id = ?', JSON.stringify(match), bid.id);
  return { l, bid, s1, s2, gone, draft, match };
}

test('create: a bid keeps only { provider, id } of the opportunity, returned to the author view only; none when not given', async () => {
  const { l, bid } = await world();
  assert.deepEqual(bid.opportunityRef, { provider: 'hubspot', id: '55' });
  assert.deepEqual((await call(l, ADMIN, 'GET', 'bids/' + bid.id)).body.opportunityRef, { provider: 'hubspot', id: '55' }, 'an admin has the author view');
  const masked = (await call(l, REV, 'GET', 'bids/' + bid.id)).body;
  assert.equal(masked.view, 'other'); assert.equal(Object.hasOwn(masked, 'opportunityRef'), false, 'review fix: the masked view never carries the opportunity (its name is one CRM read away)');
  assert.equal(JSON.parse(l.rows('SELECT opportunity_ref AS r FROM bids WHERE id = ?', bid.id)[0].r).constructor, Object);
  const plain = await call(l, PLAIN, 'POST', 'bids', NEW_BID);
  assert.equal(plain.status, 201); assert.equal(plain.body.opportunityRef, null);
  const extra = await call(l, PRES, 'POST', 'bids', { ...NEW_BID, opportunityRef: { provider: 'hubspot', id: '56', name: 'Secret deal', raw: { a: 1 } } });
  assert.deepEqual(extra.body.opportunityRef, { provider: 'hubspot', id: '56' }, 'only the reference is stored');
  assert.doesNotMatch(JSON.stringify(l.rows('SELECT * FROM bids WHERE id = ?', extra.body.id)), /Secret deal/);
});

test('create: the provider must be the active CRM, the id must pass its validation, the caller must be CRM staff: anything else is refused', async () => {
  const { l } = await world();
  const bad = [[{ provider: 'dynamics', id: '55' }, 400], [{ provider: 'hubspot', id: '5a' }, 400], [{ provider: 'hubspot', id: '' }, 400], [{ provider: 'hubspot' }, 400],
    ['hubspot:55', 400], [[], 400], [{ provider: 'hubspot', id: 55.5 }, 400], [{ provider: 'hubspot', id: { x: 1 } }, 400], [{ provider: 'HubSpot', id: '55' }, 400]];
  for (const [opportunityRef, status] of bad) assert.equal((await call(l, PRES, 'POST', 'bids', { ...NEW_BID, opportunityRef })).status, status, JSON.stringify(opportunityRef));
  assert.equal((await call(l, PRES, 'POST', 'bids', { ...NEW_BID, opportunityRef: { provider: 'hubspot', id: '55' } }, {})).status, 400, 'no CRM connected');
  assert.equal((await call(l, PRES, 'POST', 'bids', { ...NEW_BID, opportunityRef: { provider: 'hubspot', id: '55' } }, { CRM_PROVIDER: 'hubspot' })).status, 400, 'CRM not ready (key missing)');
  assert.equal((await call(l, PLAIN, 'POST', 'bids', { ...NEW_BID, opportunityRef: { provider: 'hubspot', id: '55' } })).status, 403, 'a plain user has no CRM');
  assert.equal((await call(l, PRES, 'POST', 'bids', { ...NEW_BID, opportunityRef: { provider: 'hubspot', id: '55' } }, { ...ENV, ENTRA_TENANTS: 'a,b' })).status, 503, 'several tenants and no CRM_TENANT');
  assert.equal((await call(l, { ...PRES, tenant: 'bbbbbbbb-0000-0000-0000-000000000002' }, 'POST', 'bids', { ...NEW_BID, opportunityRef: { provider: 'hubspot', id: '55' } }, { ...ENV, CRM_TENANT: 'aaaaaaaa-0000-0000-0000-000000000001' })).status, 403, 'the CRM belongs to another tenant');
});

test('ensure: the column is added to an existing bids table without touching its rows (additive, safe twice)', async () => {
  const sql = memorySql(), l0 = new Library(sql, {});
  sqlOf(l0).exec(`CREATE TABLE bids (id TEXT PRIMARY KEY, owner TEXT NOT NULL, owner_mail TEXT, title TEXT, alias TEXT, prospects TEXT, brief TEXT,
    pseudo TEXT, requirements TEXT, customer TEXT, req_method TEXT, match TEXT, status TEXT, outcome TEXT, outcome_note TEXT, decided_at TEXT,
    decided_by TEXT, purged_at TEXT, created_at TEXT, updated_at TEXT, tenant TEXT NOT NULL DEFAULT '')`);
  sqlOf(l0).exec("INSERT INTO bids (id, owner, title, alias, requirements, customer, status, outcome, created_at, updated_at) VALUES ('old', 'alex@mantu.com', 'T', 'A', '[]', '{}', 'open', 'pending', 'n', 'n')");
  const l = new Library(sql, {});
  bids.ensure(l); bids.ensure(new Library(sql, {}));
  for (const c of ['opportunity_ref', 'crm_sent_digest', 'crm_sent_at']) assert.ok(l.rows("SELECT name FROM pragma_table_info('bids')").some(x => x.name === c), c);
  assert.equal(l.rows('SELECT COUNT(*) AS n FROM bids')[0].n, 1);
  const got = await call(l, ADMIN, 'GET', 'bids/old');
  assert.equal(got.status, 200); assert.equal(got.body.opportunityRef ?? null, null);
});

test('preview: exact note from the published shortlist; drafts and withdrawn stories are never in it; digest binds text, ids and reference; no CRM call', async () => {
  const { l, bid, s1, s2, gone, draft } = await world();
  const realFetch = globalThis.fetch; let fetched = 0; globalThis.fetch = async () => { fetched++; throw new Error('no network'); };
  let r; try { r = await call(l, PRES, 'POST', `bids/${bid.id}/crm-note/preview`); } finally { globalThis.fetch = realFetch; }
  assert.equal(fetched, 0); assert.equal(r.status, 200);
  const p = r.body;
  assert.deepEqual(p.storyIds, [s1, s2]); assert.ok(!p.storyIds.includes(draft) && !p.storyIds.includes(gone));
  assert.deepEqual(p.opportunity, { provider: 'hubspot', id: '55', name: '' });
  assert.match(p.text, new RegExp(`https://atlas\\.test/#library/${s1}`)); assert.match(p.text, /1\. Claims triage rollout/); assert.match(p.text, /2\. Payout routing redesign/);
  assert.doesNotMatch(p.text, /Draft story|Withdrawn pilot|Draft is not proof|Withdrawn is not proof/);
  assert.equal(p.digest, sha(p.text, p.storyIds, 'hubspot', '55'));
  assert.deepEqual((await call(l, PRES, 'POST', `bids/${bid.id}/crm-note/preview`)).body, p, 'deterministic: what was shown can be checked again');
  assert.equal(l.rows("SELECT COUNT(*) AS n FROM audit WHERE action LIKE '%crm%'")[0].n, 0, 'a preview writes nothing');
});

test('preview: masked as for a reader outside the story access: client names, contacts and links never reach the note, even for the story owner or an admin', async () => {
  const { l, bid, s1 } = await world();
  sqlOf(l).exec('UPDATE bids SET match = ? WHERE id = ?', JSON.stringify({ runAt: 'x', verdict: 'strong', results: [
    result(s1, 'Zebracorp and Brightwave did this; mail jane@acme.example, call +33 6 12 34 56 78, see https://acme.example/x.\nSecond line.')] }), bid.id);
  const row = l.row(s1);
  l.setState(row, { ...row.state }, 'test', 'x', ''); // unchanged
  const mask = await call(l, ADMIN, 'POST', `bids/${bid.id}/crm-note/preview`);
  assert.equal(mask.status, 200);
  assert.doesNotMatch(mask.body.text, /zebracorp|brightwave|jane@|acme\.example|\+33/i);
  assert.match(mask.body.text, /another client|the client/);
  const lines = mask.body.text.split('\n');
  assert.ok(lines.some(x => /^ {3}Why it matches: .+$/.test(x)), 'the reason stays on one line');
  const titled = await publish(l, ref('Zebracorp claims triage for Brightwave', 'Titleco', 'x'));
  sqlOf(l).exec('UPDATE bids SET match = ? WHERE id = ?', JSON.stringify({ results: [result(titled, 'Titleco had a similar problem.')] }), bid.id);
  const t = (await call(l, PRES, 'POST', `bids/${bid.id}/crm-note/preview`)).body.text;
  assert.doesNotMatch(t, /titleco|zebracorp|brightwave/i, 'the title and the reason both go through the masking');
});

test('preview: refusals. No ref 409, no shortlist 409, a purged bid 409, write off 503 naming the setting, read-only CRM 503, wrong role 403, other presales 404, tenant 403', async () => {
  const { l, bid, s1 } = await world();
  const noRef = (await call(l, PRES, 'POST', 'bids', NEW_BID)).body;
  assert.equal((await call(l, PRES, 'POST', `bids/${noRef.id}/crm-note/preview`)).status, 409);
  sqlOf(l).exec('UPDATE bids SET match = NULL WHERE id = ?', bid.id);
  assert.equal((await call(l, PRES, 'POST', `bids/${bid.id}/crm-note/preview`)).status, 409, 'no match run');
  sqlOf(l).exec('UPDATE bids SET match = ? WHERE id = ?', JSON.stringify({ results: [result(s1, '')] }), bid.id);
  assert.equal((await call(l, PRES, 'POST', `bids/${bid.id}/crm-note/preview`)).status, 409, 'a result with no reason is not a shortlist entry');
  sqlOf(l).exec('UPDATE bids SET match = ? WHERE id = ?', JSON.stringify({ results: [result(s1, 'Fits.')] }), bid.id);
  assert.equal((await call(l, PRES, 'POST', `bids/${bid.id}/crm-note/preview`)).status, 200);
  const off = await call(l, PRES, 'POST', `bids/${bid.id}/crm-note/preview`, {}, { ...ENV, CRM_WRITE_ENABLED: '' });
  assert.equal(off.status, 503); assert.match(off.body.error, /CRM_WRITE_ENABLED/);
  assert.equal((await call(l, PRES, 'POST', `bids/${bid.id}/crm-note/preview`, {}, { ...ENV, CRM_WRITE_ENABLED: 'true' })).status, 503, 'exactly 1');
  assert.equal((await call(l, PRES, 'POST', `bids/${bid.id}/crm-note/preview`, {}, {})).status, 503, 'no CRM connected');
  assert.equal((await call(l, PLAIN, 'POST', `bids/${bid.id}/crm-note/preview`)).status, 404, 'a plain user who is not the owner: the bid is not theirs');
  assert.equal((await call(l, OTHER, 'POST', `bids/${bid.id}/crm-note/preview`)).status, 404, 'another presales user cannot see a bid they do not own');
  const rev = await call(l, REV, 'POST', `bids/${bid.id}/crm-note/preview`);
  assert.deepEqual([rev.status, rev.body.code], [403, 'not_author'], 'review fix: a reviewer has the masked view of someone else\'s bid and cannot write its CRM note');
  assert.equal((await call(l, ADMIN, 'POST', `bids/${bid.id}/crm-note/preview`)).status, 200, 'an admin has the author view');
  const T = 'bbbbbbbb-0000-0000-0000-000000000002', tp = { ...PRES, tenant: T }, tenantBid = (await call(l, tp, 'POST', 'bids', { ...NEW_BID, opportunityRef: { provider: 'hubspot', id: '55' } }, { ...ENV, CRM_TENANT: T })).body;
  assert.equal((await call(l, tp, 'POST', `bids/${tenantBid.id}/crm-note/preview`, {}, { ...ENV, CRM_TENANT: 'aaaaaaaa-0000-0000-0000-000000000001' })).status, 403, 'the CRM belongs to another tenant');
  const other = { ...ENV, CRM_PROVIDER: 'odoo', ODOO_URL: 'https://acme.odoo.example', ODOO_API_KEY: 'k' };
  assert.equal((await call(l, PRES, 'POST', `bids/${bid.id}/crm-note/preview`, {}, other)).status, 409, 'the bid points at a CRM that is no longer the connected one');
  const rest = { CRM_PROVIDER: 'rest', CRM_WRITE_ENABLED: '1', CRM_REST_BASE: 'https://crm.acme.example/api', CRM_REST_ACCOUNTS_PATH: '/a', CRM_REST_OPPORTUNITIES_PATH: '/o', CRM_REST_TOKEN: 't',
    CRM_REST_FIELD_MAP: JSON.stringify({ accounts: { id: 'i', name: 'n' }, opportunities: { id: 'i', name: 'n' } }) };
  sqlOf(l).exec("UPDATE bids SET opportunity_ref = '{\"provider\":\"rest\",\"id\":\"o1\"}' WHERE id = ?", bid.id);
  assert.equal((await call(l, PRES, 'POST', `bids/${bid.id}/crm-note/preview`, {}, rest)).status, 503, 'the generic REST adapter never writes');
  sqlOf(l).exec("UPDATE bids SET opportunity_ref = '{\"provider\":\"hubspot\",\"id\":\"55\"}', purged_at = 'now' WHERE id = ?", bid.id);
  assert.equal((await call(l, PRES, 'POST', `bids/${bid.id}/crm-note/preview`)).status, 409, 'a purged bid');
});

test('preview: at most five stories, only those the caller can still open; the order is the shortlist order', async () => {
  const { l, bid } = await world();
  const ids = []; for (let i = 0; i < 7; i++) ids.push(await publish(l, ref('Story ' + i, 'Client' + i, 'Text ' + i)));
  sqlOf(l).exec('UPDATE bids SET match = ? WHERE id = ?', JSON.stringify({ results: ids.map((id, i) => result(id, 'Reason ' + i)).concat([result('missing-id', 'Reason x')]) }), bid.id);
  const p = (await call(l, PRES, 'POST', `bids/${bid.id}/crm-note/preview`)).body;
  assert.deepEqual(p.storyIds, ids.slice(0, 5));
  const [mid] = ids; sqlOf(l).exec("UPDATE bids SET match = ? WHERE id = ?", JSON.stringify({ results: [result('missing-id', 'Reason x'), result(mid, 'Reason 0')] }), bid.id);
  assert.deepEqual((await call(l, PRES, 'POST', `bids/${bid.id}/crm-note/preview`)).body.storyIds, [mid]);
});

// ---- Review fix (finding 5): the send is recorded on the bid, in the library, by the Worker only (system word crm-sent). ----
const sys = (l, body, { role = 'system', user = 'crm-write', tenant = '' } = {}) => libraryRoutes(new Request('https://atlas.internal/api/library/crm-sent', { method: 'POST',
  headers: { 'Content-Type': 'application/json', 'x-atlas-user': user, 'x-atlas-role': role, 'x-atlas-email': '', 'x-atlas-tenant': tenant, 'x-atlas-tenant-enforced': '0' }, body: JSON.stringify(body) }), l, { env: { ...ENV, ATLAS_TENANT_ISOLATION: 'local-synthetic' } });
const D = 'd'.repeat(64);

test('crm-sent (system word): records the digest and time on the bid and one hash-chained audit row (provider, story ids, digest; never the note text); the preview then reports it', async () => {
  const { l, bid, s1, s2 } = await world();
  const note = (await call(l, PRES, 'POST', `bids/${bid.id}/crm-note/preview`)).body;
  assert.equal(note.sent, null, 'nothing sent yet');
  const before = l.rows('SELECT COUNT(*) AS n FROM audit')[0].n;
  const r = await sys(l, { bidId: bid.id, digest: note.digest, provider: 'hubspot', storyIds: note.storyIds, by: PRES.email });
  const out = await r.json();
  assert.equal(r.status, 200); assert.equal(out.recorded, true); assert.ok(out.at);
  const row = l.rows('SELECT crm_sent_digest AS d, crm_sent_at AS at FROM bids WHERE id = ?', bid.id)[0];
  assert.deepEqual(row, { d: note.digest, at: out.at });
  const audit = l.rows('SELECT * FROM audit ORDER BY seq DESC LIMIT 1')[0];
  assert.equal(l.rows('SELECT COUNT(*) AS n FROM audit')[0].n, before + 1);
  assert.deepEqual([audit.id, audit.actor, audit.action], [bid.id, PRES.email, 'bid crm note sent']);
  for (const x of ['hubspot', s1, s2, note.digest]) assert.ok(audit.detail.includes(x), x);
  assert.doesNotMatch(audit.detail, /Claims triage|Why it matches|ATLAS shortlist|atlas\.test/, 'never the note text');
  assert.equal(verifyChain(sqlOf(l), l.auditKey, l.dbId).ok, true, 'the chain still verifies');
  const again = (await call(l, PRES, 'POST', `bids/${bid.id}/crm-note/preview`)).body;
  assert.deepEqual(again.sent, { digest: note.digest, at: out.at });
});

test('crm-sent: only the system role reaches it (a person of any role gets 404 and nothing is written); bad input is refused', async () => {
  const { l, bid, s1 } = await world();
  const ok = { bidId: bid.id, digest: D, provider: 'hubspot', storyIds: [s1], by: PRES.email };
  for (const role of ['admin', 'presales', 'reviewer', 'user', 'external']) {
    const r = await sys(l, ok, { role, user: 'tony@mantu.com' });
    assert.equal(r.status === 404 || r.status === 403, true, role + ' ' + r.status);
  }
  assert.equal(l.rows('SELECT crm_sent_digest AS d FROM bids WHERE id = ?', bid.id)[0].d, null);
  const bad = [[{ ...ok, digest: 'x' }, 400], [{ ...ok, digest: D.toUpperCase() }, 400], [{ ...ok, storyIds: [] }, 400], [{ ...ok, storyIds: 'a' }, 400], [{ ...ok, storyIds: Array(6).fill(s1) }, 400],
    [{ ...ok, by: '' }, 400], [{ ...ok, provider: 'dynamics' }, 409], [{ ...ok, bidId: 'nope' }, 404]];
  for (const [body, status] of bad) assert.equal((await sys(l, body)).status, status, JSON.stringify(body));
  assert.equal((await sys(l, ok, { tenant: 'bbbbbbbb-0000-0000-0000-000000000002' })).status, 404, 'a bid of another tenant');
  sqlOf(l).exec("UPDATE bids SET purged_at = 'now' WHERE id = ?", bid.id);
  assert.equal((await sys(l, ok)).status, 409, 'a purged bid');
  assert.equal(l.rows('SELECT crm_sent_digest AS d FROM bids WHERE id = ?', bid.id)[0].d, null);
});
