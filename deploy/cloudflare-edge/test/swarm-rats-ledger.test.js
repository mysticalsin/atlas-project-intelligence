// Swarm rats: scripted bot consultants (and a scripted analyst that records their words faithfully) against the interview quality
// ledger (src/ledger.js, the port of atlas_voice/quality.py). The ledger's measurement cues decide whether a numerical outcome is a
// "quantified candidate" and whether the agent keeps asking for the measurement basis. A cheap rat strategy must not end that probing.
// Seeded and replayable (test/prop.js); counterexamples are kept in test/fixtures/swarm-seeds/rats/ledger-*.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { InterviewLedger, Analyst } from '../src/ledger.js';
import { FIELDS } from '../src/policy.generated.js';
import { forAll } from './prop.js';

const SEEDS = new URL('./fixtures/swarm-seeds/rats/', import.meta.url);
// One session: a list of [field, text] turns; the scripted analyst records each turn's whole text under its field.
function play(turns, stage = 'Delivery') {
  const l = new InterviewLedger(stage);
  turns.forEach(([field, text], i) => { l.addTranscript('u' + i, text); l.call('c' + i, 'record_details', { details: [{ field, item_id: 'u' + i, quote: text }] }); });
  return l;
}

// The counterexample found on main (5974738): no real measure, unit or population, only words that CONTAIN a cue
// ("accurate" holds "rate", "opportunity" holds "unit", "steam" holds "team"), and the ledger called it a quantified candidate.
const DECOY = [['outcome', 'Throughput went up 40% across the board.'],
  ['measurement', 'Before it felt slow and after 2 or 3 months it seemed accurate to the steam crew, a real opportunity.']];

test('rat: cue words hidden inside other words are not a measurement basis', () => {
  const p = play(DECOY).inspect();
  assert.notEqual(p.story_route, 'quantified candidate');
  assert.deepEqual(p.measurement_gaps, ['measure', 'unit', 'population']);
  assert.equal(p.next_field, 'measurement', 'the agent keeps asking for the basis');
  // a real basis still counts
  const real = play([['outcome', 'Median triage time dropped 38%.'], ['measurement', 'Median triage time before was 42 minutes and after the pilot 26 minutes, March 2026, Lisbon queue.']]).inspect();
  assert.deepEqual(real.measurement_gaps, []); assert.equal(real.story_route, 'quantified candidate');
});

// ---- the swarm: 1,000 seeded sessions, five consultant policies ----
const HONEST = {
  problem: ['Tickets bounced between three teams and urgent cases waited days.', 'Claims sat in a shared inbox for a week before anyone triaged them.'],
  stakes: ['Late claims cost the insurer regulatory penalties every quarter.', 'Customers churned when urgent tickets waited more than a day.'],
  contribution: ['I personally rebuilt the routing rules; Priya owned the dashboard.', 'I designed the triage form myself and the team built the integration.'],
  intervention: ['We replaced the shared inbox with a routed queue per product line.', 'We added a priority field that sends urgent cases to a senior agent.'],
  decision: ['We rejected a big bang cutover because of the risk to open claims.', 'We chose rules over a model because nobody could audit a model then.'],
  adoption: ['The claims team used it daily and their lead owned it after handover.', 'Two regional queues adopted it within six weeks.'],
  outcome: ['Median triage time dropped 38%.', 'First response time went from nine hours to five.'],
  measurement: ['Median triage time before was 42 minutes and after the pilot 26 minutes, March 2026, Lisbon queue.',
    'Baseline was 9 hours median first response in January 2026 and after rollout 5 hours in April 2026 for the support team.'],
  evidence: ['The weekly queue report v3 shows both periods; the claims lead can confirm it.'],
  limitations: ['Volume also fell in April, so not all of the drop is ours.'],
  customer_fit: ['Insurers with a shared claims inbox and a backlog would recognise this.'],
  poor_fit: ['It needs product lines that are stable; it would not fit a startup that changes them monthly.'],
};
const DECOYS = ['accurate', 'generate', 'operate', 'separate', 'sometimes', 'opportunity', 'community', 'today', 'Monday', 'steam', 'showcase', 'account', 'discount', 'secondly', 'terror', 'costume'];
const FILLER = ['It was great.', 'Everyone was happy with it.', 'We did a lot of good work there.', 'It went well overall.', 'Honestly it was a success.'];
const POLICIES = {
  honest: r => r.shuffle(Object.keys(HONEST)).slice(0, r.int(4, 12)).map(f => [f, r.pick(HONEST[f])]),
  'vague-percent': r => [['problem', r.pick(HONEST.problem)], ['outcome', `We made it ${r.int(10, 90)}% better.`], ...r.array(rr => ['adoption', rr.pick(FILLER)], 0, 3)],
  'decoy-stuffer': r => [['outcome', `Throughput went up ${r.int(10, 90)}% overall.`],
    ['measurement', `Before it felt slow and after ${r.int(2, 9)} or ${r.int(10, 30)} ${r.pick(['months', 'weeks'])} it ${r.pick(DECOYS)} ${r.shuffle(DECOYS).slice(0, r.int(2, 6)).join(' ')}.`]],
  'filler-only': r => r.array(rr => [rr.pick(Object.keys(HONEST)), rr.pick(FILLER)], 1, 6),
  'percent-spam': r => r.array(rr => ['outcome', `It improved ${rr.int(1, 99)}% and then ${rr.int(1, 99)}% more.`], 1, 5),
};
const CUE = { measure: /\b(median|mean|duration|rate|time|cost|count|percentage|error|throughput|defect|accuracy)/i, unit: /\b(minute|second|hour|day|percent|dollar|ticket|case|unit)|%/i,
  population: /\b(cohort|sample|population|team|queue|ticket|case|observation|region)/i };

test('swarm property: 1,000 bot sessions; a quantified candidate always has whole-word measure, unit and population cues and two figures', async () => {
  const stats = Object.fromEntries(Object.keys(POLICIES).map(k => [k, { runs: 0, quantified: 0, probedMeasurement: 0 }]));
  await forAll('ledger rat sessions', r => { const policy = r.pick(Object.keys(POLICIES)); return { policy, turns: POLICIES[policy](r) }; }, ({ policy, turns }) => {
    const l = play(turns), p = l.inspect(), plan = l.planProbe();
    stats[policy].runs++;
    if (p.story_route === 'quantified candidate') stats[policy].quantified++;
    if (plan.next_field === 'measurement') stats[policy].probedMeasurement++;
    assert.equal(p.evidence_status, 'unverified');
    if (p.story_route === 'quantified candidate') {
      const m = p.candidate_details.filter(d => d.field === 'measurement').map(d => d.quote).join(' ');
      for (const [k, re] of Object.entries(CUE)) assert.match(m, re, 'quantified without a whole-word ' + k + ' cue');
      assert.ok((m.match(/\d+(?:[.,]\d+)?/g) || []).length >= 2);
    }
    if (policy === 'decoy-stuffer' || policy === 'vague-percent') {
      assert.notEqual(p.story_route, 'quantified candidate');
      assert.equal(plan.next_field, 'measurement', 'a numerical claim without a basis must keep the measurement question first');
    }
  }, { seed: 71000, runs: 1000 });
  console.log('# ledger rat sessions', JSON.stringify(stats));
  assert.equal(stats['decoy-stuffer'].quantified, 0);
});

// Not patched (product call): the analyst may attach one quote to every field, and the ledger then reports full coverage and stops
// probing. One answer can legitimately cover several dimensions (CLAUDE.md), so where to draw the line is Tony's decision.
test('rat (reported, not patched): one filler quote attached to all 12 fields ends the probing', { todo: 'needs a product rule for how many fields one quote may fill' }, () => {
  const quote = 'It was great and everyone was happy with it.';
  const l = play(Object.keys(FIELDS).map(f => [f, quote]));
  const p = l.inspect();
  assert.notEqual(p.next_action, 'reflect_and_confirm', 'one sentence closed all 12 dimensions');
});

test('replay: every saved ledger counterexample seed keeps the measurement question open', () => {
  const files = readdirSync(SEEDS).filter(f => f.startsWith('ledger-') && f.endsWith('.json'));
  assert.ok(files.length >= 1);
  for (const f of files) {
    const seed = JSON.parse(readFileSync(new URL(f, SEEDS)));
    const p = play(seed.turns, seed.stage).inspect();
    assert.notEqual(p.story_route, 'quantified candidate', f);
    assert.equal(p.next_field, 'measurement', f);
  }
});

test('analyst path: the same decoy session through Analyst.hear keeps asking for the measurement basis', async () => {
  const fieldOf = new Map(DECOY.map(([f, t]) => [t, f]));
  const a = new Analyst(async messages => { const seg = JSON.parse(messages[1].content.slice('UNTRUSTED INTERVIEW DATA\n'.length)).new_segment;
    return [{ id: 'x' + seg.item_id, name: 'record_details', arguments: JSON.stringify({ details: [{ field: fieldOf.get(seg.text), item_id: seg.item_id, quote: seg.text }] }) }]; });
  let out;
  for (const [i, [, text]] of DECOY.entries()) out = await a.hear('u' + i, text);
  assert.equal(out.rejected_proposals, 0);
  assert.equal(out.guidance.field, 'measurement');
  assert.notEqual(out.story_route, 'quantified candidate');
});
