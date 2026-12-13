// Sweep 01 small-logic findings M2, M4, L1-L4, ported from PR #32 (cursor) onto current code.
// Synthetic data only. Not skipped, not expected failures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { publicationTransition, initialPublication } from '../src/publication.js';
import { email } from '../src/util.js';
import { Session } from '../src/session.js';
import { FILLERS, unfinished } from '../src/languages.js';
import { transition, initialBreaker, blocked } from '../src/breaker.js';
import * as features from '../src/features.js';
import * as bids from '../src/bids.js';
import { Library, sqlOf } from './hold.js';
import { memorySql } from './sqlite.js';

const lib = () => new Library(memorySql(), { now: () => '2026-11-21T00:00:00.000Z' });

test('M2 a later approval keeps an earlier change-request note', () => {
  const asked = publicationTransition(initialPublication(), {
    type: 'decided', lane: 'manager', decision: 'changes_requested',
    note: 'Name the dashboard and the period.', by: 'manager@example.test', at: '2026-11-21T00:00:00.000Z',
  });
  assert.equal(asked.ok, true);
  const approved = publicationTransition(asked.state, {
    type: 'decided', lane: 'presales', decision: 'approved', note: '',
    by: 'presales@example.test', at: '2026-11-21T00:01:00.000Z',
  });
  assert.equal(approved.ok, true);
  assert.match(JSON.stringify(approved.state), /Name the dashboard and the period/);
});


test('M4 a gap answer cannot name a reference the assignee cannot open in full', async () => {
  const store = lib();
  const owner = { email: 'olivia@example.test', mail: 'olivia@example.test', role: 'user' };
  const alex = { email: 'alex@example.test', mail: 'alex@example.test', role: 'user' };
  const kim = { email: 'kim@example.test', mail: 'kim@example.test', role: 'user' };
  const published = await store.upsert(alex, { localId: 'alex-story', reference: { title: 'Claims triage', consultant: { name: 'Alex', role: 'Lead' } } });
  sqlOf(store).exec("UPDATE refs SET status = 'published' WHERE id = ?", published.id);
  const hidden = await store.upsert(kim, { localId: 'kim-story', reference: { title: 'Hidden story', consultant: { name: 'Kim', role: 'Lead' } } });
  bids.ensure(store);
  const clock = '2026-11-21T00:00:00.000Z';
  sqlOf(store).exec(`INSERT INTO bids (id, owner, owner_mail, title, alias, prospects, brief, pseudo, requirements, customer, req_method, status, outcome, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    'b1', owner.email, owner.email, 'Synthetic bid', 'Alias', '[]', 'Brief', '{}',
    JSON.stringify([{ id: 'R1', text: 'A proof point', kind: 'capability', must: true }]),
    '{}', 'manual', 'open', 'pending', clock, clock);
  const call = async (method, path, user, body = {}) => {
    const url = new URL('https://atlas.example.test/api/library/' + path);
    const parts = url.pathname.replace(/^\/api\/library\/?/, '').split('/').filter(Boolean);
    const ctx = { request: new Request(url, { method }), url, method, parts, body, user, lib: store, env: {}, waitUntil: p => p };
    try {
      const r = await features.featureRoutes(ctx, (word, env) => features.readyGate(word, env, () => true));
      return { status: r.status || 200, body: r.body };
    } catch (e) {
      if (!e.status) throw e;
      return { status: e.status, body: { error: e.message } };
    }
  };
  const created = await call('POST', 'gaps', owner, { bidId: 'b1', requirementIds: ['R1'], assignee: { refId: published.id, person: 0 } });
  assert.equal(created.status, 201, created.body?.error || 'gap created');
  const before = sqlOf(store).exec('SELECT reference_id, status FROM gap_requests WHERE id = ?', created.body.id).toArray()[0];
  const answered = await call('POST', `gaps/${created.body.id}/answer`, alex, {
    results: [{ askId: 'G1', status: 'answered_unverified', quotes: ['A quote.'] }],
    referenceId: hidden.id,
  });
  const after = sqlOf(store).exec('SELECT reference_id, status FROM gap_requests WHERE id = ?', created.body.id).toArray()[0];
  assert.equal(answered.status, 403);
  assert.equal(after.status, 'open');
  assert.equal(after.reference_id, before.reference_id);
});

test('L1 two long addresses that differ after 200 characters stay distinct', () => {
  const local = 'a'.repeat(64);
  const host = 'b'.repeat(130);
  const first = `${local}@${host}.example.com`;
  const second = `${local}@${host}.example.org`;
  assert.ok(first.length > 200 && first.length <= 254);
  assert.ok(second.length > 200 && second.length <= 254);
  const storedFirst = email(first);
  const storedSecond = email(second);
  if (storedFirst === '' && storedSecond === '') return;
  assert.equal(storedFirst, first);
  assert.equal(storedSecond, second);
});

test('L2 acknowledgements rotate through the whole English list', () => {
  const session = Object.create(Session.prototype);
  session.admin = false;
  session.timeUp = false;
  session.fillerTurn = -2;
  session.lastFiller = -1;
  session.spoken = () => 'en';
  session.fillers = { enabled: true, words: FILLERS };
  session.timing = { fillerWords: 4 };
  const text = 'one two three four five six seven eight nine ten eleven twelve thirteen';
  const heard = [];
  for (let turn = 1; turn <= 8; turn++) {
    session.turns = turn;
    const filler = session.pickFiller(text);
    if (filler) heard.push(filler);
  }
  assert.deepEqual(heard, ['Okay.', 'Right.', 'I see.', 'Yeah.']);
});

// L3 greetings, welcome-backs and fillers for ru/hi/ja are not ported: they would change the frozen
// version 0 interaction config (personality-skills.test.js, interaction.test.js) and need a native-speaker review.
test('L3 an unfinished check in Japanese does not use the English trailing-word list', () => {
  assert.equal(unfinished('プロジェクトの範囲 and', 'ja'), false);
});

test('L4 a failure that opens the breaker records a finite quiet period', () => {
  let state = initialBreaker();
  state = transition(state, { type: 'fail', now: 0 }).state;
  state = transition(state, { type: 'fail', now: 0 }).state;
  // Cursor #32: a failure with no real clock is refused rather than opened with an until that is not an epoch time.
  assert.equal(transition(state, { type: 'fail' }).ok, false);
  const opened = transition(state, { type: 'fail', now: 500 });
  assert.equal(opened.ok, true);
  assert.equal(opened.state.phase, 'open');
  assert.equal(Number.isFinite(opened.state.until), true);
  assert.equal(blocked(opened.state, null, 1000), 'circuit_open');
});

