// Property tests (seeded, no dependency) for the "voice stops" fixes (ec161b0, 5dc855a): a real Session (src/session.js) driven by a fake
// AI and a scripted browser on a virtual clock (the same harness idea as dev/voice-bench.mjs and voice-stops.test.js).
// For random replies whose phrases synthesise ok / fail / fail-once / slow / hang, and random acknowledgement patterns (normal, none, an
// AudioContext halt window), the Session either keeps going or ends with the named voice_unavailable reason, and only after
// TTS_FAIL_LIMIT consecutive failed phrases; the audio it sends is exactly what was voiced; virtual time stays bounded; and history
// never marks a phrase that was not voiced as heard.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Session, clearPcmCache, TTS_FAIL_LIMIT } from '../src/session.js';
import { GREETINGS, FILLERS } from '../src/languages.js';
import { forAll } from './prop.js';

const MS_PER_CHAR = 20, BYTES_PER_MS = 48;
const pcmFor = text => new Uint8Array(Math.round(text.length * MS_PER_CHAR * BYTES_PER_MS)).fill(1);
const tick = () => new Promise(r => setImmediate(r));
const phraseText = (reply, p) => `Reply number ${reply} phrase number ${p} carries a sentence that is long enough to stand alone.`;
const START = { type: 'start', consent: true, csrf: 'tok', voice: 'asteria', capture: true, memory: false,
  project: { title: 'Project Falcon (synthetic)', role: 'Designer', sector: 'Insurance', stage: 'Pilot', answers: [] } };
const aiError = () => Object.assign(new Error('provider failure'), { name: 'AiError', code: 3040 });
const MARK = ' [shown on screen, not voiced]';
const GOOD = new Set(['ok', 'flaky', 'slow']);

const KINDS_EXACT = [[7, 'ok'], [3, 'fail']];
const KINDS_MIXED = [[8, 'ok'], [3, 'fail'], [2, 'flaky'], [2, 'slow'], [1, 'hang']];
function gen(r) {
  const exact = r.bool(0.5), kinds = exact ? KINDS_EXACT : KINDS_MIXED;
  const replies = r.array(() => r.array(() => r.weighted(kinds.map(([w, k]) => [w, () => k]))(), 1, 4), 1, 4);
  const ack = r.weighted([[5, () => ({ mode: 'acks' })], [2, () => ({ mode: 'none' })], [3, () => ({ mode: 'halt', haltS: r.int(1, 8), afterMs: r.int(0, 3000) })]])();
  return { exact, replies, ack };
}

// The scripted browser (dev/voice-bench.mjs): 'acks' plays everything, 'none' sends no acknowledgement, 'halt' stops playing and
// acknowledging for haltS virtual seconds once afterMs of composed audio went out, dropping what arrives, then acknowledges what it played.
function browser(h, { mode = 'acks', haltS = 3, afterMs = 1500, leadMs = 0 } = {}) {
  let seen = 0, haltFrom = null; const played = {};
  return async () => {
    const s = h.s, item = s.currentItem, now = h.now();
    const total = h.sent.reduce((a, c) => a + c.n, 0);
    if (mode === 'halt' && haltFrom === null && total / BYTES_PER_MS - leadMs >= afterMs) haltFrom = now;
    const halted = haltFrom !== null && now >= haltFrom && now < haltFrom + haltS;
    for (; seen < h.sent.length; seen++) if (item && !halted && mode !== 'none') played[item] = (played[item] || 0) + h.sent[seen].n / BYTES_PER_MS;
    if (mode === 'none' || halted || !item || !s.sentMs?.[item]) return;
    await s.onText(JSON.stringify({ type: 'playback', item_id: item, played_ms: Math.min(played[item] || 0, s.sentMs[item]) }));
  };
}

async function runCase({ replies, ack }) {
  clearPcmCache();
  const events = [], metrics = [], sent = [], terminals = [], attempts = new Map(), requested = new Set(); let t = 1000, calls = 0;
  const kindOf = new Map(replies.flatMap((phr, ri) => phr.map((k, pi) => [phraseText(ri + 1, pi + 1), k])));
  const fixed = text => text === GREETINGS.en || FILLERS.en.includes(text);
  const abortable = o => new Promise((_, rej) => o?.signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
  const h = { events, metrics, sent, now: () => t };
  const ai = {
    async transcribe() { return ''; }, async analyst() { return []; },
    async *chatStream() { const ri = calls++; for (let p = 1; p <= (replies[ri] || []).length; p++) yield phraseText(ri + 1, p) + ' '; },
    // terminals: the order in which phrases reach their final outcome (what the session's failure counter sees)
    async synthesize(text, _v, _l, o) {
      if (fixed(text)) return pcmFor(text);
      const kind = kindOf.get(text), n = (attempts.get(text) || 0) + 1; attempts.set(text, n); requested.add(text);
      if (kind === 'ok') { terminals.push({ text, good: true }); return pcmFor(text); }
      if (kind === 'slow') { await new Promise(r => setTimeout(r, 1 + (text.length % 2))); terminals.push({ text, good: true }); return pcmFor(text); }
      if (kind === 'flaky') { if (n === 1) throw aiError(); terminals.push({ text, good: true }); return pcmFor(text); }
      if (kind === 'fail') { if (n >= 2) terminals.push({ text, good: false }); throw aiError(); }
      try { await abortable(o); } catch (e) { if (n >= 2) terminals.push({ text, good: false }); throw e; } // hang: until the session's timeout aborts it
      return pcmFor(text);
    },
  };
  const s = new Session({ io: { send: e => events.push(e), sendBytes: b => sent.push({ n: b.length, t }), close: () => {} }, ai, csrf: 'tok', voice: 'asteria', model: 'prop',
    now: () => t, sleep: ms => { t += ms / 1000; return tick(); }, metric: (name, v) => metrics.push({ ...v, name }), ttsTimeout: 15 });
  h.s = s;
  const t0 = t, w0 = Date.now(), greetingMs = GREETINGS.en.length * MS_PER_CHAR, fillerMs = FILLERS.en[0].length * MS_PER_CHAR, client = browser(h, { ...ack, leadMs: greetingMs });
  const idle = () => events.some(e => e.type === 'ready') && !s.busy() && s.queue.length === 0;
  let completed = false, doneAt = null, fillers = 0, started = 0;
  await s.onText(JSON.stringify(START));
  for (let i = 0; i < 400000 && Date.now() - w0 < 6000 && !s.finished && !s.ending; i++) {
    await tick(); s.lastInput = t; // the microphone keeps streaming
    await client();
    if (idle()) {
      if (started + 1 < replies.length) { started++; fillers++; s.startReply(undefined, { filler: FILLERS.en[0], turn: 1 }); continue; }
      if (doneAt === null) doneAt = t;
      await tick(); await tick(); if (idle() && !s.ending) { completed = true; break; }
    }
  }
  for (let i = 0; i < 20 && !s.finished && s.ending; i++) await tick();
  const virtualS = t - t0, errs = events.filter(e => e.type === 'error'), end = metrics.find(m => m.name === 'session_end');
  const sentMs = sent.reduce((a, c) => a + c.n, 0) / BYTES_PER_MS, composedMs = Math.round(sentMs - (events.some(e => e.type === 'ready') ? greetingMs : 0) - fillers * fillerMs);
  const out = { selfEnded: !!s.ending && !!end && end.reason !== 'prop', reason: end?.reason, errs, completed, virtualS, sentMs, composedMs, terminals, requested: [...requested], kindOf, wallMs: Date.now() - w0,
    history: s.history.map(x => ({ ...x })), playedMs: { ...s.playedMs }, itemSentMs: { ...s.sentMs }, liveText: s.live?.text || '', startedReplies: started + 1, kinds: replies, fillers };
  if (!s.finished) await s.end(false, 'prop');
  return out;
}
// The session's failure counter, replayed over the order in which phrases reached their final outcome: +1 for a failed phrase, back to 0
// at any voiced one. Returns the index of the terminal that reached TTS_FAIL_LIMIT, or -1.
const hitsLimit = terminals => { let n = 0; for (let i = 0; i < terminals.length; i++) { n = terminals[i].good ? 0 : n + 1; if (n >= TTS_FAIL_LIMIT) return i; } return -1; };

const stats = { cases: 0, selfEnded: 0, completed: 0, hung: 0, halted: 0, noAcks: 0, maxVirtualS: 0, maxWallMs: 0 };
async function check({ exact, replies, ack }, res) {
  const flat = replies.flat(), bad = flat.filter(k => !GOOD.has(k)).length;
  stats.cases++; stats.selfEnded += res.selfEnded ? 1 : 0; stats.completed += res.completed ? 1 : 0; stats.hung += flat.includes('hang') ? 1 : 0;
  stats.halted += ack.mode === 'halt' ? 1 : 0; stats.noAcks += ack.mode === 'none' ? 1 : 0;
  stats.maxVirtualS = Math.max(stats.maxVirtualS, Math.round(res.virtualS)); stats.maxWallMs = Math.max(stats.maxWallMs, res.wallMs);
  assert.ok(res.wallMs < 5500, 'the case hit the wall-clock cap: the session stalled (virtual ' + res.virtualS.toFixed(1) + ' s)');
  const hit = hitsLimit(res.terminals);
  // 1. keeps going, or ends with a named reason and only after TTS_FAIL_LIMIT consecutive failures
  if (res.selfEnded) {
    assert.equal(res.reason, 'voice_unavailable', 'ended with an unexpected reason: ' + res.reason);
    assert.equal(res.errs.length, 1);
    assert.equal(res.errs[0].code, 'voice-unavailable');
    assert.ok(hit >= 0, 'ended without ' + TTS_FAIL_LIMIT + ' consecutive failed phrases; outcomes in order: ' + res.terminals.map(x => (x.good ? 'ok' : 'FAIL')).join(','));
    assert.ok(bad >= TTS_FAIL_LIMIT);
  } else {
    assert.equal(res.errs.length, 0, 'an error event without ending');
    assert.equal(hit, -1, TTS_FAIL_LIMIT + ' consecutive failures and the session kept talking: ' + res.terminals.map(x => (x.good ? 'ok' : 'FAIL')).join(','));
    assert.equal(res.completed, true, 'the session never finished its replies (a stall)');
  }
  if (bad < TTS_FAIL_LIMIT) assert.equal(res.selfEnded, false, 'fewer than the limit of bad phrases cannot end the session');
  // 2. delivered audio never exceeds sent audio, and the accounting matches the bytes that left
  const played = Object.values(res.playedMs).reduce((a, b) => a + b, 0), sentItems = Object.values(res.itemSentMs).reduce((a, b) => a + b, 0);
  assert.ok(played <= sentItems + 1, `played ${played} ms exceeds sent ${sentItems} ms`);
  for (const [item, ms] of Object.entries(res.playedMs)) assert.ok(ms <= (res.itemSentMs[item] || 0) + 1, item + ' played more than was sent');
  assert.ok(Math.abs(sentItems - res.sentMs) <= 1, `session counted ${sentItems} ms, ${res.sentMs} ms were sent`);
  // 3. the composed audio is exactly the phrases that were voiced (a failed phrase adds none)
  const voiced = res.requested.filter(t => GOOD.has(res.kindOf.get(t)) && res.terminals.some(x => x.text === t && x.good)).reduce((n, t) => n + t.length * MS_PER_CHAR, 0);
  if (!res.selfEnded) {
    const expect = replies.flatMap((phr, ri) => phr.map((k, pi) => (GOOD.has(k) ? phraseText(ri + 1, pi + 1).length * MS_PER_CHAR : 0))).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(res.composedMs - expect) <= 25, `composed ${res.composedMs} ms, expected ${expect} ms`);
  } else assert.ok(res.composedMs <= voiced + 25 * (1 + res.fillers), `composed ${res.composedMs} ms is more than what was voiced (${voiced} ms)`);
  // 4. bounded virtual time: audio length plus a bounded overhead per phrase (never the 400 to 600 s stall)
  const phrases = res.requested.length + 1, bound = res.sentMs / 1000 + 4 * phrases + 2 * (ack.haltS || 0) + 10;
  assert.ok(res.virtualS <= bound, `virtual ${res.virtualS.toFixed(1)} s exceeds the bound ${bound.toFixed(1)} s (audio ${(res.sentMs / 1000).toFixed(1)} s, ${phrases} phrases)`);
  // 5. history never marks a phrase that was not voiced as heard
  const unvoiced = [...res.kindOf].filter(([, k]) => !GOOD.has(k)).map(([t]) => t);
  for (const entry of res.history) {
    if (entry.role !== 'assistant') continue;
    for (const p of unvoiced) { let from = 0, at; while ((at = entry.content.indexOf(p, from)) >= 0) { assert.ok(entry.content.startsWith(MARK, at + p.length), 'an unvoiced phrase is in history without the not-voiced mark: ' + JSON.stringify(entry.content)); from = at + p.length; } }
  }
  for (const p of unvoiced) assert.ok(!res.liveText.includes(p), 'the live (heard) text holds an unvoiced phrase');
}

test('property: exact failure counting (ok / fail phrases): the session ends if and only if TTS_FAIL_LIMIT failed phrases came in a row', async () => {
  await forAll('voice stops exact', r => { let c; do c = gen(r); while (!c.exact); return c; }, async c => { await check(c, await runCase(c)); }, { seed: 5101, runs: 120 });
});

test('property: mixed outcomes (ok, fail, fail-once, slow, hung) and ack patterns (normal, none, halted): ends only for a named reason after the limit, audio exact, time bounded', async () => {
  await forAll('voice stops mixed', r => { let c; do c = gen(r); while (c.exact); return c; }, async c => { await check(c, await runCase(c)); }, { seed: 5102, runs: 120 });
});

test('the voice-stops property run was not vacuous: sessions ended, completed, hung, halted and ran without acknowledgements', () => {
  console.log('# voice-stops property stats ' + JSON.stringify(stats));
  assert.ok(stats.selfEnded >= 10 && stats.completed >= 30 && stats.hung >= 5 && stats.halted >= 20 && stats.noAcks >= 10, JSON.stringify(stats));
});
