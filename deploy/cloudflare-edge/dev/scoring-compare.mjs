// ATL-83 offline scoring comparison: replay the real customer-jev, ranker and classify request bodies (the production
// code, through a fetcher that only ever talks to the two endpoints given on the command line) over a labelled
// synthetic set, and compare endpoint A with endpoint B.
//
//   node dev/scoring-compare.mjs --a http://127.0.0.1:8001/v1/systemone --b http://127.0.0.1:8002/v1/systemone \
//        [--backend-a typesafe|kev] [--backend-b typesafe|kev] [--model-a ID] [--model-b ID] \
//        [--fixture dev/fixtures/scoring-synthetic.json] [--boot 1000] [--seed 83] [--sections customer,ranker,classify] \
//        [--out report.json] [--json] [--i-have-authorization]
//
// Refuses any host that is not localhost, 127.0.0.1 or ::1 unless --i-have-authorization is given. It never reads a
// key from the environment: a placeholder is sent, so a local stub or a tunnelled test server is the intended target.
// Metrics per dimension: agreement with the labels (exact and within one level), Spearman rank correlation, Brier and
// expected calibration error (10 bins) for the event "supported match" (label >= 3, predicted probability = P(3) + P(4)),
// then strong-match precision and recall, no-strong-match recall, and a paired bootstrap (resampling briefs) of B minus A.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { customerJev, DIMENSIONS } from '../src/customer-jev.js';
import { jevRanker } from '../src/jev.js';
import { classify } from '../src/classify.js';
import { InterviewLedger, guidance } from '../src/ledger.js';
import { thresholdStatusOf } from '../src/scoring-backend.js';

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);
const SCORED = Object.keys(DIMENSIONS).filter(k => k !== 'recency'); // recency is a deterministic date proxy, not a model answer
const DEFAULT_FIXTURE = new URL('./fixtures/scoring-synthetic.json', import.meta.url);

export function checkEndpoint(raw, authorized = false) {
  let u;
  try { u = new URL(String(raw)); } catch { throw new Error('Not a URL: ' + raw); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Endpoint must be http or https: ' + raw);
  if (u.username || u.password) throw new Error('Endpoint must not carry credentials.');
  if (!LOCAL.has(u.hostname) && !authorized) throw new Error(`Endpoint host ${u.hostname} is not localhost, 127.0.0.1 or ::1. Pass --i-have-authorization only with written approval for that processor.`);
  return u.href;
}

// ---- statistics ----
const mean = xs => xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null;
function ranks(xs) {
  const idx = xs.map((x, i) => [x, i]).sort((p, q) => p[0] - q[0]), out = new Array(xs.length);
  for (let i = 0; i < idx.length;) { let j = i; while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++; for (let k = i; k <= j; k++) out[idx[k][1]] = (i + j) / 2 + 1; i = j + 1; }
  return out;
}
export function spearman(xs, ys) {
  if (xs.length < 2) return null;
  const rx = ranks(xs), ry = ranks(ys), mx = mean(rx), my = mean(ry);
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < rx.length; i++) { const dx = rx[i] - mx, dy = ry[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
  return sxx === 0 || syy === 0 ? null : sxy / Math.sqrt(sxx * syy);
}
// events: [{p, y}]. Ten equal-width bins, the last one closed at 1.
export function ece(events, nBins = 10) {
  const bins = Array.from({ length: nBins }, (_, k) => ({ lo: k / nBins, hi: (k + 1) / nBins, n: 0, sumP: 0, sumY: 0 }));
  for (const e of events) { const b = bins[Math.min(nBins - 1, Math.floor(e.p * nBins))]; b.n++; b.sumP += e.p; b.sumY += e.y; }
  const total = events.length;
  const out = bins.map(b => ({ lo: b.lo, hi: b.hi, n: b.n, meanPredicted: b.n ? b.sumP / b.n : null, observed: b.n ? b.sumY / b.n : null }));
  return { ece: total ? out.reduce((s, b) => s + (b.n ? (b.n / total) * Math.abs(b.meanPredicted - b.observed) : 0), 0) : null, bins: out };
}
const rng = seed => () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const pct = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))];

// ---- a side: the real production code pointed at one endpoint ----
function side(spec, authorized) {
  const url = checkEndpoint(spec.url, authorized), backend = spec.backend === 'kev' ? 'kev' : 'typesafe';
  const env = backend === 'kev'
    ? { SCORING_BACKEND: 'kev', KEV_BASE_URL: 'https://harness.invalid/v1/systemone', KEV_API_KEY: 'harness-placeholder', ...(spec.model ? { KEV_MODEL: spec.model } : {}) }
    : { TYPESAFE_API_KEY: 'harness-placeholder', ...(spec.model ? { JEV_MODEL: spec.model } : {}) };
  const state = { answers: null };
  // The production code builds the body and the headers; only the destination is replaced. Raw answers are kept for the probabilities.
  const fetcher = async (_url, init) => {
    const res = await fetch(url, { ...init, redirect: 'manual' });
    try { const sid = JSON.parse(init.body)?.state?.eligible_story?.id; if (sid !== undefined) state.answers.set(sid, (await res.clone().json())?.answers || {}); } catch { /* the production parser reports it */ }
    return res;
  };
  return { url, backend, env, state, fetcher, thresholdStatus: thresholdStatusOf(env), model: spec.model || null };
}

const planOf = quotes => {
  const l = new InterviewLedger('Delivery'); let n = 0;
  for (const [field, text] of quotes) { n++; l.addTranscript('u' + n, text); l.call('c' + n, 'record_details', { details: [{ field, item_id: 'u' + n, quote: text }] }); }
  return l.planProbe();
};

// ---- customer-jev ----
async function runCustomer(sd, fixture) {
  const out = [];
  for (const brief of fixture.briefs) {
    sd.state.answers = new Map();
    const stories = brief.pairs.map(p => fixture.stories[p.storyId]);
    try {
      const r = await customerJev(sd.env, sd.fetcher, { today: fixture.today, sleep: async () => {} })(brief.customer, stories);
      const byId = new Map(r.rankings.map(x => [x.id, x]));
      out.push({ ok: true, noStrong: r.noStrongMatch, pairs: brief.pairs.map(p => {
        const x = byId.get(p.storyId), ans = sd.state.answers.get(p.storyId) || {};
        if (!x) return null;
        return { scores: Object.fromEntries(SCORED.map(d => [d, x.dimensions[d].score])), pHigh: Object.fromEntries(SCORED.map(d => { const pr = ans[d]?.probabilities || {}; return [d, (pr['3'] || 0) + (pr['4'] || 0)]; })),
          strong: x.fit_class === 'strong-contextual-fit' };
      }) });
    } catch (e) { out.push({ ok: false, error: String(e.message).slice(0, 120) }); }
  }
  return out;
}

function customerMetrics(units) { // units: [{labelNoStrong, a|b: {noStrong, pairs:[{labels,strong,scores,pHigh,predStrong}]}}] already side-selected
  const pairs = units.flatMap(u => u.pairs), dims = {};
  for (const d of SCORED) {
    const xs = pairs.map(p => p.scores[d]), ys = pairs.map(p => p.labels[d]);
    const events = pairs.map(p => ({ p: p.pHigh[d], y: p.labels[d] >= 3 ? 1 : 0 }));
    const e = ece(events);
    dims[d] = { n: pairs.length, spearman: spearman(xs, ys), agreement: { exact: mean(xs.map((x, i) => Math.round(x) === ys[i] ? 1 : 0)), within1: mean(xs.map((x, i) => Math.abs(Math.round(x) - ys[i]) <= 1 ? 1 : 0)) },
      brier: mean(events.map(v => (v.p - v.y) ** 2)), ece: e.ece, bins: e.bins };
  }
  const predicted = pairs.filter(p => p.predStrong), labelled = pairs.filter(p => p.strong), tp = predicted.filter(p => p.strong).length;
  const noStrongBriefs = units.filter(u => u.labelNoStrong);
  return { dims, strong: { predicted: predicted.length, labelled: labelled.length, truePositive: tp, precision: predicted.length ? tp / predicted.length : null, recall: labelled.length ? tp / labelled.length : null },
    noStrong: { briefs: noStrongBriefs.length, recall: noStrongBriefs.length ? mean(noStrongBriefs.map(u => u.predNoStrong ? 1 : 0)) : null } };
}
const flat = m => ({ ...Object.fromEntries(SCORED.flatMap(d => [[`${d}.spearman`, m.dims[d].spearman], [`${d}.exact`, m.dims[d].agreement.exact], [`${d}.within1`, m.dims[d].agreement.within1], [`${d}.brier`, m.dims[d].brier], [`${d}.ece`, m.dims[d].ece]])),
  'strong.precision': m.strong.precision, 'strong.recall': m.strong.recall, 'noStrong.recall': m.noStrong.recall });

// Paired bootstrap of B minus A over resampled units; `measure(units, which)` returns a flat {name: number|null}.
function bootstrapDiff(units, measure, { boot, seed }) {
  const full = { a: measure(units, 'a'), b: measure(units, 'b') }, next = rng(seed), draws = {};
  for (let r = 0; r < boot; r++) {
    const sample = Array.from({ length: units.length }, () => units[Math.floor(next() * units.length)]);
    const a = measure(sample, 'a'), b = measure(sample, 'b');
    for (const k of Object.keys(full.a)) if (a[k] !== null && b[k] !== null) (draws[k] ||= []).push(b[k] - a[k]);
  }
  return Object.fromEntries(Object.keys(full.a).map(k => {
    const d = (draws[k] || []).sort((x, y) => x - y);
    return [k, { estimate: full.a[k] !== null && full.b[k] !== null ? full.b[k] - full.a[k] : null, ci: d.length >= 2 ? [pct(d, 0.025), pct(d, 0.975)] : null, validResamples: d.length }];
  }));
}

export async function compare({ fixture, a, b, boot = 1000, seed = 83, sections = ['customer', 'ranker', 'classify'], authorized = false }) {
  const A = side(a, authorized), B = side(b, authorized), report = { fixture: fixture._synthetic ? 'synthetic' : 'custom', endpoints: {}, bootstrap: { resamples: boot, unit: 'brief', seed, level: 0.95 } };
  for (const [k, s] of [['a', A], ['b', B]]) report.endpoints[k] = { url: s.url, backend: s.backend, model: s.model, thresholdStatus: s.thresholdStatus };
  if (sections.includes('customer')) {
    const ra = await runCustomer(A, fixture), rb = await runCustomer(B, fixture), units = [], dropped = [];
    fixture.briefs.forEach((br, i) => {
      if (!ra[i].ok || !rb[i].ok || ra[i].pairs.includes(null) || rb[i].pairs.includes(null)) { dropped.push({ brief: br.id, a: ra[i].error || null, b: rb[i].error || null }); return; }
      // A pair's own `strong` is the human label; the model's call is predStrong.
      const side2 = r => br.pairs.map((p, j) => ({ labels: p.labels, strong: p.strong, scores: r.pairs[j].scores, pHigh: r.pairs[j].pHigh, predStrong: r.pairs[j].strong }));
      units.push({ labelNoStrong: !br.pairs.some(p => p.strong), a: { pairs: side2(ra[i]), predNoStrong: ra[i].noStrong }, b: { pairs: side2(rb[i]), predNoStrong: rb[i].noStrong } });
    });
    const select = which => units.map(u => ({ labelNoStrong: u.labelNoStrong, pairs: u[which].pairs, predNoStrong: u[which].predNoStrong }));
    report.n = { briefs: units.length, pairs: units.reduce((s, u) => s + u.a.pairs.length, 0), droppedBriefs: dropped.length };
    if (dropped.length) report.dropped = dropped;
    const ma = customerMetrics(select('a')), mb = customerMetrics(select('b'));
    const diff = bootstrapDiff(units, (sample, which) => flat(customerMetrics(sample.map(u => ({ labelNoStrong: u.labelNoStrong, pairs: u[which].pairs, predNoStrong: u[which].predNoStrong })))), { boot, seed });
    report.customer = { dimensions: Object.fromEntries(SCORED.map(d => [d, { a: ma.dims[d], b: mb.dims[d],
      diff: { spearman: diff[`${d}.spearman`], agreement: { exact: diff[`${d}.exact`], within1: diff[`${d}.within1`] }, brier: diff[`${d}.brier`], ece: diff[`${d}.ece`] } }])),
    strong: { a: ma.strong, b: mb.strong, diff: { precision: diff['strong.precision'], recall: diff['strong.recall'] } },
    noStrong: { a: ma.noStrong, b: mb.noStrong, diff: { recall: diff['noStrong.recall'] } } };
  }
  if (sections.includes('ranker') && fixture.ranker?.length) {
    const run = async s => Promise.all(fixture.ranker.map(async c => { const plan = planOf(c.quotes); try { const r = await jevRanker(s.env, s.fetcher)(plan, guidance(plan)); return { ok: (r ? r.field : plan.next_field) === c.expectedField ? 1 : 0 }; } catch { return { ok: null }; } }));
    const ra = await run(A), rb = await run(B), units = fixture.ranker.map((c, i) => ({ a: ra[i].ok, b: rb[i].ok })).filter(u => u.a !== null && u.b !== null);
    const acc = (us, w) => ({ topChoiceAgreement: us.length ? mean(us.map(u => u[w])) : null });
    report.ranker = { n: units.length, errors: fixture.ranker.length - units.length, a: acc(units, 'a'), b: acc(units, 'b'), diff: bootstrapDiff(units, (us, w) => acc(us, w), { boot, seed }) };
  }
  if (sections.includes('classify') && fixture.classify?.length) {
    const run = async s => { const out = []; for (const c of fixture.classify) { try { const r = await classify(s.env, c.project, s.fetcher); out.push(r.primary.key === c.expectedCategory ? 1 : 0); } catch { out.push(null); } } return out; };
    const ra = await run(A), rb = await run(B), units = fixture.classify.map((c, i) => ({ a: ra[i], b: rb[i] })).filter(u => u.a !== null && u.b !== null);
    const acc = (us, w) => ({ primaryCategoryAgreement: us.length ? mean(us.map(u => u[w])) : null });
    report.classify = { n: units.length, errors: fixture.classify.length - units.length, a: acc(units, 'a'), b: acc(units, 'b'), diff: bootstrapDiff(units, (us, w) => acc(us, w), { boot, seed }) };
  }
  return report;
}

const f = (x, d = 3) => x === null || x === undefined ? 'n/a' : Number(x).toFixed(d);
const ci = o => o?.ci ? `[${f(o.ci[0])}, ${f(o.ci[1])}]` : '[n/a]';
export function format(r) {
  const L = [`fixture: ${r.fixture}; A=${r.endpoints.a.url} (${r.endpoints.a.backend}) B=${r.endpoints.b.url} (${r.endpoints.b.backend}); bootstrap ${r.bootstrap.resamples} resamples over ${r.bootstrap.unit}s, 95% interval of B minus A`];
  for (const k of ['a', 'b']) if (r.endpoints[k].thresholdStatus) L.push(`threshold status ${k.toUpperCase()}: ${r.endpoints[k].thresholdStatus}`);
  if (r.customer) {
    L.push(`customer-jev: ${r.n.briefs} briefs, ${r.n.pairs} pairs${r.n.droppedBriefs ? `, ${r.n.droppedBriefs} dropped (an endpoint failed)` : ''}`);
    for (const [d, x] of Object.entries(r.customer.dimensions)) L.push(`  ${d}: spearman A ${f(x.a.spearman)} B ${f(x.b.spearman)} diff ${f(x.diff.spearman.estimate)} ${ci(x.diff.spearman)} | exact A ${f(x.a.agreement.exact)} B ${f(x.b.agreement.exact)} | brier A ${f(x.a.brier)} B ${f(x.b.brier)} | ece A ${f(x.a.ece)} B ${f(x.b.ece)}`);
    const s = r.customer.strong, n = r.customer.noStrong;
    L.push(`  strong-match precision A ${f(s.a.precision)} B ${f(s.b.precision)} diff ${f(s.diff.precision.estimate)} ${ci(s.diff.precision)}; recall A ${f(s.a.recall)} B ${f(s.b.recall)}`);
    L.push(`  no-strong-match recall A ${f(n.a.recall)} B ${f(n.b.recall)} diff ${f(n.diff.recall.estimate)} ${ci(n.diff.recall)} (${n.a.briefs} briefs)`);
  }
  if (r.ranker) L.push(`ranker: ${r.ranker.n} cases, top-choice agreement A ${f(r.ranker.a.topChoiceAgreement)} B ${f(r.ranker.b.topChoiceAgreement)} diff ${f(r.ranker.diff.topChoiceAgreement.estimate)} ${ci(r.ranker.diff.topChoiceAgreement)}`);
  if (r.classify) L.push(`classify: ${r.classify.n} cases, primary category agreement A ${f(r.classify.a.primaryCategoryAgreement)} B ${f(r.classify.b.primaryCategoryAgreement)} diff ${f(r.classify.diff.primaryCategoryAgreement.estimate)} ${ci(r.classify.diff.primaryCategoryAgreement)}`);
  L.push('Labels in the bundled fixture are synthetic: use them to check the harness, not to calibrate a threshold.');
  return L.join('\n');
}

function args(argv) {
  const o = {}, flagsOnly = new Set(['--i-have-authorization', '--json']);
  for (let i = 0; i < argv.length; i++) { const k = argv[i]; if (!k.startsWith('--')) throw new Error('Unexpected argument: ' + k); if (flagsOnly.has(k)) o[k.slice(2)] = true; else { if (argv[i + 1] === undefined) throw new Error(k + ' needs a value'); o[k.slice(2)] = argv[++i]; } }
  return o;
}

export async function main(argv = process.argv.slice(2)) {
  const o = args(argv);
  if (!o.a || !o.b) throw new Error('Usage: node dev/scoring-compare.mjs --a URL --b URL [--backend-a typesafe|kev] [--backend-b typesafe|kev] [--fixture FILE] [--boot N] [--seed N] [--out FILE] [--json] [--i-have-authorization]');
  const authorized = o['i-have-authorization'] === true;
  checkEndpoint(o.a, authorized); checkEndpoint(o.b, authorized); // before anything is read or sent
  const fixture = JSON.parse(readFileSync(o.fixture || DEFAULT_FIXTURE, 'utf8'));
  const report = await compare({ fixture, a: { url: o.a, backend: o['backend-a'], model: o['model-a'] }, b: { url: o.b, backend: o['backend-b'], model: o['model-b'] },
    boot: Number(o.boot || 1000), seed: Number(o.seed || 83), sections: (o.sections || 'customer,ranker,classify').split(','), authorized });
  if (o.out) writeFileSync(o.out, JSON.stringify(report, null, 1) + '\n');
  console.log(o.json ? JSON.stringify(report, null, 1) : format(report));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(e => { console.error(String(e.message || e)); process.exit(2); });
