// Swarm library hunt, round 2: the time-of-check gaps the independent verifier found. Each guard ran before an await, so an
// erasure (a DPO hold or an in-place scrub) landing during that await was not seen, and the write that followed undid it.
// Each test gates the await, runs eraseMine inside it, then releases. Every one failed on 628863a.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sqlOf } from './hold.js';
import { eraseMine } from '../src/subject-rights.js';
import { REVIEW_POLICY } from '../src/review.js';
import { USERS, REF, newWorld } from './swarm-library-harness.js';

const { A, B, M, MR, P, R } = USERS;
const tick = () => new Promise(r => setTimeout(r, 5));
function gated() { let open; const gate = new Promise(r => { open = r; }); return { gate, open }; }
async function published(w, owner, localId, reference = REF('Story ' + localId, 0)) {
  const id = (await w.lib.upsert(owner, { localId, reference })).id;
  w.verdict = 'good';
  await w.lib.review(owner, id);
  w.lib.validate(owner === B ? MR : M, id, { lane: 'manager', decision: 'validate' });
  assert.equal(w.lib.validate(P, id, { lane: 'presales', decision: 'validate' }).status, 'published');
  return id;
}
const naming = (title, v, who) => { const r = REF(title, v); r.details.consultants = [{ name: 'Ada', email: who.email, role: 'Analyst' }]; return r; };
// Holds the first revisionPlan of a merge (the content-hash await) until open() is called.
function holdMergePlan(w) {
  const plan = w.lib.revisionPlan.bind(w.lib), g = gated();
  let first = true;
  w.lib.revisionPlan = async (u, b) => { const p = await plan(u, b); if (first) { first = false; await g.gate; } return p; };
  return { ...g, restore: () => { w.lib.revisionPlan = plan; } };
}
const rowOf = (w, id) => sqlOf(w.lib).exec('SELECT * FROM refs WHERE id = ?', id).toArray()[0];
const auditCount = (w, id, action) => sqlOf(w.lib).exec('SELECT COUNT(*) AS n FROM audit WHERE id = ? AND action = ?', id, action).toArray()[0].n;
function spyVectors(w) {
  const calls = [], touch = w.lib.touchVector.bind(w.lib);
  w.lib.touchVector = (id, op = 'upsert') => { calls.push([id, op]); return touch(id, op); };
  return calls;
}

// F2 (verdict fix-wrong). Counterexample: A's story is validated by both lanes and then withdrawn by A. R merges it into B's
// story; A's erasure holds it during the hash await; the merge still committed, the keeper named A and access(keeper, A) = 'full'.
test('a hold that lands while a merge awaits its hash stops the merge', async () => {
  const w = newWorld();
  const held = await published(w, A, 'held');
  w.lib.withdraw(A, held, { note: 'moving on' });
  const keep = (await w.lib.upsert(B, { localId: 'keep', reference: REF('Keep', 1) })).id;
  const g = holdMergePlan(w);
  const merging = w.lib.merge(R, { keep, merge: held });
  await tick();
  assert.deepEqual(eraseMine(w.lib, A, 'subj-a').pendingReview.map(p => p.entity), [held]);
  g.open();
  await assert.rejects(merging, e => e.status === 409, 'the merge committed over a DPO hold');
  assert.equal(w.lib.row(held).merged_into, null, 'the held story was not merged away');
  assert.ok(!JSON.stringify(rowOf(w, keep)).includes(A.email), 'the keeper names the erased person');
  assert.ok(!JSON.stringify(sqlOf(w.lib).exec('SELECT data, author FROM revisions WHERE id = ?', keep).toArray()).includes(A.email));
  assert.equal(w.lib.access(w.lib.row(keep), A), null, 'the erased person got access to the keeper');
});

// Invariant 2 and 3. Counterexample: keeper K (owner B) lists A; R starts merge(K, G); A's erasure scrubs K in place (same
// revision number) during the hash await; the merge then wrote revision n+1 from the pre-erasure text, so K named A again.
// The same happens when the merged-away story G is the one that lists A.
test('a scrub that lands while a merge awaits its hash is not written over', async () => {
  for (const named of ['keeper', 'merged']) {
    const w = newWorld();
    const keep = (await w.lib.upsert(B, { localId: 'keep', reference: named === 'keeper' ? naming('Keep', 0, A) : REF('Keep', 0) })).id;
    const gone = (await w.lib.upsert(MR, { localId: 'gone', reference: named === 'merged' ? naming('Gone', 1, A) : REF('Gone', 1) })).id;
    const g = holdMergePlan(w);
    const merging = w.lib.merge(R, { keep, merge: gone });
    await tick();
    eraseMine(w.lib, A, 'subj-a');
    g.open();
    await assert.rejects(merging, e => e.status === 409, `${named}: the merge wrote pre-erasure text over the scrub`);
    for (const id of [keep, gone]) {
      assert.ok(!JSON.stringify(rowOf(w, id)).includes(A.email), `${named}: story ${id} names A after the erasure`);
      assert.ok(!JSON.stringify(sqlOf(w.lib).exec('SELECT data FROM revisions WHERE id = ?', id).toArray()).includes(A.email), `${named}: a revision names A`);
    }
    // Retried on the scrubbed rows, the merge goes through and still names nobody erased.
    g.restore();
    await w.lib.merge(R, { keep, merge: gone });
    assert.equal(w.lib.row(gone).merged_into, keep);
    assert.ok(!JSON.stringify(rowOf(w, keep)).includes(A.email), `${named}: the retried merge names A`);
  }
});

// Invariant 1. Counterexample: a rating in flight when the hold lands was stored on the held story (state.quality and a
// 'reviewed' audit row) and called touchVector upsert, re-queuing a story the hold had just deleted from Vectorize.
test('a rating in flight when a DPO hold lands is not stored on the held story', async () => {
  const w = newWorld();
  const id = await published(w, A, 'rated');
  const g = gated(), complete = w.lib.complete;
  let waiting = false;
  w.lib.complete = async m => { if (m[0]?.content === REVIEW_POLICY) { waiting = true; await g.gate; } return complete(m); };
  const rating = w.lib.review(R, id);
  await tick();
  assert.ok(waiting, 'the rating is waiting on the review agent');
  eraseMine(w.lib, A, 'subj-a');
  const before = rowOf(w, id), reviewed = auditCount(w, id, 'reviewed'), vectors = spyVectors(w);
  g.open();
  await rating.catch(() => {});
  assert.deepEqual(rowOf(w, id), before, 'the held story changed after the hold');
  assert.equal(auditCount(w, id, 'reviewed'), reviewed, "a 'reviewed' row was written on the held story");
  assert.deepEqual(vectors.filter(([v, op]) => v === id && op === 'upsert'), [], 'the held story was queued for Vectorize again');
});

// Invariant 4. Counterexample: index() awaits the embedding, A's erasure holds the story (same revision and data), then
// index() wrote the embedding, the duplicate flags (on the story and its twin) and touchVector(id, 'upsert'), undoing the hold.
test('index() writes nothing for a story that a DPO hold reached while it waited for the embedding', async () => {
  const w = newWorld();
  const id = await published(w, A, 'twin');
  const twin = (await w.lib.upsert(B, { localId: 'twin', reference: REF('Story twin', 0) })).id; // a near-duplicate: index() has flags to write
  const g = gated();
  w.lib.embed = async () => { await g.gate; return [1, 2, 3, 4]; };
  const indexing = w.lib.index(id);
  await tick();
  eraseMine(w.lib, A, 'subj-a');
  assert.ok(w.lib.row(id).state.erasure_pending_review, 'held');
  const before = [rowOf(w, id), rowOf(w, twin)], vectors = spyVectors(w);
  g.open();
  await indexing;
  assert.deepEqual([rowOf(w, id), rowOf(w, twin)], before, 'index() changed the held story or its twin');
  assert.deepEqual(vectors.filter(([v, op]) => v === id && op === 'upsert'), [], 'the held story was queued for Vectorize again');
});

// Same invariant, the slides door: the hold check ran before the slide model's await, and the slides built from the held
// story were returned and logged after the hold.
test('slides started before a DPO hold are not returned after it', async () => {
  const w = newWorld();
  const id = await published(w, A, 'slides');
  const complete = w.lib.complete, h = gated();
  const deck = JSON.stringify({ title: 'Routing for a slow queue', subtitle: 'Insurance', summary: 'A routing model cut triage time.', sections: [{ heading: 'Result', bullets: [{ text: 'Triage time fell.', kind: 'fact', source: 'details' }] }] });
  w.lib.complete = async m => (m[0]?.content === REVIEW_POLICY ? complete(m) : deck);
  assert.ok((await w.lib.slides(R, id, { context: 'A pitch to an insurer.' })).title, 'the slide writer answers before any hold');
  assert.equal(auditCount(w, id, 'slides generated'), 1);
  w.lib.complete = async m => { if (m[0]?.content === REVIEW_POLICY) return complete(m); await h.gate; return deck; };
  const slides = w.lib.slides(R, id, { context: 'A pitch to an insurer.' });
  await tick();
  eraseMine(w.lib, A, 'subj-a');
  h.open();
  await assert.rejects(slides, e => e.status === 409, 'slides of a held story were returned');
  assert.equal(auditCount(w, id, 'slides generated'), 1, 'no second slides row after the hold');
});

// F5 backfill. A database indexed before 628863a has people = '1' but no ref_people rows for a story that was merged away
// (reindex dropped them). Erasure trusted the index and missed that story. Such a database now reads the stories the old
// way until the 'ref-people' job has run again over every story, merged-away ones included.
test('an older ref_people index without merged-away stories is rebuilt before erasure trusts it', async () => {
  const w = newWorld();
  const third = (await w.lib.upsert(R, { localId: 'third', reference: REF('Third', 0) })).id;
  const bs = (await w.lib.upsert(B, { localId: 'b', reference: REF('Bee', 0) })).id;
  const as = (await w.lib.upsert(A, { localId: 'a', reference: REF('Ay', 0) })).id;
  await w.lib.merge(R, { keep: bs, merge: as });
  await w.lib.merge(R, { keep: third, merge: bs });
  // The state an older database is in: the merged-away story has no ref_people rows and the flag says '1'.
  w.lib.housekeeping('ref-index', () => {
    w.lib.exec('DELETE FROM ref_people WHERE id = ?', bs);
    w.lib.exec('INSERT OR REPLACE INTO ref_index_state (name, value) VALUES (?, ?)', 'people', '1');
  });
  assert.equal(w.lib.peopleReady(), false, 'an index built before merged-away stories were kept is not trusted');
  let slices = 0;
  while (!w.lib.backfillPeople(2).complete && slices < 50) slices++;
  assert.equal(w.lib.peopleReady(), true);
  assert.ok(sqlOf(w.lib).exec('SELECT 1 FROM ref_people WHERE id = ? AND email = ?', bs, A.email).toArray().length, 'the backfill indexed the merged-away story');
  eraseMine(w.lib, A, 'subj-a');
  assert.ok(!JSON.stringify(rowOf(w, bs)).includes(A.email), 'the merged-away story still names A');
});
