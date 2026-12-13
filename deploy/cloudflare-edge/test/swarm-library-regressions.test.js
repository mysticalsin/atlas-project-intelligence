// Swarm library hunt: one fixed counterexample per defect the model-based test (swarm-library-model.test.js) found in
// the story library. Each test failed on main at 5974738 and names the invariant it guards.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sqlOf } from './hold.js';
import { routes as askRoutes } from '../src/ask.js';
import { eraseMine, holdRoutes } from '../src/subject-rights.js';
import { USERS, REF, newWorld } from './swarm-library-harness.js';

const { A, B, M, MR, P, R, D } = USERS;
async function ready(w, owner, localId, v = 0) {
  const saved = await w.lib.upsert(owner, { localId, reference: REF('Story ' + localId, v) });
  w.verdict = 'good';
  await w.lib.review(owner, saved.id);
  return saved.id;
}
async function published(w, owner, localId) {
  const id = await ready(w, owner, localId);
  w.lib.validate(M, id, { lane: 'manager', decision: 'validate' });
  assert.equal(w.lib.validate(P, id, { lane: 'presales', decision: 'validate' }).status, 'published');
  return id;
}

// Invariant: a withdrawn story is never eligible for reuse. Counterexample (seed 20261212, case 1, shrunk):
// create (A) -> withdraw (A) -> recommend (R): the withdrawn story came back as a recommendation and its text reached the model.
test('a withdrawn story is not offered by recommend or ask, and its text never reaches the model', async () => {
  const w = newWorld();
  const live = await published(w, A, 'live');
  const gone = await published(w, B, 'gone');
  w.lib.withdraw(B, gone, { note: 'client asked' });
  for (const who of [P, R, D, B]) {
    w.modelInputs.length = 0;
    const rec = await w.lib.recommend(who, { query: 'An insurer with a slow claims queue needs routing help', limit: 10 });
    assert.ok(!rec.results.some(x => x.id === gone), `recommend offered the withdrawn story to ${who.email}`);
    assert.ok(rec.results.some(x => x.id === live), 'the live story is still offered');
    const asked = await askRoutes({ lib: w.lib, user: who, method: 'POST', parts: ['ask'], body: { question: 'Which references show a routing model for a slow queue?' } });
    assert.ok(!asked.body.results.some(x => x.id === gone), `ask offered the withdrawn story to ${who.email}`);
    assert.ok(!w.modelInputs.some(text => text.includes(gone)), `the withdrawn story reached the model for ${who.email}`);
  }
});

// Invariant: no dupes, and a create never fails on its own bookkeeping. Counterexample (seed 20261212, case 4, shrunk):
// create (A, no localId) -> create (A, no localId): the second save failed with "UNIQUE constraint failed: refs.owner,
// refs.local_id, refs.tenant" (an HTTP 500), because an absent localId was stored as '' in the unique index.
test('two stories saved without a localId by one owner are two stories, not a 500', async () => {
  const w = newWorld();
  const first = await w.lib.upsert(A, { reference: REF('First', 0) });
  const second = await w.lib.upsert(A, { reference: REF('Second', 1) });
  assert.notEqual(first.id, second.id);
  assert.equal(second.revision, 1);
  const rows = sqlOf(w.lib).exec('SELECT id, local_id FROM refs WHERE owner = ? ORDER BY id', A.email).toArray();
  assert.equal(rows.length, 2);
  assert.ok(rows.every(r => r.local_id === null), 'no localId is stored as no localId');
});

// Invariant: the same localId saved twice by one owner is one story. Two saves that both planned before either committed
// (a double click: each request awaits its content hash, so both can look up the localId first) used to fail the second
// commit with the raw UNIQUE error. It is now the edit it would have been one moment later.
test('two saves of one localId that race to create make one story with two revisions', async () => {
  const w = newWorld();
  const first = await w.lib.revisionPlan(A, { localId: 'race', reference: REF('Race', 0) });
  const second = await w.lib.revisionPlan(A, { localId: 'race', reference: REF('Race', 1) });
  assert.equal(first.existing, false);
  assert.equal(second.existing, false);
  const a = w.lib.commitRevision(first);
  const b = w.lib.commitRevision(second);
  assert.equal(b.id, a.id, 'the second save lands on the story the first one created');
  const row = w.lib.row(a.id);
  assert.equal(row.revision, 2);
  assert.equal(sqlOf(w.lib).exec("SELECT COUNT(*) AS n FROM refs WHERE local_id = 'race'").toArray()[0].n, 1);
  const twin = await w.lib.revisionPlan(A, { localId: 'same', reference: REF('Same', 0) });
  const again = await w.lib.revisionPlan(A, { localId: 'same', reference: REF('Same', 0) });
  const c = w.lib.commitRevision(twin);
  assert.deepEqual(w.lib.commitRevision(again), { unchanged: true, id: c.id }, 'the same content twice is unchanged');
});

// Invariant: a lane approval never takes a story out of published. Counterexample (seed 20261212, case 6, shrunk, and the
// published form of it): a ready story, admin publish (not a test), then the trusted manager approves the manager lane:
// the reducer reset validation.status from admin_bypass to pending, so the APPROVAL unpublished the story
// (published -> awaiting_validation) and the audit line only said "manager approved".
test('a lane approval keeps an admin-published story published, and a test copy a test copy', async () => {
  const w = newWorld();
  const id = await ready(w, A, 'bypass');
  assert.equal((await w.lib.adminPublish(D, id, {})).status, 'published');
  assert.equal(w.lib.validate(M, id, { lane: 'manager', decision: 'validate' }).status, 'published', 'an approval does not unpublish');
  assert.equal(w.lib.get(USERS.X, id).access, 'public', 'still public');
  assert.equal(w.lib.validate(P, id, { lane: 'presales', decision: 'validate' }).status, 'published');
  assert.equal(w.lib.row(id).state.validation.status, 'validated', 'both lanes approved: the ordinary publication');
  // A changes request is an explicit decision and still takes the story back.
  assert.equal(w.lib.validate(M, id, { lane: 'manager', decision: 'request_changes', note: 'Add the team size.' }).status, 'changes_requested');
  const copy = await ready(w, B, 'copy');
  assert.equal((await w.lib.adminPublish(D, copy, { test: true })).status, 'admin_test');
  assert.equal(w.lib.validate(MR, copy, { lane: 'manager', decision: 'validate' }).status, 'admin_test', 'one approval leaves the test copy a test copy');
  assert.throws(() => w.lib.get(USERS.X, copy), e => e.status === 404, 'a test copy is not public');
  assert.equal(w.lib.validate(P, copy, { lane: 'presales', decision: 'validate' }).status, 'published', 'two lane approvals publish it the ordinary way');
});

// Invariant: after an erasure the person's address is gone from every story they do not own under a hold. Counterexample
// (seed 20261212, case 13, shrunk): MR creates a story, A creates one, an admin merges A's story into MR's, A erases.
// The merged consultant entry was scrubbed, but A stayed in the keeper's state.sharedWith (and so in ref_people and the
// 'shared' tag), and A, signing in again, still had full access to MR's story.
test('an erasure removes the person from the sharedWith grant a merge gave them', async () => {
  const w = newWorld();
  const keep = await w.lib.upsert(MR, { localId: 'keep', reference: REF('Keep', 0) });
  const gone = await w.lib.upsert(A, { localId: 'gone', reference: REF('Gone', 0) });
  await w.lib.merge(D, { keep: keep.id, merge: gone.id });
  assert.equal(w.lib.access(w.lib.row(keep.id), A), 'full', 'the merge shared the keeper with A');
  eraseMine(w.lib, A, 'subj-a');
  const raw = sqlOf(w.lib);
  const row = raw.exec('SELECT * FROM refs WHERE id = ?', keep.id).toArray()[0];
  assert.ok(!JSON.stringify(row).includes(A.email), 'the keeper no longer names A');
  assert.deepEqual(JSON.parse(row.state).sharedWith, []);
  assert.deepEqual(raw.exec('SELECT * FROM ref_people WHERE email = ?', A.email).toArray(), [], 'ref_people');
  assert.deepEqual(raw.exec('SELECT * FROM ref_tags WHERE value = ?', A.email).toArray(), [], 'the shared tag');
  assert.equal(w.lib.access(w.lib.row(keep.id), A), null, 'no access left for the erased identity');
});

// Invariant: an erasure hold is the DPO's to decide. Counterexample (seed 2, case 18, shrunk): A's story is published,
// A asks for erasure, the story is withdrawn and held for the DPO (erasure_pending_review), then a reviewer reinstates
// it: it went straight back to published, public again, with the DPO's hold still open.
test('a story held for the DPO after an erasure request cannot be reinstated', async () => {
  const w = newWorld();
  const id = await published(w, A, 'held');
  const out = eraseMine(w.lib, A, 'subj-a');
  assert.deepEqual(out.pendingReview.map(p => p.entity), [id]);
  assert.equal(w.lib.row(id).status, 'withdrawn');
  for (const who of [R, D]) {
    assert.throws(() => w.lib.reinstate(who, id), e => e.status === 409, `${who.role} reinstated a held story`);
  }
  assert.equal(w.lib.row(id).status, 'withdrawn');
  assert.throws(() => w.lib.get(USERS.X, id), e => e.status === 404, 'not public');
  // The DPO's retain keeps it withdrawn; it still cannot come back by reinstate.
  const hold = sqlOf(w.lib).exec("SELECT id FROM erasure_holds WHERE entity = ? AND status = 'pending_dpo'", id).toArray()[0];
  holdRoutes({ lib: w.lib, user: D, method: 'POST', parts: ['erasure-holds', hold.id, 'resolve'], body: { action: 'retain', note: 'Contract evidence.' } });
  assert.throws(() => w.lib.reinstate(R, id), e => e.status === 409);
  assert.equal(w.lib.row(id).status, 'withdrawn');
});

// Same invariant, the merge door: merging a held story into another (or another into it) copied the erased person's
// contribution and identity into a live story (consultant entry, members) and shared that story with them.
test('a story held for the DPO cannot be merged away or merged into', async () => {
  const w = newWorld();
  const held = await published(w, A, 'held');
  const other = await w.lib.upsert(B, { localId: 'other', reference: REF('Other', 1) });
  eraseMine(w.lib, A, 'subj-a');
  const before = sqlOf(w.lib).exec('SELECT id, revision, state, data, merged_into FROM refs ORDER BY id').toArray();
  await assert.rejects(w.lib.merge(R, { keep: other.id, merge: held }), e => e.status === 409);
  await assert.rejects(w.lib.merge(D, { keep: held, merge: other.id }), e => e.status === 409);
  assert.deepEqual(sqlOf(w.lib).exec('SELECT id, revision, state, data, merged_into FROM refs ORDER BY id').toArray(), before, 'nothing moved');
  assert.ok(!JSON.stringify(sqlOf(w.lib).exec('SELECT data, state, members FROM refs WHERE id = ?', other.id).toArray()).includes(A.email));
});

// Invariant: nobody approves a revision they wrote (independent review). The owner check existed, but the edge lets a
// reviewer or an admin edit any story of the tenant. Counterexample: MR is B's trusted manager AND holds the reviewer
// role; MR rewrites B's outcome claim (revision 2 is MR's), the review agent rates it ready, MR approves the manager lane,
// pre-sales approves: published, with MR's own text approved only by MR on the manager lane.
test('the author of the current revision cannot approve it on either lane', async () => {
  const w = newWorld();
  const id = (await w.lib.upsert(B, { localId: 'four-eyes', reference: REF('Four eyes', 0) })).id;
  const edited = REF('Four eyes', 1);
  edited.answers[3] = 'Triage time fell by 40 percent, measured on the operations dashboard.';
  assert.equal((await w.lib.upsert(MR, { id, reference: edited })).revision, 2);
  w.verdict = 'good';
  await w.lib.review(B, id);
  assert.equal(w.lib.row(id).status, 'awaiting_validation');
  const view = w.lib.get(MR, id);
  assert.equal(view.permissions.validate, false, 'the UI does not offer the author an approval');
  assert.equal(view.permissions.validateLane, '');
  assert.throws(() => w.lib.validate(MR, id, { lane: 'manager', decision: 'validate' }), e => e.status === 403, 'the author approved their own revision');
  assert.throws(() => w.lib.validate(MR, id, { lane: 'manager', decision: 'request_changes', note: 'Mine.' }), e => e.status === 403);
  assert.equal(w.lib.row(id).state.validation.managerDecision, 'pending');
  // Another trusted manager is independent of revision 2 and may approve it.
  assert.equal(w.lib.get(M, id).permissions.validateLane, 'manager');
  w.lib.validate(M, id, { lane: 'manager', decision: 'validate' });
  assert.equal(w.lib.validate(P, id, { lane: 'presales', decision: 'validate' }).status, 'published');
  // Once someone else writes the next revision, MR is independent of it again.
  await w.lib.upsert(B, { id, reference: REF('Four eyes', 2) });
  await w.lib.review(B, id);
  assert.equal(w.lib.validate(MR, id, { lane: 'manager', decision: 'validate' }).state.validation.managerDecision, 'approved');
});

// Invariant: a revision is built on the revision it replaces (no lost update). merge() reads the keeper, then awaits the
// content hash of the merged text; an edit of the keeper landing in that await became revision 2, and the merge then wrote
// revision 3 from revision 1's text: the owner's edit vanished from the current story with no conflict reported.
test('an edit of the keeper during a merge is not silently overwritten by the merge', async () => {
  const w = newWorld();
  const keep = await w.lib.upsert(A, { localId: 'keep', reference: REF('Keep', 0) });
  const gone = await w.lib.upsert(B, { localId: 'gone', reference: REF('Gone', 0) });
  const plan = w.lib.revisionPlan.bind(w.lib);
  let release, first = true;
  const gate = new Promise(r => { release = r; });
  w.lib.revisionPlan = async (u, b) => { const p = await plan(u, b); if (first) { first = false; await gate; } return p; };
  const merging = w.lib.merge(R, { keep: keep.id, merge: gone.id });
  await new Promise(r => setTimeout(r, 5));
  const edited = REF('Keep', 1);
  edited.answers[2] = 'The owner added this sentence while the merge was running.';
  assert.equal((await w.lib.upsert(A, { id: keep.id, reference: edited })).revision, 2);
  release();
  await assert.rejects(merging, e => e.status === 409, 'the merge must not write over a newer revision');
  const row = w.lib.row(keep.id);
  assert.equal(row.revision, 2);
  assert.ok(JSON.stringify(row.data).includes('while the merge was running'), "the owner's edit is the current text");
  assert.equal(w.lib.row(gone.id).merged_into, null, 'nothing of the merge was kept');
  w.lib.revisionPlan = plan;
  await w.lib.merge(R, { keep: keep.id, merge: gone.id });
  assert.ok(JSON.stringify(w.lib.row(keep.id).data).includes('while the merge was running'), 'a merge retried on the new revision keeps the edit');
});

// Invariant: an erasure leaves no derived copy of the content. index() reads the story, then awaits the embedding; an
// erasure landing in that await tombstoned the story (embedding NULL), and index() then wrote the pre-erasure embedding
// and a duplicates list back onto the tombstone. The same await let an old revision's embedding overwrite a newer one.
test('index() writes nothing for a story that was erased or revised while it waited for the embedding', async () => {
  for (const change of ['erase', 'revise']) {
    let release, gated = false;
    const gate = new Promise(r => { release = r; });
    const w = newWorld();
    w.lib.embed = async () => { if (gated) await gate; return [1, 2, 3, 4]; };
    const id = (await w.lib.upsert(A, { localId: 'draft', reference: REF('Draft', 0) })).id;
    await w.lib.upsert(B, { localId: 'twin', reference: REF('Draft', 0) }); // a near-duplicate, so index() has a flag to write
    gated = true;
    const indexing = w.lib.index(id);
    await new Promise(r => setTimeout(r, 5));
    if (change === 'erase') eraseMine(w.lib, A, 'subj-a');
    else await w.lib.upsert(A, { id, reference: REF('Draft', 2) });
    const before = sqlOf(w.lib).exec('SELECT embedding, state FROM refs WHERE id = ?', id).toArray()[0];
    release();
    await indexing;
    const after = sqlOf(w.lib).exec('SELECT embedding, state FROM refs WHERE id = ?', id).toArray()[0];
    assert.equal(after.embedding, null, `${change}: the stale embedding was written back`);
    assert.deepEqual(after, before, `${change}: index() changed the row after the ${change}`);
  }
});

// Invariant: an erasure hold is the DPO's to decide, and there is one pending hold per story. Counterexamples: (1) the person
// asks twice: a second pending hold for the same story; (2) the story was published by an admin bypass: the hold makes it
// withdrawn, and on the second request it no longer looked published or validated, so it was tombstoned on the spot while
// the first DPO hold still pointed at it.
test('a repeated erasure request keeps a held story held, with one pending hold', async () => {
  const w = newWorld();
  const laned = await published(w, A, 'laned');
  const bypassed = await ready(w, A, 'bypassed');
  assert.equal((await w.lib.adminPublish(D, bypassed, {})).status, 'published');
  eraseMine(w.lib, A, 'subj-a');
  const out = eraseMine(w.lib, A, 'subj-a');
  assert.deepEqual(out.pendingReview.map(p => p.entity).sort(), [laned, bypassed].sort(), 'both still reported as pending for the DPO');
  for (const id of [laned, bypassed]) {
    const row = w.lib.row(id);
    assert.equal(row.merged_into, null, 'not tombstoned behind the DPO');
    assert.equal(row.status, 'withdrawn');
    assert.ok(row.state.erasure_pending_review);
    assert.equal(sqlOf(w.lib).exec("SELECT COUNT(*) AS n FROM erasure_holds WHERE entity = ? AND status = 'pending_dpo'", id).toArray()[0].n, 1, 'one pending hold per story');
  }
  // After the DPO retains it, a new request asks the DPO again (one new pending hold), and still erases nothing.
  const hold = sqlOf(w.lib).exec("SELECT id FROM erasure_holds WHERE entity = ? AND status = 'pending_dpo'", laned).toArray()[0];
  holdRoutes({ lib: w.lib, user: D, method: 'POST', parts: ['erasure-holds', hold.id, 'resolve'], body: { action: 'retain', note: 'Contract evidence.' } });
  eraseMine(w.lib, A, 'subj-a');
  assert.equal(sqlOf(w.lib).exec("SELECT COUNT(*) AS n FROM erasure_holds WHERE entity = ? AND status = 'pending_dpo'", laned).toArray()[0].n, 1);
  assert.equal(w.lib.row(laned).merged_into, null);
});

// Invariant (X1 in subject-rights.js): a story that was EVER validated is held for the DPO, not silently deleted.
// validate() logged one 'validated' action before the two lanes (300416e); it now logs 'manager approved' and 'presales
// approved', so the audit check never matched again. Counterexample: B's story is validated by both lanes (published),
// B edits it (validation back to pending, in_review), B asks for erasure: the published story was tombstoned at once.
test('a story that was validated and then edited is still held for the DPO on erasure', async () => {
  const w = newWorld();
  const id = await published(w, B, 'shared');
  await w.lib.upsert(B, { id, reference: REF('Story shared', 1) });
  assert.equal(w.lib.row(id).status, 'in_review');
  const out = eraseMine(w.lib, B, 'subj-b');
  assert.deepEqual(out.pendingReview.map(p => [p.entity, p.reason]), [[id, 'published_reference']]);
  assert.equal(w.lib.row(id).merged_into, null);
  // One lane approval is not validation: that draft is erased at once, as before.
  const w2 = newWorld();
  const draft = await ready(w2, B, 'one-lane');
  w2.lib.validate(M, draft, { lane: 'manager', decision: 'validate' });
  await w2.lib.upsert(B, { id: draft, reference: REF('Story one-lane', 1) });
  assert.deepEqual(eraseMine(w2.lib, B, 'subj-b').pendingReview, []);
  assert.equal(sqlOf(w2.lib).exec('SELECT merged_into FROM refs WHERE id = ?', draft).toArray()[0].merged_into, 'erased');
  // Both lanes approved, but on two different revisions: never validated, erased at once.
  const w3 = newWorld();
  const split = await ready(w3, B, 'split');
  w3.lib.validate(M, split, { lane: 'manager', decision: 'validate' });
  await w3.lib.upsert(B, { id: split, reference: REF('Story split', 1) });
  w3.verdict = 'good'; await w3.lib.review(B, split);
  w3.lib.validate(P, split, { lane: 'presales', decision: 'validate' });
  assert.equal(w3.lib.row(split).status, 'awaiting_validation');
  await w3.lib.upsert(B, { id: split, reference: REF('Story split', 2) });
  assert.deepEqual(eraseMine(w3.lib, B, 'subj-b').pendingReview, []);
});

// Same invariant, the index door. Erasure finds the stories that name the person through ref_people, and reindex() dropped
// the ref_people rows of a merged-away story. Counterexample (seed 11, case 5, shrunk): A's story is merged into B's (B's
// story now lists A and is shared with A), B's story is merged into a third one, A asks for erasure: B's merged-away story
// and its revisions still named A. Without the index (the pre-ATL-106 scan) the same erasure did find it.
test('an erasure reaches a story that names the person after it was merged away', async () => {
  for (const indexed of [true, false]) {
    const w = newWorld();
    const third = await w.lib.upsert(R, { localId: 'third', reference: REF('Third', 0) });
    const bs = await w.lib.upsert(B, { localId: 'b', reference: REF('Bee', 0) });
    const as = await w.lib.upsert(A, { localId: 'a', reference: REF('Ay', 0) });
    await w.lib.merge(D, { keep: bs.id, merge: as.id });
    await w.lib.merge(D, { keep: third.id, merge: bs.id });
    if (!indexed) w.lib.housekeeping('ref-index', () => w.lib.exec('INSERT OR REPLACE INTO ref_index_state (name, value) VALUES (?, ?)', 'people', '0'));
    assert.equal(w.lib.peopleReady(), indexed);
    eraseMine(w.lib, A, 'subj-a');
    const raw = sqlOf(w.lib);
    for (const id of [third.id, bs.id]) {
      const row = raw.exec('SELECT data, state, members, manager_email, updated_by FROM refs WHERE id = ?', id).toArray()[0];
      assert.ok(!JSON.stringify(row).includes(A.email), `${indexed ? 'indexed' : 'scan'}: story ${id === bs.id ? 'merged away' : 'keeper'} still names A`);
      assert.ok(!JSON.stringify(raw.exec('SELECT data, author FROM revisions WHERE id = ?', id).toArray()).includes(A.email), 'its revisions still name A');
    }
  }
});

// Invariant: a story held for the DPO is withdrawn from processing (subject-rights.js header) until the DPO decides. Counterexample:
// A's published story is held after A's erasure request; a reviewer then edits it (a new revision of the erased person's
// story), rates it (its text goes to the review agent) and asks for client slides (its text goes to the slide model).
test('a story held for the DPO is frozen: no edit, no rating, no slides', async () => {
  const w = newWorld();
  const id = await published(w, A, 'frozen');
  eraseMine(w.lib, A, 'subj-a');
  const before = sqlOf(w.lib).exec('SELECT * FROM refs WHERE id = ?', id).toArray();
  w.modelInputs.length = 0;
  let rated = 0;
  const complete = w.lib.complete;
  w.lib.complete = async m => { rated++; return complete(m); };
  for (const who of [R, D, A]) await assert.rejects(w.lib.upsert(who, { id, reference: REF('Story frozen', 2) }), e => e.status === 409, `${who.role} edited a held story`);
  await assert.rejects(w.lib.upsert(A, { localId: 'frozen', reference: REF('Story frozen', 2) }), e => e.status === 409, 'the localId path edits it too');
  for (const who of [R, D]) await assert.rejects(w.lib.review(who, id), e => e.status === 409, `${who.role} rated a held story`);
  await assert.rejects(w.lib.slides(R, id, { context: 'A pitch to an insurer.' }), e => e.status === 409);
  assert.equal(rated, 0, 'no model saw the held story');
  assert.deepEqual(sqlOf(w.lib).exec('SELECT * FROM refs WHERE id = ?', id).toArray(), before, 'the held story did not change');
  assert.equal(w.lib.get(D, id).state.withdrawn, true, 'the DPO and admins can still read it');
});
