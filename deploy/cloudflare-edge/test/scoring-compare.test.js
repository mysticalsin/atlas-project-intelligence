// ATL-83: the offline comparison harness (dev/scoring-compare.mjs) against two stub HTTP servers on 127.0.0.1 that return
// known scores, so every metric has a value worked out by hand. No other network is touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { compare, checkEndpoint, spearman, ece } from '../dev/scoring-compare.mjs';

const DIMS = ['problem_fit', 'transferability', 'evidence', 'decision_value'];
const story = id => ({ id, title: id, revision: 1, content_hash: 'h' + id, stage: 'Production', kind: 'reference',
  sections: { challenge: 'c ' + id, outcome: 'o' }, sources: [{ name: 'src', version: '2026-11-01' }], tags: [] });
const L = (pf, tr, ev, dv) => ({ problem_fit: pf, transferability: tr, evidence: ev, decision_value: dv });
const FIXTURE = { today: '2026-12-09', stories: Object.fromEntries(['P1', 'P2', 'P3', 'P4', 'P5', 'P6'].map(id => [id, story(id)])), ranker: [], classify: [],
  briefs: [
    { id: 'b1', customer: { problem: 'brief one', buyer: 'b', constraints: 'c', desired_outcome: 'd' }, pairs: [
      { storyId: 'P1', labels: L(4, 4, 4, 4), strong: true }, { storyId: 'P2', labels: L(3, 3, 3, 3), strong: true }, { storyId: 'P3', labels: L(1, 2, 2, 1), strong: false }] },
    { id: 'b2', customer: { problem: 'brief two', buyer: 'b', constraints: 'c', desired_outcome: 'd' }, pairs: [
      { storyId: 'P4', labels: L(0, 0, 2, 0), strong: false }, { storyId: 'P5', labels: L(2, 2, 1, 2), strong: false }, { storyId: 'P6', labels: L(1, 3, 2, 1), strong: false }] }] };

const labelOf = (problem, id) => FIXTURE.briefs.find(b => b.customer.problem === problem).pairs.find(p => p.storyId === id).labels;
const answer = score => ({ type: 'score', score, confidence: 0.9, probabilities: Object.fromEntries([0, 1, 2, 3, 4].map(k => [String(k), k === score ? 1 : 0])) });
// A stub System One: `transform` maps the human label to the score this endpoint "thinks".
function stub(transform) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', c => { raw += c; }); req.on('end', () => {
      const body = JSON.parse(raw); seen.push(body);
      const l = labelOf(body.state.customer_brief.problem, body.state.eligible_story.id);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ model: 'stub', answers: Object.fromEntries(DIMS.map(d => [d, answer(transform(l[d]))])) }));
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ seen, server, url: `http://127.0.0.1:${server.address().port}/v1/systemone` })));
}

test('metrics against two stubs: perfect (A) vs inverted (B) give hand-computed values', async () => {
  const A = await stub(x => x), B = await stub(x => 4 - x);
  try {
    const r = await compare({ fixture: FIXTURE, a: { url: A.url }, b: { url: B.url }, boot: 200, seed: 1, sections: ['customer'] });
    assert.deepEqual(r.n, { briefs: 2, pairs: 6, droppedBriefs: 0 });
    const pf = r.customer.dimensions.problem_fit;
    assert.equal(pf.a.spearman, 1); assert.equal(pf.b.spearman, -1);
    assert.equal(pf.a.agreement.exact, 1); assert.equal(pf.b.agreement.exact, 1 / 6);
    assert.equal(pf.a.agreement.within1, 1);
    assert.equal(pf.a.brier, 0); assert.ok(Math.abs(pf.b.brier - 5 / 6) < 1e-12);
    assert.equal(pf.a.ece, 0); assert.ok(Math.abs(pf.b.ece - (0.5 + 1 / 3)) < 1e-12);
    assert.equal(pf.a.bins.length, 10); assert.deepEqual(pf.a.bins[9], { lo: 0.9, hi: 1, n: 2, meanPredicted: 1, observed: 1 });
    // every pair of every brief reached the stub, in the real customer-jev request shape
    assert.equal(A.seen.length, 6); assert.deepEqual(Object.keys(A.seen[0].questions), ['problem_fit', 'transferability', 'evidence', 'decision_value']);
    // strong-match precision and no-strong-match recall
    assert.deepEqual([r.customer.strong.a.precision, r.customer.strong.b.precision], [1, 0]);
    assert.deepEqual([r.customer.noStrong.a.recall, r.customer.noStrong.b.recall], [1, 0]);
    // paired bootstrap of B minus A: the difference is the same on every resample, so the interval is a point
    assert.equal(pf.diff.spearman.estimate, -2); assert.deepEqual(pf.diff.spearman.ci, [-2, -2]);
    assert.equal(r.customer.strong.diff.precision.estimate, -1);
    assert.equal(r.bootstrap.resamples, 200); assert.equal(r.bootstrap.unit, 'brief');
  } finally { A.server.close(); B.server.close(); }
});

test('the same endpoint twice has a zero difference everywhere', async () => {
  const A = await stub(x => x);
  try {
    const r = await compare({ fixture: FIXTURE, a: { url: A.url }, b: { url: A.url }, boot: 50, seed: 2, sections: ['customer'] });
    assert.equal(r.customer.dimensions.problem_fit.diff.spearman.estimate, 0);
    assert.deepEqual(r.customer.dimensions.problem_fit.diff.brier.ci, [0, 0]);
  } finally { A.server.close(); }
});

test('the replay goes through the real customer-jev code: each side uses its own backend thresholds and model', async () => {
  const A = await stub(x => x), B = await stub(x => x);
  try {
    const r = await compare({ fixture: FIXTURE, a: { url: A.url, backend: 'typesafe' }, b: { url: B.url, backend: 'kev' }, boot: 10, seed: 3, sections: ['customer'] });
    assert.equal(A.seen[0].model, 'jev-1.13.0'); assert.equal(B.seen[0].model, 'kev-4b');
    assert.equal(r.endpoints.b.thresholdStatus, 'uncalibrated for kev'); assert.equal(r.endpoints.a.thresholdStatus, null);
  } finally { A.server.close(); B.server.close(); }
});

test('the synthetic fixture is labelled synthetic, sized as promised, and includes no-suitable-story briefs', () => {
  const f = JSON.parse(readFileSync(new URL('../dev/fixtures/scoring-synthetic.json', import.meta.url)));
  assert.match(f._synthetic, /^SYNTHETIC/); assert.equal(f.briefs.length, 40);
  assert.ok(f.briefs.filter(b => !b.pairs.some(p => p.strong)).length >= 5, 'no-strong-match briefs');
  assert.ok(f.briefs.some(b => b.pairs.some(p => p.strong)));
  for (const b of f.briefs) for (const p of b.pairs) { assert.ok(f.stories[p.storyId]); for (const d of DIMS) assert.ok(Number.isInteger(p.labels[d]) && p.labels[d] >= 0 && p.labels[d] <= 4); }
  assert.doesNotMatch(JSON.stringify(f), /@|https?:\/\//, 'no emails or links');
});

test('endpoints must be local unless --i-have-authorization; credentials and non-http schemes are refused', () => {
  assert.equal(checkEndpoint('http://127.0.0.1:8080/v1/systemone', false), 'http://127.0.0.1:8080/v1/systemone');
  assert.equal(checkEndpoint('http://localhost:8080/x', false), 'http://localhost:8080/x');
  assert.equal(checkEndpoint('http://[::1]:8080/x', false), 'http://[::1]:8080/x');
  for (const bad of ['https://api.typesafe.ai/v1/systemone', 'http://127.0.0.1.evil.example/x', 'http://localhost.evil.example/x', 'http://10.0.0.5/x'])
    assert.throws(() => checkEndpoint(bad, false), /localhost|authorization/i, bad);
  assert.equal(checkEndpoint('https://kev.example.test/v1/systemone', true), 'https://kev.example.test/v1/systemone');
  assert.throws(() => checkEndpoint('http://user:pw@127.0.0.1/x', false), /credentials/);
  assert.throws(() => checkEndpoint('file:///etc/passwd', true), /http/);
  assert.throws(() => checkEndpoint('not a url', true));
});

test('the CLI refuses a remote endpoint before any request is made', () => {
  const r = spawnSync(process.execPath, [new URL('../dev/scoring-compare.mjs', import.meta.url).pathname, '--a', 'https://api.typesafe.ai/v1/systemone', '--b', 'http://127.0.0.1:1/x'], { encoding: 'utf8', timeout: 20000 });
  assert.notEqual(r.status, 0); assert.match(r.stderr, /localhost|authorization/i);
});

test('statistics helpers: Spearman with ties, constant input, and ECE', () => {
  assert.equal(spearman([1, 2, 3, 4], [10, 20, 30, 40]), 1); assert.equal(spearman([1, 2, 3], [3, 2, 1]), -1);
  assert.equal(spearman([1, 1, 1], [1, 2, 3]), null);
  assert.ok(Math.abs(spearman([1, 2, 2, 3], [1, 2, 3, 4]) - 0.9486832980505138) < 1e-12);
  assert.equal(ece([{ p: 0.5, y: 1 }, { p: 0.5, y: 0 }]).ece, 0);
});

// The bundled fixture end to end: all three sections, two stubs, known accuracies.
test('ranker and classify sections replay the real bodies over the bundled fixture', async () => {
  const f = JSON.parse(readFileSync(new URL('../dev/fixtures/scoring-synthetic.json', import.meta.url)));
  const byProblem = new Map(f.briefs.map(b => [b.customer.problem + '|' + b.customer.buyer, b]));
  const mk = ({ classifyChoice, rankerTop }) => {
    const server = http.createServer((req, res) => {
      let raw = ''; req.on('data', c => { raw += c; }); req.on('end', () => {
        const body = JSON.parse(raw), q = body.questions, out = {};
        if (q.problem_fit) { const b = byProblem.get(body.state.customer_brief.problem + '|' + body.state.customer_brief.buyer), p = b.pairs.find(x => x.storyId === body.state.eligible_story.id); for (const d of DIMS) out[d] = answer(p.labels[d]); }
        else if (q.primary_category) {
          const want = f.classify.find(c => c.project.title === body.state.project.title).expectedCategory;
          for (const [k, v] of Object.entries(q)) out[k] = v.type === 'choice' ? { type: 'choice', choice: classifyChoice(want), confidence: 0.9, probabilities: {} } : v.type === 'noul' ? { type: 'noul', noul: 0.1 } : { ...answer(2) };
        } else { const ids = Object.keys(q); ids.forEach((id, i) => { out[id] = answer(rankerTop(i, ids.length) ? 4 : 1); }); }
        res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ model: 'stub', answers: out }));
      });
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/v1/systemone` })));
  };
  const A = await mk({ classifyChoice: want => want, rankerTop: (i, n) => i === n - 1 }), B = await mk({ classifyChoice: () => 'other', rankerTop: i => i === 0 });
  try {
    const r = await compare({ fixture: f, a: { url: A.url }, b: { url: B.url }, boot: 100, seed: 5 });
    assert.equal(r.n.briefs, 40); assert.equal(r.n.droppedBriefs, 0); assert.equal(r.customer.strong.a.labelled, 49);
    assert.equal(r.classify.n, 8); assert.deepEqual([r.classify.a.primaryCategoryAgreement, r.classify.b.primaryCategoryAgreement], [1, 0]);
    assert.equal(r.classify.diff.primaryCategoryAgreement.estimate, -1);
    assert.equal(r.ranker.n, 6); assert.equal(r.ranker.errors, 0);
    assert.equal(r.ranker.a.topChoiceAgreement, 0.5, 'A promotes the last candidate: right on the three odd cases'); assert.equal(r.ranker.b.topChoiceAgreement, 0.5, 'B keeps the default: right on the three even cases');
    assert.ok(r.customer.dimensions.problem_fit.a.spearman > 0.99, 'A reproduces the labels');
  } finally { A.server.close(); B.server.close(); }
});
