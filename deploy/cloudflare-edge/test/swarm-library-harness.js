// Swarm library hunt: a model-based harness for the story library (src/library.js, src/publication.js and the erasure
// paths of src/subject-rights.js). A sequence of operations is plain data (replayable, printable, saved as a seed). Each
// operation runs against the REAL Library on node:sqlite and against a small reference model kept here; after every step
// the harness checks the stored rows, the revisions, the audit trail and what every person can see against that model.
// Test support only: product code never imports this file.
import assert from 'node:assert/strict';
import { Library, sqlOf } from './hold.js';
import { memorySql } from './sqlite.js';
import { REVIEW_POLICY, forModel, clientScrub } from '../src/review.js';
import { eraseMine, holdRoutes } from '../src/subject-rights.js';
import { routes as askRoutes } from '../src/ask.js';
import { isTombstoneActor } from '../src/audit-chain.js';

export const T = '11111111-1111-4111-8111-111111111111';
export const T2 = '22222222-2222-4222-8222-222222222222';
const U = (email, role, tenant = T) => Object.freeze({ email, mail: email, role, tenant, tenantEnforced: true });
// A and B own stories. M and MR are the trusted (directory) managers of A and B; MR also holds the reviewer role, so MR
// can edit their stories and then try to approve their own revision. P is pre-sales. R is a reviewer, D an admin, X a plain reader.
export const USERS = Object.freeze({
  A: U('ada@example.test', 'user'), B: U('bo@example.test', 'user'), M: U('sam@example.test', 'user'), MR: U('mira@example.test', 'reviewer'),
  P: U('noor@example.test', 'presales'), R: U('rev@example.test', 'reviewer'), D: U('avery@example.test', 'admin'), X: U('reader@example.test', 'user'),
});
export const OUTSIDER = U('kim@example.test', 'admin', T2);
export const SYSTEM = Object.freeze({ email: 'directory', role: 'system', tenant: T, tenantEnforced: true });
export const TRUST = Object.freeze([['A', 'M'], ['B', 'M'], ['A', 'MR'], ['B', 'MR']]); // [owner, manager]
const PRIVILEGED = ['admin', 'reviewer', 'presales'];
const NOTES = ['Add the team size.', 'Clarify the outcome.'];
export const GOOD = JSON.stringify({ score: 90, client_value_clear: true, issues: [], recommendations: [], summary: 'Strong.' });
export const BAD = JSON.stringify({ score: 10, client_value_clear: false, issues: [], recommendations: [], summary: 'Weak.' });
const DAY = 864e5;

// Content: three variants per title. Every variant passes completeness, so a good review answer rates it ready.
export function REF(title, v) {
  return {
    title, stage: 'Production', sector: ['Insurance', 'Banking', 'Energy'][v % 3], consultant: { name: 'Consultant', role: 'Data engineer' },
    client: { name: 'Zebracorp', location: 'Lyon', contact: 'Head of Claims' },
    details: { projectId: 'PRJ-' + title.replace(/\W+/g, ''), country: ['France', 'Brazil', 'Canada'][v % 3], start: '2024-03', end: '2024-11', teamSize: 6, teamRoles: ['Data engineer'],
      technologies: ['Python'], deliverables: ['Routing model'], serviceLines: ['Data & AI'], consultants: [], links: [] },
    answers: [`A queue was slow for customers across the whole region (${title}).`, `I designed and built the routing model and ran the pilot, variant ${v}.`,
      'We kept a manual fallback for the riskiest cases.', 'Triage time fell, measured on the operations dashboard.', 'Dashboard export, two quarters.',
      'A service desk with a measurable queue would benefit.'],
    validation: { manager: { name: 'Sam', email: USERS.M.email }, managerStaff: false },
  };
}

// ---- the reference model ----
// The documented derivation (docs/state-machines.md, "Story publication"), written again here from the table, not imported.
export function refStatus(state) {
  if (state.withdrawn) return 'withdrawn';
  const v = state.validation || {};
  if (v.status === 'admin_bypass') {
    if (state.test) return 'admin_test';
    if (!state.quality) return 'in_review';
    return state.quality.status === 'ready' ? 'published' : 'needs_work';
  }
  if (!state.quality) return 'in_review';
  if (state.quality.status !== 'ready') return 'needs_work';
  if (v.status === 'changes_requested' || v.managerDecision === 'changes_requested' || v.presalesDecision === 'changes_requested') return 'changes_requested';
  if (v.managerDecision === 'approved' && v.presalesDecision === 'approved') return 'published';
  return 'awaiting_validation';
}
export function expectStatus(s) {
  if (s.withdrawn) return 'withdrawn';
  if (s.bypass) return s.test ? 'admin_test' : !s.quality ? 'in_review' : s.quality === 'ready' ? 'published' : 'needs_work';
  if (!s.quality) return 'in_review';
  if (s.quality !== 'ready') return 'needs_work';
  if (s.manager === 'changes_requested' || s.presales === 'changes_requested') return 'changes_requested';
  if (s.manager === 'approved' && s.presales === 'approved') return 'published';
  return 'awaiting_validation';
}
const validated = s => !s.bypass && s.manager === 'approved' && s.presales === 'approved';
function revised(s, author, at) {
  Object.assign(s, { revs: s.revs + 1, author, quality: null, manager: 'pending', presales: 'pending', note: '', bypass: false, test: false, updatedAt: at });
}

// One library, its clock (the op time: every write of one step shares it), deterministic ids, a review agent whose verdict the
// rate step sets, and a recorder of every other model input (target, rerank, slides).
export function newWorld() {
  const w = { ms: Date.UTC(2026, 0, 5), next: 1, verdict: 'good', stories: new Map(), order: [], trust: new Set(TRUST.map(([o, m]) => USERS[o].email + '|' + USERS[m].email)),
    revSnap: new Map(), auditSnap: new Map(), modelInputs: [] };
  w.iso = () => new Date(w.ms).toISOString();
  const complete = async (messages) => {
    if (messages[0]?.content === REVIEW_POLICY) return w.verdict === 'good' ? GOOD : BAD;
    w.modelInputs.push(String(messages[messages.length - 1]?.content || ''));
    return ''; // target and rerank: no answer, so results are ranked by similarity only
  };
  w.lib = new Library(memorySql(), { now: () => w.iso(), newId: () => (w.next++).toString(16).padStart(32, '0'), complete, auditKey: 'swarm-library' });
  for (const [o, m] of TRUST) w.lib.bindTrust(SYSTEM, { owner: USERS[o].email, email: USERS[m].email, source: 'directory', tenant: T, tenantEnforced: true });
  snapshot(w);
  return w;
}

const live = s => !s.merged;
function trusted(w, owner, who) { return w.trust.has(owner + '|' + who); }
export function modelAccess(w, s, uk) {
  const u = USERS[uk];
  if (s.merged) return null;
  if (PRIVILEGED.includes(u.role)) return 'full';
  if (s.owner === u.email) return 'full';
  if (s.sharedWith.includes(u.email)) return 'full';
  if (s.owner !== u.email && trusted(w, s.owner, u.email)) return 'full';
  return expectStatus(s) === 'published' ? 'public' : null;
}
const canEdit = (s, uk) => ['admin', 'reviewer'].includes(USERS[uk].role) || s.owner === USERS[uk].email;
const managerOf = (w, s, uk) => s.owner !== USERS[uk].email && trusted(w, s.owner, USERS[uk].email);

// The list filters the page operation draws from, and the pre-index per-row predicate they must equal (library-paged.test.js
// keeps the same frozen copy). q uses whole words of the content, where the term index is exact.
const FILTERS = [{}, { status: 'published' }, { status: 'withdrawn' }, { status: 'awaiting_validation' }, { mine: '1' }, { q: 'routing' }, { q: 'zebracorp' }, { country: 'brazil' }, { q: 'story', status: 'in_review' }];
function listed(r, level, f, user) {
  const own = clientScrub(r.data), view = { ...forModel(r.data), consultant: { name: own(r.data.consultant?.name || ''), role: own(r.data.consultant?.role || '') } };
  const q = String(f.q || '').toLowerCase();
  return (!f.status || r.status === f.status) && (!f.mine || r.owner === user.email) && (!f.country || String(r.country || '').toLowerCase() === f.country)
    && (!q || JSON.stringify(view).toLowerCase().includes(q) || (level === 'full' && [r.data.client.name, r.data.client.location, r.data.client.contact].join(' ').toLowerCase().includes(q)));
}

// ---- operations ----
const pickStory = (w, n) => (w.order.length ? w.stories.get(w.order[n % w.order.length]) : null);
const outcome = async fn => {
  try { const v = await fn(); return { code: v?.unchanged ? 'unchanged' : 200, value: v }; }
  catch (e) { if (e?.code === 'ERR_ASSERTION') throw e; return { code: e?.status ?? 500, error: e }; }
};
const auditCount = w => Number(sqlOf(w.lib).exec('SELECT COUNT(*) AS n FROM audit').toArray()[0].n);

async function upsert(w, uk, body, title, v, s) {
  // The model's prediction for an upsert of REF(title, v) by uk, onto the story s (null: a new story).
  let want;
  if (!s) want = 200;
  else if (s.merged === 'erased' || !canEdit(s, uk)) want = 403; // a tombstone has no tenant left, so nobody can edit it
  else if (s.merged) want = 409;
  else if (s.variant === v && s.title === title) want = 'unchanged';
  else if (s.held) want = 409; // a story held for the DPO is withdrawn from processing: no new revision
  else want = 200;
  const got = await outcome(() => w.lib.upsert(USERS[uk], body));
  assert.equal(got.code, want, `upsert by ${uk}: ${got.error?.message || ''}`);
  if (want !== 200) return want;
  if (!s) {
    const id = got.value.id;
    const created = { id, title, owner: USERS[uk].email, localId: body.localId || null, variant: v, revs: 0, author: '', withdrawn: false, merged: null, held: false, test: false,
      bypass: false, quality: null, manager: 'pending', presales: 'pending', note: '', sharedWith: [], updatedAt: w.ms };
    revised(created, USERS[uk].email, w.ms);
    w.stories.set(id, created); w.order.push(id);
    assert.equal(got.value.revision, 1);
    return want;
  }
  revised(s, USERS[uk].email, w.ms);
  s.variant = v; s.title = title;
  assert.equal(got.value.revision, s.revs);
  return want;
}

export const OPS = {
  async create(w, op) {
    const title = op.localId ? 'Story ' + op.uk + op.localId : 'Story n' + w.next;
    const owner = USERS[op.uk].email;
    const twin = op.localId ? [...w.stories.values()].find(s => s.owner === owner && s.localId === op.localId && s.merged !== 'erased') : null;
    return upsert(w, op.uk, { ...(op.localId ? { localId: op.localId } : {}), reference: REF(title, op.v) }, twin ? twin.title : title, op.v, twin);
  },
  async edit(w, op) {
    const s = pickStory(w, op.s); if (!s) return;
    return upsert(w, op.uk, { id: s.id, reference: REF(s.title, op.v) }, s.title, op.v, s);
  },
  async rate(w, op) {
    const s = pickStory(w, op.s); if (!s) return;
    const want = !modelAccess(w, s, op.uk) ? 404 : !canEdit(s, op.uk) ? 403 : s.held ? 409 : 200;
    w.verdict = op.good ? 'good' : 'bad';
    const got = await outcome(() => w.lib.review(USERS[op.uk], s.id));
    assert.equal(got.code, want, `rate: ${got.error?.message || ''}`);
    if (want === 200) s.quality = op.good ? 'ready' : 'needs_work';
    return want;
  },
  async decide(w, op) {
    const s = pickStory(w, op.s); if (!s) return;
    const decision = op.approve ? 'approved' : 'changes_requested', note = op.approve ? '' : NOTES[op.note % NOTES.length];
    const laneOk = op.lane === 'manager' ? managerOf(w, s, op.uk) : USERS[op.uk].role === 'presales' && s.owner !== USERS[op.uk].email;
    let want;
    if (!modelAccess(w, s, op.uk)) want = 404;
    else if (!laneOk) want = 403;
    else if (s.author === USERS[op.uk].email) want = 403; // no approval of a revision you wrote
    else if (s.withdrawn) want = 409;
    else if (s[op.lane] === decision && (decision !== 'changes_requested' || s.note === note)) want = 'unchanged';
    else want = 200;
    const before = auditCount(w), was = expectStatus(s);
    const got = await outcome(() => w.lib.validate(USERS[op.uk], s.id, { lane: op.lane, decision: op.approve ? 'validate' : 'request_changes', note }));
    assert.equal(got.code === 200 && want === 'unchanged' ? 'unchanged' : got.code, want, `decide ${op.lane} ${decision} by ${op.uk}: ${got.error?.message || ''}`);
    if (want === 'unchanged') { assert.equal(auditCount(w), before, 'an unchanged decision writes no audit line'); return want; }
    if (want !== 200) return want;
    s[op.lane] = decision; s.note = note;
    if (s.manager === 'approved' && s.presales === 'approved') { s.bypass = false; s.everValidated = true; }
    else if (!(s.bypass && decision === 'approved')) s.bypass = false;
    // An approval never takes a story out of published.
    if (decision === 'approved' && was === 'published') assert.equal(expectStatus(s), 'published');
    return want;
  },
  async adminPublish(w, op) {
    const s = pickStory(w, op.s); if (!s) return;
    const want = USERS[op.uk].role !== 'admin' ? 403 : !modelAccess(w, s, op.uk) ? 404 : s.withdrawn ? 409 : 200;
    const got = await outcome(() => w.lib.adminPublish(USERS[op.uk], s.id, { test: op.test }));
    assert.equal(got.code, want, `adminPublish: ${got.error?.message || ''}`);
    if (want !== 200) return want;
    s.bypass = true; s.test = op.test; s.note = op.test ? 'admin test' : 'admin publish';
    if (!op.test) s.everValidated = true;
    return want;
  },
  async withdraw(w, op) {
    const s = pickStory(w, op.s); if (!s) return;
    const want = !modelAccess(w, s, op.uk) ? 404 : !canEdit(s, op.uk) ? 403 : s.withdrawn ? 409 : 200;
    const got = await outcome(() => w.lib.withdraw(USERS[op.uk], s.id, { note: 'swarm' }));
    assert.equal(got.code, want, `withdraw: ${got.error?.message || ''}`);
    if (want === 200) s.withdrawn = true;
    return want;
  },
  async reinstate(w, op) {
    const s = pickStory(w, op.s); if (!s) return;
    const want = !['admin', 'reviewer'].includes(USERS[op.uk].role) ? 403 : (!s.withdrawn || s.merged || s.held) ? 409 : 200;
    const got = await outcome(() => w.lib.reinstate(USERS[op.uk], s.id));
    assert.equal(got.code, want, `reinstate ${expectStatus(s)}${s.held ? ' (held for the DPO)' : ''}: ${got.error?.message || ''}`);
    if (want === 200) s.withdrawn = false;
    return want;
  },
  async merge(w, op) {
    const keep = pickStory(w, op.s), gone = pickStory(w, op.t); if (!keep || !gone) return;
    let want;
    if (!['admin', 'reviewer'].includes(USERS[op.uk].role)) want = 403;
    else if (keep.id === gone.id || keep.merged || gone.merged) want = 400;
    else if (keep.held || gone.held) want = 409; // an erasure hold is the DPO's to decide
    else want = 200;
    const revs = keep.revs;
    const got = await outcome(() => w.lib.merge(USERS[op.uk], { keep: keep.id, merge: gone.id }));
    assert.equal(got.code, want, `merge: ${got.error?.message || ''}`);
    if (want !== 200) return want;
    gone.merged = keep.id; gone.withdrawn = true;
    if (gone.owner && !keep.sharedWith.includes(gone.owner)) keep.sharedWith.push(gone.owner);
    const stored = Number(sqlOf(w.lib).exec('SELECT revision FROM refs WHERE id = ?', keep.id).toArray()[0].revision);
    assert.ok(stored === revs || stored === revs + 1, 'a merge writes at most one keeper revision');
    if (stored === revs + 1) { revised(keep, USERS[op.uk].email, w.ms); keep.variant = null; }
    return want;
  },
  async expire(w) {
    w.ms += 181 * DAY;
    const raw = sqlOf(w.lib);
    const openFor = id => Number(raw.exec("SELECT COUNT(*) AS n FROM invitations WHERE reference_id = ? AND status IN ('open', 'scheduled')", id).toArray()[0].n);
    const before = new Map([...w.stories.keys()].map(id => [id, openFor(id)]));
    const rows = () => JSON.stringify(raw.exec('SELECT id, status, state, revision, data FROM refs ORDER BY id').toArray());
    const was = rows();
    w.lib.scanStale(SYSTEM);
    assert.equal(rows(), was, 'the stale scan changes no story');
    for (const s of w.stories.values()) {
      const n = openFor(s.id);
      assert.ok(n <= 1, 'at most one open update invitation per story');
      const stale = live(s) && !s.withdrawn && s.updatedAt + 180 * DAY < w.ms;
      if (stale) assert.equal(n, 1, 'a stale live story gets one update invitation');
      else assert.ok(n <= before.get(s.id), 'no invitation for a withdrawn, merged or fresh story');
    }
  },
  async erase(w, op) {
    const who = USERS[op.uk], email = who.email;
    const mine = [...w.stories.values()].filter(s => s.owner === email && s.merged !== 'erased');
    // Held: already held, published now, validated now, or validated (or admin-published) on any earlier revision.
    const plan = mine.map(s => ({ s, hold: s.held || expectStatus(s) === 'published' || validated(s) || !!s.everValidated }));
    const out = eraseMine(w.lib, who, 'subj-' + op.uk);
    assert.equal(out.erased, true);
    for (const { s, hold } of plan) {
      if (hold) { s.withdrawn = true; s.held = true; }
      else { s.merged = 'erased'; s.owner = null; s.localId = null; s.held = false; s.sharedWith = []; }
    }
    // Everyone else's stories lose the person's share; the person's own held stories are kept as they are for the DPO.
    for (const s of w.stories.values()) if (s.owner !== email) s.sharedWith = s.sharedWith.filter(e => e !== email);
    for (const key of [...w.trust]) if (key.split('|').includes(email)) w.trust.delete(key);
    // A story the DPO is reviewing is listed once, however often the person asks.
    const dupes = sqlOf(w.lib).exec("SELECT entity, COUNT(*) AS n FROM erasure_holds WHERE status = 'pending_dpo' GROUP BY entity HAVING n > 1").toArray();
    assert.deepEqual(dupes, [], 'one pending hold per story');
    // The person's address is gone from every story, except the ones they own that are held for the DPO.
    for (const r of sqlOf(w.lib).exec('SELECT id, owner, data, state, members, manager_email, updated_by FROM refs').toArray()) {
      const s = w.stories.get(r.id);
      if (s?.held && s.owner === email) continue;
      assert.ok(!JSON.stringify(r).includes(email), `story ${r.id} still names ${email} after the erasure`);
    }
  },
  async dpo(w, op) {
    if (!sqlOf(w.lib).exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'erasure_holds'").toArray().length) return;
    const pending = sqlOf(w.lib).exec("SELECT id, entity FROM erasure_holds WHERE status = 'pending_dpo' AND kind = 'reference' ORDER BY at, id").toArray();
    if (!pending.length) return;
    const h = pending[op.s % pending.length];
    const r = holdRoutes({ lib: w.lib, user: USERS.D, method: 'POST', parts: ['erasure-holds', h.id, 'resolve'], body: op.keep ? { action: 'retain', note: 'Contract evidence.' } : { action: 'erase' } });
    assert.equal(r.body.status, op.keep ? 'retained' : 'erased');
    const s = w.stories.get(h.entity);
    if (!op.keep && s) { s.merged = 'erased'; s.owner = null; s.localId = null; s.held = false; s.withdrawn = true; }
  },
  async page(w, op) {
    const user = USERS[op.uk], f = FILTERS[(op.f ?? 0) % FILTERS.length];
    const order = w.lib.visibleRows(user).filter(([r, l]) => listed(r, l, f, user))
      .sort(([a], [b]) => (a.updated_at === b.updated_at ? (a.id < b.id ? 1 : -1) : (a.updated_at < b.updated_at ? 1 : -1))).map(([r, l]) => r.id + ':' + l);
    const got = [];
    let cursor = '';
    for (let i = 0; ; i++) {
      const page = w.lib.list(user, { ...f, cursor, limit: op.limit });
      assert.ok(page.items.length <= op.limit);
      got.push(...page.items.map(x => x.id + ':' + x.access));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
      assert.ok(i < 500, 'paging ends');
    }
    assert.deepEqual(got, order, `pages, in order, are exactly the visible stories for ${JSON.stringify(f)}`);
  },
  async recommend(w, op) {
    w.modelInputs.length = 0;
    const user = USERS[op.uk];
    const got = await outcome(() => w.lib.recommend(user, { query: 'An insurer with a slow claims queue needs routing help', limit: 10 }));
    assert.equal(got.code, 200, got.error?.message);
    const results = got.value.results.map(x => x.id);
    await outcome(() => askRoutes({ lib: w.lib, user, method: 'POST', parts: ['ask'], body: { question: 'Which references show a routing model for a slow queue?', limit: 8 } }));
    for (const s of w.stories.values()) {
      const lvl = modelAccess(w, s, op.uk);
      const eligible = !!lvl && !s.withdrawn && (expectStatus(s) === 'published' || lvl === 'full');
      if (!eligible) {
        assert.ok(!results.includes(s.id), `recommend offered ${expectStatus(s)} story to ${op.uk}`);
        assert.ok(!w.modelInputs.some(t => t.includes(s.id)), `a ${expectStatus(s)} story reached the model for ${op.uk}`);
      }
    }
  },
  async tick(w, op) { w.ms += op.secs * 1000; },
};

// ---- invariants, after every step ----
const digest = w => JSON.stringify([sqlOf(w.lib).exec('SELECT * FROM refs ORDER BY id').toArray(), sqlOf(w.lib).exec('SELECT * FROM revisions ORDER BY id, revision').toArray(), auditCount(w)]);
function snapshot(w) {
  const raw = sqlOf(w.lib);
  w.revSnap = new Map(raw.exec('SELECT id, revision, data, author, at FROM revisions').toArray().map(r => [r.id + ':' + r.revision, JSON.stringify([r.data, r.author, r.at])]));
  w.auditSnap = new Map(raw.exec('SELECT seq, id, actor, action, at, detail FROM audit').toArray().map(r => [Number(r.seq), r]));
}
export function checkAll(w, op) {
  const raw = sqlOf(w.lib);
  // No dupes: one story per (owner, localId, tenant); revisions 1..n, no gap, no repeat.
  assert.deepEqual(raw.exec("SELECT owner, local_id, COUNT(*) AS n FROM refs WHERE local_id IS NOT NULL GROUP BY owner, local_id, lower(COALESCE(tenant, '')) HAVING n > 1").toArray(), [], 'duplicate (owner, localId)');
  assert.deepEqual(raw.exec('SELECT id FROM refs ORDER BY id').toArray().map(r => r.id), [...w.stories.keys()].sort(), 'the stored stories are the model stories');
  for (const s of w.stories.values()) {
    const row = raw.exec('SELECT * FROM refs WHERE id = ?', s.id).toArray()[0];
    const revs = raw.exec('SELECT revision, data, author FROM revisions WHERE id = ? ORDER BY revision', s.id).toArray();
    const state = JSON.parse(row.state);
    assert.equal(row.merged_into ?? null, s.merged, `merged_into of ${s.id}`);
    if (s.merged === 'erased') {
      assert.equal(revs.length, 0, 'an erased story keeps no revision');
      assert.equal(row.status, 'withdrawn');
      continue;
    }
    assert.deepEqual(revs.map(x => Number(x.revision)), Array.from({ length: s.revs }, (_, i) => i + 1), `revisions of ${s.id}`);
    assert.equal(Number(row.revision), s.revs);
    assert.equal(row.data, revs[revs.length - 1].data, 'the current content is the newest revision');
    assert.equal(revs[revs.length - 1].author, s.author, 'the newest revision names its author');
    assert.equal(row.status, refStatus(state), `status column of ${s.id} is the derived status`);
    assert.equal(row.quality_score ?? null, state.quality?.score ?? null, 'quality_score column');
    assert.equal(row.updated_at, new Date(s.updatedAt).toISOString(), 'updated_at is the time of the newest revision');
    assert.equal(row.next_review, new Date(s.updatedAt + 180 * DAY).toISOString(), 'next_review is six months after it');
    assert.equal(row.status, expectStatus(s), `status of ${s.id} (model: ${JSON.stringify({ q: s.quality, m: s.manager, p: s.presales, bypass: s.bypass, test: s.test, withdrawn: s.withdrawn })})`);
    assert.equal(!!state.erasure_pending_review, s.held, `erasure hold of ${s.id}`);
    assert.deepEqual([...(state.sharedWith || [])].sort(), [...s.sharedWith].sort(), `sharedWith of ${s.id}`);
  }
  // Revisions are immutable: a row seen before is byte-identical, unless an erasure removed the person from it.
  const revNow = new Map(raw.exec('SELECT id, revision, data, author, at FROM revisions').toArray().map(r => [r.id + ':' + r.revision, JSON.stringify([r.data, r.author, r.at])]));
  for (const [key, was] of w.revSnap) {
    const now = revNow.get(key);
    if (now === was) continue;
    assert.ok(op.op === 'erase' || op.op === 'dpo', `revision ${key} changed outside an erasure (${op.op})`);
    if (now !== undefined) { const gone = USERS[op.uk]?.email; assert.ok(gone && was.includes(gone) && !now.includes(gone), `revision ${key} changed beyond removing the erased person`); }
  }
  // The audit trail only grows; an erasure may only pseudonymise a row (tombstone actor, empty detail).
  const audit = raw.exec('SELECT seq, id, actor, action, at, detail FROM audit').toArray();
  const byseq = new Map(audit.map(r => [Number(r.seq), r]));
  for (const [seq, was] of w.auditSnap) {
    const now = byseq.get(seq);
    assert.ok(now, `audit row ${seq} disappeared`);
    if (JSON.stringify(now) === JSON.stringify(was)) continue;
    assert.ok(op.op === 'erase' || op.op === 'dpo', `audit row ${seq} changed outside an erasure (${op.op})`);
    assert.ok(isTombstoneActor(now.actor) && now.detail === '' && now.action === was.action && now.id === was.id && now.at === was.at, `audit row ${seq} rewritten beyond a tombstone`);
  }
  const verdict = w.lib.chainVerdict();
  assert.equal(verdict.ok, true, `audit chain: ${verdict.reason}`);
  // Visibility: every person sees exactly the stories the model grants, at the model's level. Another tenant sees nothing.
  for (const uk of Object.keys(USERS)) {
    const got = w.lib.visibleRows(USERS[uk]).map(([r, l]) => r.id + ':' + l).sort();
    const want = [...w.stories.values()].map(s => [s.id, modelAccess(w, s, uk)]).filter(([, l]) => l).map(([id, l]) => id + ':' + l).sort();
    assert.deepEqual(got, want, `what ${uk} sees`);
    for (const [r, l] of w.lib.visibleRows(USERS[uk])) if (l === 'public') assert.equal(r.status, 'published', 'only a published story is public');
  }
  assert.deepEqual(w.lib.visibleRows(OUTSIDER), [], 'another tenant sees nothing');
  snapshot(w);
}

// No softlock: from wherever the sequence left them, every live story that is not held for the DPO reaches published by
// legal steps (reinstate, a good rating, the two lanes or an admin publish); merged, erased and held stories stay put.
export async function driveHome(w) {
  for (const s of [...w.stories.values()]) {
    if (s.merged || s.held) {
      await OPS.reinstate(w, { op: 'reinstate', uk: 'D', s: w.order.indexOf(s.id) });
      checkAll(w, { op: 'reinstate' });
      continue;
    }
    const at = w.order.indexOf(s.id);
    if (s.withdrawn) await OPS.reinstate(w, { op: 'reinstate', uk: 'D', s: at });
    await OPS.rate(w, { op: 'rate', uk: 'D', s: at, good: true });
    const manager = ['M', 'MR'].find(m => managerOf(w, s, m) && s.author !== USERS[m].email);
    if (manager) {
      await OPS.decide(w, { op: 'decide', uk: manager, s: at, lane: 'manager', approve: true, note: 0 });
      await OPS.decide(w, { op: 'decide', uk: 'P', s: at, lane: 'presales', approve: true, note: 0 });
    }
    // No trusted manager, or an admin test copy whose lanes had already approved: the explicit admin publish.
    if (expectStatus(s) !== 'published') await OPS.adminPublish(w, { op: 'adminPublish', uk: 'D', s: at, test: false });
    checkAll(w, { op: 'drive' });
    assert.equal(expectStatus(s), 'published', `story ${s.id} did not reach published`);
  }
  const daily = w.lib.dailyChain();
  assert.equal(daily.ok, true, `nightly chain walk: ${daily.reason}`);
}

export async function runSequence(ops, { drive = true } = {}) {
  const w = newWorld();
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    w.ms += 1000 * (op.dt ?? 1);
    try {
      const before = digest(w);
      const want = await OPS[op.op](w, op);
      if (typeof want === 'number' && want >= 400) assert.equal(digest(w), before, `a refused ${op.op} (${want}) changed stored rows`);
      checkAll(w, op);
    } catch (e) {
      e.message = `step ${i} ${JSON.stringify(op)}: ${e.message}`;
      throw e;
    }
  }
  if (drive) await driveHome(w);
  return w;
}

// Pure data: a generated sequence prints, saves and replays as is.
export function genOps(r, { min = 12, max = 40 } = {}) {
  const n = r.int(min, max), ops = [];
  const any = () => (r.bool(0.6) ? r.int(0, 2) : r.int(0, 99)); // most steps hit the first stories, so steps interact
  for (let i = 0; i < n; i++) {
    const op = r.weighted([
      [7, () => ({ op: 'create', uk: r.pick(['A', 'A', 'B', 'B', 'R', 'MR']), localId: r.pick(['', 'p0', 'p1', 'p2']), v: r.int(0, 2) })],
      [5, () => ({ op: 'edit', uk: r.pick(['A', 'B', 'R', 'MR', 'MR', 'D', 'X', 'P']), s: any(), v: r.int(0, 2) })],
      [6, () => ({ op: 'rate', uk: r.pick(['A', 'B', 'R', 'D', 'MR']), s: any(), good: r.bool(0.8) })],
      [8, () => ({ op: 'decide', uk: r.pick(['M', 'M', 'MR', 'MR', 'P', 'P', 'A', 'R', 'X']), s: any(), lane: r.pick(['manager', 'presales']), approve: r.bool(0.75), note: r.int(0, 1) })],
      [3, () => ({ op: 'adminPublish', uk: r.pick(['D', 'D', 'R']), s: any(), test: r.bool(0.4) })],
      [3, () => ({ op: 'withdraw', uk: r.pick(['A', 'B', 'R', 'X', 'D']), s: any() })],
      [3, () => ({ op: 'reinstate', uk: r.pick(['R', 'D', 'A']), s: any() })],
      [2, () => ({ op: 'merge', uk: r.pick(['R', 'D']), s: any(), t: any() })],
      [1, () => ({ op: 'expire' })],
      [1, () => ({ op: 'erase', uk: r.pick(['A', 'B']) })],
      [1, () => ({ op: 'dpo', s: any(), keep: r.bool() })],
      [2, () => ({ op: 'page', uk: r.pick(Object.keys(USERS)), limit: r.int(1, 7), f: r.int(0, 8) })],
      [1, () => ({ op: 'recommend', uk: r.pick(['P', 'R', 'D', 'A', 'B', 'X']) })],
    ])();
    op.dt = r.int(0, 2); // 0: the same second as the step before, so updated_at ties are common
    ops.push(op);
  }
  return ops;
}
