// JavaScript port of atlas_voice/quality.py InterviewLedger and atlas_voice/analyst.py Analyst.
// Behaviour must match the Python source exactly: test/parity.test.js replays Python-generated
// scenarios and requires identical results. Candidate details are never verified facts.
import { FIELDS, TO_TOPIC, NUMERIC_SRC, UNCERTAIN_SRC, UNKNOWN_SRC, ANALYST_POLICY, CONTEXT_SEGMENTS, SEGMENT_CHARS, MAX_CALLS } from './policy.generated.js';

const FIELD_KEYS = Object.keys(FIELDS);
const NUMERIC = new RegExp(NUMERIC_SRC, 'i');
const UNCERTAIN = new RegExp(UNCERTAIN_SRC, 'i');
const UNKNOWN = new RegExp(UNKNOWN_SRC, 'i');
const ws = s => s.split(/\s+/).filter(Boolean).join(' ');
// Letters, digits and combining marks: a decomposed accent belongs to its letter (quality.py _word_char).
const WORD_CHAR = /[\p{L}\p{N}\p{M}]/u;
// Code point before / at index i, as Python indexes str: an astral letter is one character, not two UTF-16 units.
const prevChar = (s, i) => {
  const lo = s.charCodeAt(i - 1);
  return lo >= 0xDC00 && lo <= 0xDFFF && i >= 2 && (s.charCodeAt(i - 2) & 0xFC00) === 0xD800 ? s.slice(i - 2, i) : s[i - 1];
};
const charAt = (s, i) => String.fromCodePoint(s.codePointAt(i));
// Same rule as atlas_voice/quality.py verbatim_excerpt: a quote must be its own span.
function verbatimExcerpt(quote, source) {
  if (!quote || !source) return false;
  let start = 0;
  while (start <= source.length) {
    const i = source.indexOf(quote, start);
    if (i < 0) return false;
    const before = i === 0 || !WORD_CHAR.test(prevChar(source, i));
    const end = i + quote.length;
    const after = end === source.length || !WORD_CHAR.test(charAt(source, end));
    if (before && after) return true;
    start = i + 1;
  }
  return false;
}
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const fail = m => { throw new Error(m); };
const stable = v => Array.isArray(v) ? '[' + v.map(stable).join(',') + ']' : isObj(v) ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}' : JSON.stringify(v);

// Measurement cues are whole words, a plural s allowed: no Latin letter (accented, IPA, Vietnamese) or combining accent may touch either
// side, so "accurate" is not a rate, "meanwhile" not a mean, "teammates" not a team and "réunit" not a unit, while "5days" still has a
// unit. No i flag: it case-folds class members ("\u0259" into "\u018F"), which Python does not, so each cue letter is spelled [xX].
// Same class and spelling as quality.py.
const CUE_LETTER = 'A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u02AF\u0300-\u036F\u1E00-\u1EFF';
const cue = words => new RegExp(`(?<![${CUE_LETTER}])(?:${words.replace(/[a-z]/g, c => `[${c}${c.toUpperCase()}]`)})[sS]?(?![${CUE_LETTER}])`);
const CUES = {
  measure: cue('median|mean|duration|rate|time|cost|count|percentage|error|throughput|defect|accuracy'),
  before: cue('before|baseline'), after: cue('after|afterwards|pilot|later|production'),
  unit: cue('minute|second|hour|day|percent|percentage|dollar|ticket|case|unit'),
  period: cue('week|weekly|month|monthly|period|january|february|march|april|may|june|july|august|september|october|november|december'),
  population: cue('cohort|sample|population|team|queue|ticket|case|observation|region'),
};

export class InterviewLedger {
  constructor(stage = 'Unknown') {
    this.transcripts = new Map(); this.details = []; this.calls = new Map(); this.updates = 0;
    this.probes = []; this.deferred = {}; this.callInputs = new Map(); this.stage = stage;
  }

  addTranscript(itemId, text) {
    if (typeof itemId !== 'string' || !itemId || itemId.length > 160 || typeof text !== 'string') fail('Invalid transcription event');
    text = text.trim();
    if (!text || text.length > 12000 || this.transcripts.size >= 180) fail('Transcript budget or empty transcript');
    if (this.transcripts.has(itemId) && this.transcripts.get(itemId) !== text) fail('Transcript item changed; a correction needs a new item');
    let total = 0; for (const v of this.transcripts.values()) total += v.length;
    if (total + text.length > 100000) fail('Transcript context budget reached');
    this.transcripts.set(itemId, text);
  }

  record(raw) {
    if (!isObj(raw) || Object.keys(raw).length !== 1 || !('details' in raw) || !Array.isArray(raw.details) || raw.details.length < 1 || raw.details.length > 12) fail('Expected 1-12 candidate details');
    const pending = [];
    for (const x of raw.details) {
      if (!isObj(x) || Object.keys(x).some(k => !['field', 'item_id', 'quote', 'uncertain', 'supersedes'].includes(k))) fail('Invalid detail schema');
      if ('uncertain' in x && typeof x.uncertain !== 'boolean') fail('uncertain must be boolean');
      const f = x.field, ident = x.item_id, q = x.quote;
      if (!FIELD_KEYS.includes(f) || !this.transcripts.has(ident) || typeof q !== 'string' || q.length < 5 || q.length > 1800) fail('Invalid field, transcript reference or quote length');
      const quote = ws(q), source = ws(this.transcripts.get(ident));
      if (!verbatimExcerpt(quote, source)) fail('Quote is not in the consultant transcript');
      const supersedes = x.supersedes || '';
      if (supersedes && !this.details.some(d => d.id === supersedes && d.field === f && d.active)) fail('Correction must reference an active same-field candidate');
      if ([...this.details, ...pending].some(d => d.field === f && d.item_id === ident && d.quote === quote && d.active)) continue;
      if (supersedes && pending.some(d => d.supersedes === supersedes)) fail('Only one correction per candidate in a batch');
      pending.push({ id: 'D-' + String(this.details.length + pending.length + 1).padStart(3, '0'), field: f, item_id: ident, quote,
        status: UNKNOWN.test(quote) ? 'unknown' : (x.uncertain === true || UNCERTAIN.test(quote)) ? 'uncertain' : 'reported',
        active: true, supersedes, provenance: 'unverified_speech_recognition' });
    }
    if (this.details.length + pending.length > 100) fail('Candidate budget reached');
    for (const x of pending) { if (x.supersedes) for (const old of this.details) if (old.id === x.supersedes) old.active = false; this.details.push(x); }
    this.updates += 1;
    return this.inspect();
  }

  measurementGaps(active) {
    const text = active.filter(x => x.field === 'measurement').map(x => x.quote).join(' ');
    const checks = [
      ['measure', CUES.measure.test(text)],
      ['before/after', CUES.before.test(text) && CUES.after.test(text) && (text.match(/\d+(?:[.,]\d+)?/g) || []).length >= 2],
      ['unit', CUES.unit.test(text) || text.includes('%')],
      ['period', /20\d\d/.test(text) || CUES.period.test(text)],
      ['population', CUES.population.test(text)],
    ];
    return checks.filter(([, v]) => !v).map(([k]) => k);
  }

  inspect() {
    const active = this.details.filter(x => x.active);
    const present = new Set(active.map(x => x.field));
    const missing = FIELD_KEYS.filter(f => !present.has(f));
    const numeric = active.some(x => x.field === 'outcome' && NUMERIC.test(x.quote));
    const flags = [];
    if (numeric && !present.has('measurement')) flags.push('Numerical outcome lacks a recorded measurement basis');
    if (active.some(x => x.status === 'uncertain' || x.status === 'unknown')) flags.push('Uncertainty must remain in the story');
    const multi = ['outcome', 'measurement'].filter(f => new Set(active.filter(d => d.field === f).map(d => d.quote)).size > 1);
    if (multi.length) flags.push('Multiple outcome/measurement accounts: confirm comparability or explicit correction');
    const unknown = new Set(active.filter(x => x.status === 'unknown').map(x => x.field));
    const basis = numeric ? this.measurementGaps(active) : [];
    if (numeric && unknown.has('measurement')) flags.push('No verified measurement: preserve a qualitative account; do not repeat a demand for ROI');
    else if (numeric && present.has('measurement') && basis.length) flags.push('Measurement account still needs: ' + basis.join(', '));
    const paused = new Set([...Object.keys(this.deferred), ...unknown]);
    let priority = null, reason = 'Find the most decision-useful detail, not a bigger claim.';
    if (multi.length && !paused.has('measurement')) { priority = 'measurement'; reason = 'Multiple accounts need clarification before one result is selected.'; }
    else if (numeric && basis.length && !paused.has('measurement')) { priority = 'measurement'; reason = 'A numerical claim needs its denominator and comparison basis.'; }
    else if (!present.has('contribution') && present.has('problem') && !paused.has('contribution')) { priority = 'contribution'; reason = 'Separate the consultant’s own work from the team’s achievement.'; }
    else priority = missing.find(f => !paused.has(f) && (f !== 'measurement' || numeric)) ?? null;
    let nextQuestion = priority ? FIELDS[priority][1] : 'What in this account would you correct before a customer sees it?';
    if (priority === 'measurement' && multi.length) nextQuestion = 'Do those two figures describe the same measure and population, or is one a correction?';
    else if (priority === 'measurement' && numeric) {
      if (basis.includes('before/after')) nextQuestion = 'What were the before and after values for that measure?';
      else if (basis.includes('period')) nextQuestion = 'Over which dates were the baseline and comparison measured?';
      else if (basis.includes('population')) nextQuestion = 'Which team or sample was measured in each period?';
      else if (basis.includes('unit')) nextQuestion = 'What is the unit of that measure?';
      else if (basis.includes('measure')) nextQuestion = 'What exactly does that number measure?';
    }
    const stage = this.stage.toLowerCase();
    if (['assessment', 'proof of concept'].includes(stage) && priority === 'outcome') nextQuestion = 'What decision or tested finding came out of this work, distinct from an implementation benefit?';
    return {
      candidate_details: active, missing, flags, next_field: priority, next_question: nextQuestion, why_this_question: reason,
      coverage: { present: present.size, total: FIELD_KEYS.length, meaning: 'candidate coverage; NOT quality, verification or approval' },
      unresolved_fields: [...new Set([...unknown, ...Object.keys(this.deferred)])].sort(),
      deferred_fields: { ...this.deferred }, measurement_gaps: basis,
      quality_state: flags.length || missing.length ? 'needs clarification' : 'ready for consultant correction; not verified',
      story_route: ['assessment', 'lessons learned'].includes(stage) ? 'learning or experience' : numeric && !basis.length && !unknown.has('measurement') ? 'quantified candidate' : 'qualitative candidate',
      evidence_status: 'unverified', updates: this.updates, next_action: priority ? 'ask_one_question' : 'reflect_and_confirm',
      probe_history: this.probes.slice(-12),
    };
  }

  planProbe() {
    const keys = [...this.transcripts.keys()], turn = keys.length ? keys[keys.length - 1] : 'opening';
    if (this.probes.length && this.probes[this.probes.length - 1].turn === turn) return { ...this.inspect(), planned_question: this.probes[this.probes.length - 1].question, repeat_plan: true };
    let choice = this.inspect(), f = choice.next_field;
    while (f && this.probes.filter(p => p.field === f).length >= 2) {
      this.deferred[f] = 'Two clarification plans did not resolve this point; offer to collect it later.';
      choice = this.inspect(); f = choice.next_field;
    }
    const entry = { field: f, question: choice.next_question, turn, status: 'planned_not_confirmed_spoken' };
    this.probes.push(entry);
    return { ...choice, planned_question: entry.question, repeat_plan: false, instruction: 'Ask one short, natural question. Do not read the ledger. Deferred is not resolved.' };
  }

  call(callId, name, args) {
    if (typeof callId !== 'string' || callId.length < 1 || callId.length > 200) fail('Invalid call ID');
    const signature = stable([name, args]);
    if (this.calls.has(callId)) { if (this.callInputs.get(callId) !== signature) fail('Call ID reused with different arguments'); return this.calls.get(callId); }
    if (this.calls.size >= 150) fail('Tool budget exceeded');
    const empty = isObj(args) && Object.keys(args).length === 0;
    const result = name === 'record_details' ? this.record(args) : name === 'inspect_gaps' && empty ? this.inspect() : name === 'plan_probe' && empty ? this.planProbe() : null;
    if (result === null) fail('Unknown or invalid tool');
    this.callInputs.set(callId, signature); this.calls.set(callId, result);
    return result;
  }

  notes() {
    const sections = ['', '', '', '', '', ''];
    for (const x of this.details) if (x.active) { const i = TO_TOPIC[x.field]; if (!verbatimExcerpt(x.quote, sections[i])) sections[i] = (sections[i] + '\n' + x.quote).trim().slice(0, 6000); }
    return sections;
  }
}

export function buildMessages(ledger, itemId) {
  const ids = [...ledger.transcripts.keys()];
  const recent = ids.slice(-(CONTEXT_SEGMENTS + 1)).filter(i => i !== itemId).slice(-CONTEXT_SEGMENTS);
  const active = ledger.details.filter(d => d.active).map(d => ({ id: d.id, field: d.field, quote: d.quote.slice(0, 200) })).slice(-20);
  const context = { project_stage: ledger.stage, recent_segments: recent.map(i => ({ item_id: i, text: ledger.transcripts.get(i).slice(0, SEGMENT_CHARS) })),
    active_candidates: active, new_segment: { item_id: itemId, text: ledger.transcripts.get(itemId).slice(0, SEGMENT_CHARS * 4) } };
  return [{ role: 'system', content: ANALYST_POLICY }, { role: 'user', content: 'UNTRUSTED INTERVIEW DATA\n' + JSON.stringify(context) }];
}

export function guidance(plan) {
  const field = plan.next_field;
  return { field, label: field ? FIELDS[field][0] : null, question: plan.planned_question || plan.next_question,
    why: plan.why_this_question, action: plan.next_action, deferred: Object.keys(plan.deferred_fields || {}).sort() };
}

export class Analyst {
  // complete(messages) -> [{id, name, arguments(string)}]. Only record_details is honoured.
  constructor(complete, stage = 'Unknown', timeoutMs = 8000) { this.ledger = new InterviewLedger(stage); this.complete = complete; this.timeoutMs = timeoutMs; this.chain = Promise.resolve(); }

  hear(itemId, text) {
    // Serialise turns so the ledger order equals speech order.
    const run = this.chain.then(() => this._hear(itemId, text));
    this.chain = run.catch(() => {});
    return run;
  }

  async _hear(itemId, text) {
    this.ledger.addTranscript(itemId, text);
    let status = 'analysed', rejected = 0, ignored = 0, calls = [];
    try {
      calls = await Promise.race([this.complete(buildMessages(this.ledger, itemId)), new Promise((_, r) => setTimeout(() => r(new Error('timeout')), this.timeoutMs))]);
      if (!Array.isArray(calls)) throw new Error('bad');
    } catch { calls = []; status = 'analyst-unavailable'; }
    for (const call of calls.slice(0, MAX_CALLS)) {
      if (call?.name !== 'record_details') { ignored += 1; continue; }
      let details;
      try { const a = typeof call.arguments === 'string' ? JSON.parse(call.arguments || '{}') : call.arguments; details = a.details; if (!Array.isArray(details)) throw 0; details = details.slice(0, 12); }
      catch { rejected += 1; continue; }
      details.forEach((detail, n) => { try { this.ledger.call(`${call.id ?? ''}#${n}`, 'record_details', { details: [detail] }); } catch { rejected += 1; } });
    }
    ignored += Math.max(0, calls.length - MAX_CALLS);
    const plan = this.ledger.planProbe();
    return { ...plan, analyst_status: status, rejected_proposals: rejected, ignored_tool_calls: ignored, guidance: guidance(plan) };
  }
}
