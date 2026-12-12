// Swarm rats: bid matching on the JEV path (bids.js rankRun with customer-jev.js). A rat story with undated evidence is classed
// 'review-first' by jev.py's rule before its fit is looked at, so on main it escaped the poor-fit filter: a story JEV scored as no
// problem fit was shown as proof and turned an honest "no strong match" into a "partial" verdict. Seeded matches with random JEV
// answers check that every shown result has at least a partial problem fit and transferability. Counterexamples:
// test/fixtures/swarm-seeds/rats/bids-*.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import * as bids from '../src/bids.js';
import { Library } from './hold.js';
import { memorySql } from './sqlite.js';
import { fakeModel } from '../dev/fake-model.mjs';
import { forAll } from './prop.js';

const SEEDS = new URL('./fixtures/swarm-seeds/rats/', import.meta.url);
const LEE = { email: 'lee@mantu.com', role: 'user' }, OWNER = { email: 'alex@mantu.com', role: 'user' };
const BRIEF = 'Acme Prospect, a regional insurer, needs to fix claims triage before its renewal.\nThe supplier must have proven experience in the insurance sector.\n'
  + 'We need a reference showing claims routing that cut triage time.\nThe Head of claims owns the budget within a twelve month deadline.\nThe goal is faster payouts with a measurable queue.';
const NEW_BID = { title: 'Acme Prospect claims renewal 2026', alias: 'Blue Heron', prospectNames: ['Acme Prospect'], briefText: BRIEF };
const EMBED = async t => [/claims|triage|routing|payout/i.test(t) ? 1 : 0, /retail|loyalty|store/i.test(t) ? 1 : 0, 0.05];
const ref = (title, client, answers, sources = []) => ({ title, stage: 'Production', sector: 'Insurance', consultant: { name: 'Lee Chen', role: 'Data engineer' },
  client: { name: client, location: 'Lyon', contact: '' },
  details: { projectId: '', country: 'France', consultants: [], technologies: ['Python'], deliverables: [], serviceLines: ['Data & AI'], teamRoles: [], links: [] },
  answers: [...answers, '', '', '', '', '', ''].slice(0, 6), sources, report: null, validation: { manager: { name: '', email: '' }, managerStaff: true } });
async function publish(l, data) {
  const s = await l.upsert(LEE, { localId: data.title, reference: data }), row = l.row(s.id);
  l.setState(row, { ...row.state, quality: { status: 'ready', score: 90 }, validation: { status: 'validated', managerDecision: 'approved', presalesDecision: 'approved', by: 'test', at: '', note: '' } }, 'test', 'validated', '');
  await l.index(s.id);
  return s.id;
}
// jevFor(title) -> four dimension scores; every answer is internally consistent (score = expected value of its distribution).
async function world(jevFor) {
  const fake = fakeModel(); let t = 0;
  const l = new Library(memorySql(), { now: () => new Date(Date.UTC(2026, 8, 29, 8, 0, 0) + 3e5 * t++).toISOString(), complete: async m => fake.complete(m), embed: EMBED,
    services: { fetch: async (url, init) => {
      const title = JSON.parse(init.body).state.eligible_story.title, s = jevFor(title);
      const answer = (x, c) => { const lo = Math.floor(x), hi = Math.min(4, lo + 1), w = x - lo, p = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0 }; p[lo] += 1 - w; if (hi !== lo) p[hi] += w; return { type: 'score', score: x, confidence: c, probabilities: p }; };
      return new Response(JSON.stringify({ answers: Object.fromEntries(['problem_fit', 'transferability', 'evidence', 'decision_value'].map((k, i) => [k, answer(s.scores[i], s.confidence ?? 0.9)])) }), { status: 200 });
    } } });
  const ids = {
    undated: await publish(l, ref('Undated rat story', 'Ratco', ['A firm had claims routing trouble in its triage queue.', 'I wrote the claims triage slides.', '', 'Everything got 40% better.'])),
    dated: await publish(l, ref('Dated payout story', 'Brightwave', ['Brightwave had slow claims payouts with a manual triage queue.', 'I led the payout routing redesign.', '', 'Payout time fell by 30% in six months.'],
      [{ name: 'Ops report', version: '2026-03-01', excerpt: 'Payouts went from 9 days to 6 days.' }])),
  };
  return { l, ids };
}
const call = async (l, user, method, path, body, env = {}) => {
  const url = new URL('https://atlas.test/api/library/' + path);
  try { const r = await bids.routes({ method, url, parts: url.pathname.replace('/api/library/', '').split('/').filter(Boolean), body: body || {}, user: { mail: user.email, ...user }, lib: l, env, waitUntil: p => p });
    return { status: r.status || 200, body: r.body }; }
  catch (e) { if (!e.status) throw e; return { status: e.status, body: { error: e.message } }; }
};
const ENV = { TYPESAFE_API_KEY: 'k' };
const matchJev = async (l, bidId) => (await call(l, OWNER, 'POST', `bids/${bidId}/match`, { useJev: true, jevConsent: true }, ENV)).body;

test('rat: an undated story that JEV scores as no problem fit is not shown as proof and does not turn "none" into "partial"', async () => {
  const { l, ids } = await world(title => ({ scores: title === 'Undated rat story' ? [0.5, 0.5, 3.5, 3.5] : [1, 1, 2, 2] }));
  const bid = (await call(l, OWNER, 'POST', 'bids', NEW_BID)).body, out = await matchJev(l, bid.id);
  assert.equal(out.method, 'semantic + JEV');
  assert.deepEqual(out.results.map(x => x.id), [], 'a poor-fit story was shown: ' + JSON.stringify(out.results.map(x => [x.id === ids.undated ? 'undated' : 'dated', x.fitClass])));
  assert.equal(out.verdict, 'none');
  // a review-first story with a real fit is still shown, with its caveat
  const ok = await world(title => ({ scores: title === 'Undated rat story' ? [3, 3, 3, 3] : [1, 1, 2, 2] }));
  const b2 = (await call(ok.l, OWNER, 'POST', 'bids', NEW_BID)).body, out2 = await matchJev(ok.l, b2.id);
  assert.deepEqual(out2.results.map(x => [x.id, x.fitClass]), [[ok.ids.undated, 'review-first']]);
  assert.equal(out2.verdict, 'partial'); assert.match(out2.results[0].caveat, /^Review first/);
});

test('swarm property: 300 seeded JEV matches; every shown story has problem fit and transferability of at least 2, and the verdict follows', async () => {
  let current = null, matches = 0;
  const stats = { none: 0, partial: 0, strong: 0, shown: 0, hiddenPoorFit: 0 };
  const { l, ids } = await world(title => current[title]);
  const bid = (await call(l, OWNER, 'POST', 'bids', NEW_BID)).body;
  const score = r => r.pick([0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4]);
  await forAll('bids JEV rat matches', r => ({ 'Undated rat story': { scores: [score(r), score(r), score(r), score(r)], confidence: r.pick([0.4, 0.75, 0.95]) },
    'Dated payout story': { scores: [score(r), score(r), score(r), score(r)], confidence: r.pick([0.4, 0.75, 0.95]) } }), async answers => {
    current = answers; matches++;
    const out = await matchJev(l, bid.id);
    assert.equal(out.method, 'semantic + JEV');
    stats[out.verdict]++; stats.shown += out.results.length;
    const titleOf = id => (id === ids.undated ? 'Undated rat story' : 'Dated payout story');
    for (const x of out.results) {
      const [fit, transfer] = answers[titleOf(x.id)].scores;
      assert.ok(Math.min(fit, transfer) >= 2, `shown with problem fit ${fit} and transferability ${transfer}: ${x.fitClass}`);
    }
    for (const t of Object.keys(answers)) if (Math.min(answers[t].scores[0], answers[t].scores[1]) < 2) stats.hiddenPoorFit++;
    assert.equal(out.verdict, out.results.some(x => x.fitClass === 'strong-contextual-fit') ? 'strong' : out.results.length ? 'partial' : 'none');
  }, { seed: 30300, runs: 300 });
  console.log('# bids JEV rat matches', matches, JSON.stringify(stats));
});

test('replay: every saved bids counterexample seed shows no poor-fit story', async () => {
  const files = readdirSync(SEEDS).filter(f => f.startsWith('bids-') && f.endsWith('.json'));
  assert.ok(files.length >= 1);
  for (const f of files) {
    const seed = JSON.parse(readFileSync(new URL(f, SEEDS)));
    const { l } = await world(title => seed.jev[title]);
    const bid = (await call(l, OWNER, 'POST', 'bids', NEW_BID)).body, out = await matchJev(l, bid.id);
    assert.equal(out.verdict, seed.expectVerdict, f);
    assert.equal(out.results.length, seed.expectShown, f);
  }
});

test('rat (reported, not patched): a review-first story outranks a confident strong fit', { todo: 'bids.test.js asserts this order (jev.py rule); tiering strong before review-first is a product call' }, async () => {
  const { l, ids } = await world(title => ({ scores: title === 'Undated rat story' ? [4, 4, 4, 4] : [3, 3, 3, 3] }));
  const bid = (await call(l, OWNER, 'POST', 'bids', NEW_BID)).body, out = await matchJev(l, bid.id);
  assert.equal(out.results[0].id, ids.dated, 'the undated review-first story is listed first: ' + JSON.stringify(out.results.map(x => x.fitClass)));
});
