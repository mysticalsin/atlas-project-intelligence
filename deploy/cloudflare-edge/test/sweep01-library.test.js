// Sweep 01 library findings M3, F1, F5, F6, F7, ported from PR #34 (cursor) onto current code.
// Synthetic data only. Not skipped, not expected failures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library } from './hold.js';
import { memorySql } from './sqlite.js';
import { libraryRoutes } from '../src/library-routes.js';
import { impact as serverImpact } from '../src/classify.js';

const lib = () => new Library(memorySql(), { now: () => '2026-11-21T00:00:00.000Z' });
const fresh = lib;
const freshSql = sql => new Library(sql, { now: () => '2026-11-21T00:00:00.000Z' });

function post(lib, email, body) {
  return libraryRoutes(new Request('https://atlas.example.test/api/library', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-atlas-user': email, 'x-atlas-email': email },
    body: JSON.stringify(body),
  }), lib, { env: {} });
}

test('M3 a shorter contribution that sits inside the kept answer is still attributed', async () => {
  const store = lib();
  const reviewer = { email: 'rev@example.test', mail: 'rev@example.test', role: 'reviewer' };
  const kept = 'I designed and built the routing model and ran the pilot with two teams.';
  const retired = 'I designed and built the routing model';
  const answers = line => ['', line, '', '', '', ''];
  const keeper = await store.upsert(
    { email: 'kim@example.test', mail: 'kim@example.test', role: 'user' },
    { localId: 'kept-story', reference: { title: 'Kept story', answers: answers(kept) } },
  );
  const gone = await store.upsert(
    { email: 'ada@example.test', mail: 'ada@example.test', role: 'user' },
    { localId: 'retired-story', reference: { title: 'Retired story', answers: answers(retired) } },
  );
  await store.merge(reviewer, { keep: keeper.id, merge: gone.id });
  const text = store.row(keeper.id).data.answers[1];
  assert.match(text, /Contribution by another consultant:/);
  assert.match(text, /I designed and built the routing model/);
});

test('F1 a second save with no local id is a conflict or a distinct row, never an untyped 500', async () => {
  const lib = fresh();
  const first = await post(lib, 'empty-local@example.test', { reference: { title: 'First empty local id' } });
  const second = await post(lib, 'empty-local@example.test', { reference: { title: 'Second empty local id' } });
  assert.equal(first.status, 201);
  const body = await second.json();
  assert.notEqual(second.status, 500);
  assert.ok(second.status === 409 || (second.status === 201 && body.id && body.id !== (await first.clone().json()).id));
});
test('F5 an import reports every row, including those past five hundred', async () => {
  const lib = fresh();
  const admin = { email: 'admin@example.test', mail: 'admin@example.test', role: 'admin' };
  const references = Array.from({ length: 501 }, (_, index) => ({
    externalId: 'row-' + index,
    reference: { title: 'Imported ' + index },
  }));
  const out = await lib.importAll(admin, { references });
  assert.equal(out.created + out.unchanged + out.rejected.length, 501);
});

test('F6 a locked library write is unavailable, and a later write still works', async () => {
  const sql = memorySql();
  let locked = false;
  const exec = sql.exec;
  sql.exec = (query, ...params) => {
    if (locked && /insert into refs/i.test(String(query))) {
      const error = new Error('database is locked');
      error.code = 'ERR_SQLITE_ERROR';
      throw error;
    }
    return exec(query, ...params);
  };
  const lib = freshSql(sql);
  locked = true;
  const blocked = await post(lib, 'busy@example.test', { reference: { title: 'Locked story' } });
  assert.equal(blocked.status, 503);
  locked = false;
  const later = await post(lib, 'busy@example.test', { reference: { title: 'After the lock' } });
  assert.equal(later.status, 201);
});
test('F7 a review whose model call never returns stops on a deadline', async () => {
  const lib = fresh();
  const user = { email: 'ada@example.test', mail: 'ada@example.test', role: 'user' };
  const saved = await lib.upsert(user, {
    localId: 'hang',
    reference: { title: 'Hung review', answers: ['I rebuilt the intake queue for the service desk.'] },
  });
  lib.complete = () => new Promise(() => {});
  const pending = lib.review(user, saved.id);
  const outcome = await Promise.race([
    pending.then(() => 'settled', () => 'rejected'),
    new Promise(resolve => setTimeout(() => resolve('still-running'), 2500)),
  ]);
  assert.notEqual(outcome, 'still-running');
});

const user = { email: 'ada@example.test', mail: 'ada@example.test', role: 'user' };

test('HAM-02 a client-supplied library impact is ignored and the server score is stored', async () => {
  const store = new Library(memorySql(), { now: () => '2026-11-21T00:00:00.000Z' });
  const scores = {
    business_impact: { score: 2 },
    evidence: { score: 2 },
    reusability: { score: 2 },
    differentiation: { score: 2 },
    showcase: { score: 2 },
  };
  const saved = await store.upsert(user, {
    localId: 'impact',
    reference: {
      title: 'Impact story',
      jev: { primary: { key: 'data_ai', label: 'Data & AI' }, also: [], scores, impact: 99 },
    },
  });
  const expected = serverImpact(scores);
  const stored = store.row(saved.id).data.jev.impact;
  assert.equal(stored, expected);
  assert.equal(saved.impact, expected);
});

test('HAM-02 scores of zero and four are the ends of the scale, and a client impact without scores is dropped', async () => {
  const store = fresh();
  const pack = score => Object.fromEntries(['business_impact', 'evidence', 'reusability', 'differentiation', 'showcase'].map(key => [key, { score }]));
  const ends = { 0: 0, 4: 100, 2: 50 };
  for (const [score, expected] of Object.entries(ends)) {
    const saved = await store.upsert(user, {
      localId: 'scale-' + score,
      reference: { title: 'Scale ' + score, jev: { primary: { key: 'data_ai', label: 'Data & AI' }, also: [], scores: pack(Number(score)), impact: 99 } },
    });
    assert.equal(store.row(saved.id).data.jev.impact, expected);
    assert.equal(saved.impact, expected);
  }
  const declared = await store.upsert(user, {
    localId: 'declared',
    reference: { title: 'Declared impact', jev: { primary: { key: 'data_ai', label: 'Data & AI' }, also: [], impact: 70 } },
  });
  assert.equal(store.row(declared.id).data.jev.impact, null);
  assert.notEqual(declared.impact, 70);
  const claimed = await store.upsert(user, {
    localId: 'claimed-100',
    reference: { title: 'Claimed perfect impact', jev: { primary: { key: 'data_ai', label: 'Data & AI' }, also: [], impact: 100 } },
  });
  assert.notEqual(store.row(claimed.id).data.jev.impact, 100);
  assert.notEqual(claimed.impact, 100);
  assert.equal(store.row(claimed.id).data.jev.scores, undefined);
});

test('HAM-02 scores outside 0 to 4 are clamped, and a non-finite score stores no impact', async () => {
  const store = fresh();
  const keys = ['business_impact', 'evidence', 'reusability', 'differentiation', 'showcase'];
  const pack = score => Object.fromEntries(keys.map(key => [key, { score }]));
  const save = async (name, score) => store.upsert(user, {
    localId: 'bound-' + name,
    reference: { title: 'Bound ' + name, jev: { primary: { key: 'data_ai', label: 'Data & AI' }, also: [], scores: pack(score), impact: 99 } },
  });
  const expectImpact = async (name, score, expected, uncapped) => {
    const saved = await save(name, score);
    const stored = store.row(saved.id).data.jev.impact;
    assert.equal(stored, expected);
    assert.equal(saved.impact, expected);
    if (uncapped !== undefined) assert.notEqual(stored, uncapped);
  };
  await expectImpact('max-1', 3, 75);
  await expectImpact('max', 4, 100);
  await expectImpact('max-plus', 5, 100, 125);
  await expectImpact('49', 49, 100, 1225);
  await expectImpact('50', 50, 100, 1250);
  await expectImpact('51', 51, 100, 1275);
  await expectImpact('wide', 2 ** 31, 100);
  const nan = await save('nan', Number.NaN);
  assert.equal(store.row(nan.id).data.jev.impact, null);
  const infinite = await save('infinity', Number.POSITIVE_INFINITY);
  assert.equal(store.row(infinite.id).data.jev.impact, null);
});


test('Cursor #34 a re-sync whose jev has no scores keeps the stored scores and impact; a client impact alone is ignored', async () => {
  const store = fresh();
  const keys = ['business_impact', 'evidence', 'reusability', 'differentiation', 'showcase'];
  const scores = Object.fromEntries(keys.map(key => [key, { score: 3 }]));
  const jev = { primary: { key: 'data_ai', label: 'Data & AI' }, also: [] };
  const saved = await store.upsert(user, { localId: 'resync', reference: { title: 'Resync', jev: { ...jev, scores } } });
  assert.equal(store.row(saved.id).data.jev.impact, 75);
  await store.upsert(user, { localId: 'resync', reference: { title: 'Resync', jev: { ...jev, impact: 99 } } });
  const after = store.row(saved.id).data.jev;
  assert.equal(after.impact, 75);
  assert.deepEqual(after.scores, scores);
  const bare = await store.upsert(user, { localId: 'bare', reference: { title: 'Bare', jev: { ...jev, impact: 99 } } });
  assert.equal(store.row(bare.id).data.jev.impact, null);
});
