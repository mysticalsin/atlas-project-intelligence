// Swarm session simulator (test helper, not a test file). Drives ONE real Session (src/session.js) through a scripted, fault-injecting
// world on a single virtual clock: the Session's sleep(), and every setTimeout / setInterval it or the Analyst arms (node:test mock
// timers), advance together, so a case replays exactly from its JSON. The world is a modelled browser (a 350 ms ring that drops the
// oldest audio on overflow, starts at 60 ms buffered, reports the last played item at most every 80 ms, flushes on clear_audio, can
// halt like a suspended AudioContext, can send no reports at all), a microphone (consultant speech, quiet, ATLAS's own echo, stalls,
// bad frames, bursts) and fake providers whose calls can be ok, slow, failing, hanging (until the Session aborts them) or dripping.
// Out-of-band events mirror worker.js: a socket close calls end(false, 'socket_close'), a newer window calls fail(...) through the
// slot, a SCIM lockout calls fail(...). No network, no provider, no secrets.
//
// runCase(c) returns { findings, stats }. A finding is { code, at, detail }: an invariant the run broke (see INVARIANTS).
import { mock } from 'node:test';
import { Session, clearPcmCache } from '../src/session.js';
import { phaseTransition } from '../src/session-phase.js';
import { GREETINGS, FILLERS } from '../src/languages.js';

export const INVARIANTS = {
  exception: 'onText / onBinary threw (worker.js would turn it into a failed session)',
  unhandled: 'a promise rejection nobody handled',
  machine_rejected: 'a lifecycle or echo-gate machine rejected an event the session sent it',
  phase_edge: 'the phase moved along an edge the lifecycle table does not have',
  audio_outside_open: 'audio was sent while the phase was not open',
  audio_after_stop: 'audio was sent after audio_stopped',
  played_ahead: 'an item counts more played audio than was sent (or a negative amount)',
  sent_mismatch: 'the per-item sent accounting or spokenMs differs from the bytes that left',
  barge_in_missed: 'an utterance began while ATLAS was audible (not the protected greeting) and her audio was not cleared',
  echo_gate_overreach: 'an utterance that began after her audio had been silent for 0.6 s (browser and server) was judged possible echo',
  talk_over: 'her audio (not the protected greeting) kept going out over the consultant\'s continuous speech longer than a barge-in takes',
  event_after_ended: 'an event other than a late quality note was sent after ended',
  double_terminal: 'ended, close or error was sent more than once',
  cap_not_enforced: 'the session was still open past the interview limit',
  not_closed: 'the session never reached closed',
  mic_silence_not_enforced: 'no microphone frame for more than 13 s and the session stayed open',
  stuck: 'after the world healed and went quiet, the session did not come back to listening',
  no_service: 'after the world healed, a new consultant turn got no audible reply',
};

const BPS = 48000;
const QUIET = 0.001;
const tone = (amp, bytes) => {
  const n = bytes >> 1, pcm = new Uint8Array(n * 2), dv = new DataView(pcm.buffer);
  for (let i = 0; i < n; i++) dv.setInt16(i * 2, Math.trunc(amp * 32767 * Math.sin(2 * Math.PI * 180 * i / 24000)), true);
  return pcm;
};
const FRAMES = new Map();
const frameFor = (amp, bytes) => { const k = Math.round(amp * 1e4) / 1e4 + ':' + bytes; let f = FRAMES.get(k); if (!f) FRAMES.set(k, f = tone(amp, bytes)); return f; };
const peak = pcm => { // the loudest 20 ms frame of an utterance (RMS, 0..1): consultant speech, echo, or a click
  let best = 0;
  for (let o = 0; o + 2 <= pcm.length; o += 960) {
    const n = Math.min(960, pcm.length - o) >> 1, dv = new DataView(pcm.buffer, pcm.byteOffset + o, n * 2); let s = 0;
    for (let i = 0; i < n; i++) { const x = dv.getInt16(i * 2, true); s += x * x; }
    best = Math.max(best, Math.sqrt(s / Math.max(1, n)) / 32768);
  }
  return best;
};
const abortable = signal => new Promise((_, rej) => {
  const fail = () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  if (signal?.aborted) fail(); else signal?.addEventListener('abort', fail, { once: true });
});
const aiError = () => Object.assign(new Error('provider failure'), { name: 'AiError', code: 3040 });
const CONSULTANT = [
  'We cut triage time by about forty percent across three regional support teams after the rollout.',
  'I owned the migration plan and the rollout budget, and I convinced the operations lead to adopt it.',
  'No.', 'Yes, exactly.', 'and then we', 'What do you mean by baseline?', 'The baseline was measured in March and again in June by the service desk.',
  'Who owned the rollout budget? I owned the rollout budget.', 'It is confidential, I cannot share the customer name.',
];
const FRENCH = 'Nous avons réduit le temps de tri de quarante pour cent dans trois équipes.';

// A virtual clock: integer milliseconds. sleep() and the mocked timers fire in time order.
function clock() {
  let ms = 0, seq = 0; const q = [];
  const c = {
    get ms() { return ms; }, now: () => 1000 + ms / 1000,
    sleep: x => new Promise(r => { q.push({ at: ms + Math.max(0, Math.ceil(Number(x) || 0)), r, seq: seq++ }); }),
    pending: () => q.length,
    async advanceTo(target, drain) {
      for (let guard = 0; ; guard++) {
        if (guard > 200000) throw new Error('livelock: more than 200000 wake-ups before ' + target + ' ms');
        await drain();
        let at = Infinity;
        for (const x of q) if (x.at < at) at = x.at;
        if (at > target) break;
        if (at > ms) { mock.timers.tick(at - ms); ms = at; }
        const due = q.filter(x => x.at === at).sort((a, b) => a.seq - b.seq); // every sleeper of this instant, in the order they slept
        for (const x of due) q.splice(q.indexOf(x), 1);
        for (const x of due) x.r();
      }
      if (target > ms) { mock.timers.tick(target - ms); ms = target; }
      await drain();
    },
  };
  return c;
}
const drain = () => new Promise(r => setImmediate(r)); // one macrotask turn: every microtask chain that does not wait on a timer settles

// Mocked setTimeout / setInterval for one case. node:test MockTimers.reset() empties its queue without clearing the removed timers'
// priorityQueuePosition, so a clearTimeout(oldTimer) from a call left over from an earlier case would remove whichever timer of
// THIS case now sits at that index (it silently removed the session's watch() interval). A case may clear only its own timers.
function isolateTimers() {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const mine = new WeakSet(), g = globalThis, [st, si, ct, ci] = [g.setTimeout, g.setInterval, g.clearTimeout, g.clearInterval];
  const own = make => (...a) => { const t = make(...a); mine.add(t); return t; };
  const only = clear => t => { if (t && typeof t === 'object' && mine.has(t)) clear(t); };
  Object.assign(g, { setTimeout: own(st), setInterval: own(si), clearTimeout: only(ct), clearInterval: only(ci) });
}

// The modelled browser output path (voice-client.js + voice-worklet.js), in milliseconds of audio.
class Browser {
  constructor(acks) { Object.assign(this, { acks, ring: [], count: 0, playing: false, consumed: new Map(), lastPlayed: null, outputItem: null, dropped: 0, lastAck: -1e9, halted: false, playedAt: -1e9, clockMs: 0 }); }
  audio(ms) { // a binary message: tagged with the item of the last audio_turn, dropping the oldest on overflow (ring = 350 ms)
    this.ring.push({ item: this.outputItem, ms }); this.count += ms;
    while (this.count > 350 + 1e-9) { const head = this.ring[0], cut = Math.min(head.ms, this.count - 350); head.ms -= cut; this.count -= cut; this.dropped += cut; if (head.ms <= 1e-9) this.ring.shift(); }
  }
  flush() { this.ring = []; this.count = 0; this.playing = false; }
  play(dt) {
    if (this.halted) return;
    if (!this.playing && this.count >= 60) this.playing = true;
    let left = dt;
    while (this.playing && left > 1e-9 && this.ring.length) {
      const head = this.ring[0], take = Math.min(head.ms, left);
      head.ms -= take; this.count -= take; left -= take;
      if (head.item) { this.lastPlayed = head.item; this.consumed.set(head.item, (this.consumed.get(head.item) || 0) + take); }
      if (take > 0) this.playedAt = this.clockMs;
      if (head.ms <= 1e-9) this.ring.shift();
    }
    if (!this.count) this.playing = false;
  }
  audible() { return this.playing && this.count > 0; }
  report(nowMs) { // at most one per 80 ms, while the worklet runs and an item has played
    if (this.acks === 'none' || this.halted || !this.lastPlayed || nowMs - this.lastAck <= 80) return null;
    this.lastAck = nowMs;
    return { type: 'playback', item_id: this.lastPlayed, played_ms: Math.round(this.consumed.get(this.lastPlayed) * 1000) / 1000 };
  }
}

// Picks a provider behaviour for the n-th call from a plan: the list, then `rest`, or 'ok' once the world healed.
const planned = (plan, n, healed) => healed ? 'ok' : (plan?.list?.[n] ?? plan?.rest ?? 'ok');

// One random case (r: the seeded PRNG of test/prop.js). Mostly an ordinary interview, with griefing sprinkled in. A lethal case may
// also end the session from the client side (End, Discard, a second start, garbage, a close, a newer window, a lockout, a bad frame, a
// burst over the realtime budget, a 12 s microphone stall); the others only grief it, so most of them live on past the heal and the
// liveness check runs (without the split about one case in five reached it).
export function genCase(r, over = {}) {
  const plan = (pairs, n) => ({ list: r.array(rr => rr.weighted(pairs.map(([w, k]) => [w, k])), n, n) });
  const lethal = r.bool(0.4), healAt = r.int(20, 70), script = [];
  for (let t = r.float(0.5, 6); t < healAt;) {
    const roll = lethal ? r.next() : r.next() * 0.9;
    if (roll < 0.62) { const dur = r.weighted([[3, r.float(0.05, 0.4)], [6, r.float(0.6, 4)], [1, r.float(4, 9)]]); script.push({ kind: 'speak', at: +t.toFixed(3), dur: +dur.toFixed(3), amp: +r.float(0.15, 0.5).toFixed(3) }); t += dur + r.weighted([[3, r.float(0.1, 1)], [5, r.float(1, 4)], [2, r.float(4, 9)]]); continue; }
    if (roll < 0.72) script.push({ kind: 'halt', at: +t.toFixed(3), dur: +r.float(0.2, 4).toFixed(3) });
    else if (roll < 0.78) script.push({ kind: 'micStall', at: +t.toFixed(3), dur: +r.weighted([[4, r.float(0.3, 4)], [lethal ? 1 : 0, r.float(12.5, 15)]]).toFixed(3) });
    else if (roll < 0.9) script.push({ kind: 'client', at: +t.toFixed(3), msg: r.weighted([[3, 'bogusAck'], [3, 'staleAck'], [2, 'bigAck'], ...(lethal ? [[1, 'start'], [1, 'unknown'], [1, 'end'], [1, 'discard']] : [])]) });
    else if (roll < 0.93) script.push({ kind: 'client', at: +t.toFixed(3), raw: r.pick(['{', '[]', 'null', '{"type":"end","x":1}', '{"type":"playback","item_id":"agent-1","played_ms":-5,"x":1}']) });
    else if (roll < 0.95) script.push({ kind: r.pick(['close', 'replace', 'lockout']), at: +t.toFixed(3) });
    else if (roll < 0.97) script.push({ kind: 'badFrame', at: +t.toFixed(3), len: r.pick([0, 1, 3, 3842]) });
    else script.push({ kind: 'burst', at: +t.toFixed(3), n: r.int(40, 400) });
    t += r.float(0.2, 3);
  }
  return {
    maxSeconds: r.pick([120, 150, 200]), speakingLimit: r.pick([30, 60, 600]), capture: r.bool(0.8), admin: r.bool(0.1), french: r.bool(0.2),
    memory: r.weighted([[6, 'none'], [2, 'fast'], [1, 'slow'], [1, 'hang']]), gap: r.weighted([[17, false], [1, 'ok'], [1, 'none'], [1, 'slow']]),
    turnModel: r.weighted([[4, 'none'], [1, 'sure'], [1, 'unsure'], [1, 'unfinished'], [1, 'hang'], [1, 'throw'], [2, 'mixed']]),
    acks: { mode: r.weighted([[8, 'acks'], [2, 'none']]) }, echo: r.bool(0.35) ? +r.float(0.02, 0.06).toFixed(3) : 0,
    msPerChar: r.int(6, 18), frameBytes: r.weighted([[7, 960], [2, 1920], [1, 3840]]), healAt, script,
    stt: plan([[12, 'ok'], [1, 'fail'], [0.5, 'hang'], [1.5, 'slow'], [1, 'french'], [0.3, 'weird'], [2, 'parrot']], r.int(0, 12)),
    talker: plan([[12, 'ok'], [1, 'failBefore'], [1, 'failAfter'], [0.5, 'hang'], [0.5, 'empty'], [0.7, 'slow'], [0.3, 'drip'], [1, 'end'], [0.4, 'endq'], [0.3, 'markup']], r.int(0, 12)),
    tts: plan([[14, 'ok'], [1, 'fail'], [1.5, 'flaky'], [0.3, 'hang'], [0.5, 'slow']], r.int(0, 30)),
    analyst: plan([[8, 'ok'], [1, 'fail'], [0.6, 'hang']], r.int(0, 8)), report: plan([[6, 'ok'], [1, 'fail'], [1, 'hang']], 2),
    ...over,
  };
}

export async function runCase(c, { trace = null } = {}) {
  clearPcmCache();
  isolateTimers();
  const findings = [], seen = new Set(), stats = { frames: 0, bytes: 0, replies: 0, events: 0, turns: 0 };
  const clk = clock(), now = clk.now;
  const log = (...x) => { if (trace) trace.push((clk.ms / 1000).toFixed(3) + ' ' + x.join(' ')); };
  const find = (code, detail = '') => { log('FINDING', code, detail); if (seen.has(code)) return; seen.add(code); findings.push({ code, at: Math.round(clk.ms) / 1000, detail: String(detail).slice(0, 300) }); };
  const onUnhandled = e => find('unhandled', e?.stack || e);
  process.on('unhandledRejection', onUnhandled);
  const browser = new Browser(c.acks?.mode === 'none' ? 'none' : 'acks');
  const events = [], calls = { stt: 0, talker: 0, tts: 0, analyst: 0, turn: 0, report: 0 };
  let healed = false, ended = 0, closes = 0, errors = 0, audioStopped = false, s = null, lastAgentText = '';
  const ttsTries = new Map();
  const healAt = (c.healAt ?? 60) * 1000;

  // ---- fake providers ---------------------------------------------------------------------------------------------------------------
  const ai = {
    async transcribe(pcm) {
      const kind = planned(c.stt, calls.stt++, healed), p = peak(pcm);
      const text = p >= 0.1 ? (c.say?.[calls.stt % (c.say.length || 1)] ?? CONSULTANT[calls.stt % CONSULTANT.length]) : p >= 0.012 ? lastAgentText : '';
      if (kind === 'fail') { await clk.sleep(200); throw aiError(); }
      if (kind === 'hang') return new Promise(() => {}); // only the session's own STT timeout ends it
      if (kind === 'slow') await clk.sleep(2500); else await clk.sleep(150);
      if (kind === 'french') return { text: p >= 0.1 ? FRENCH : text, language: 'fr' };
      if (kind === 'weird') return { text: 42 };
      if (kind === 'parrot' && p >= 0.1) { const q = (lastAgentText.match(/[^.?!]*\?/g) || ['']).at(-1).trim(); return { text: q ? 'Yes, ' + q + ' I can answer that.' : text, language: 'en' }; } // their answer reuses her question's words
      return { text, language: 'en' };
    },
    async *chatStream(messages, o = {}) {
      const kind = planned(c.talker, calls.talker++, healed), n = calls.talker;
      const ask = `Reply ${n} wants to know which baseline you measured, and who signed it off?`;
      const body = [`Thanks for that, reply ${n} picks up the thread you started there. `, ask];
      if (kind === 'failBefore') { await clk.sleep(100); throw aiError(); }
      if (kind === 'hang') { await abortable(o.signal); return; }
      if (kind === 'empty') return;
      if (kind === 'slow') await clk.sleep(12000); else await clk.sleep(300);
      const words = kind === 'end' ? [`Thank you for sharing all of this, reply ${n} closes here. `, '[[END]]'] : kind === 'endq' ? [ask + ' ', '[[END]]'] : kind === 'markup' ? ['**', ' - ', '`` '] : body;
      for (const [i, w] of words.entries()) {
        if (kind === 'failAfter' && i === 1) throw aiError();
        if (kind === 'drip') await clk.sleep(9000); else await clk.sleep(40);
        for (const piece of w.split(/(?<= )/)) yield piece;
      }
    },
    async synthesize(text, _voice, _lang, o = {}) {
      calls.tts++;
      const fixed = text === GREETINGS.en || FILLERS.en.includes(text) || text === GREETINGS.fr || FILLERS.fr.includes(text);
      const kind = fixed ? 'ok' : planned(c.tts, calls.tts, healed), tries = (ttsTries.get(text) || 0) + 1; ttsTries.set(text, tries);
      if (kind === 'fail') { await clk.sleep(50); throw aiError(); }
      if (kind === 'flaky' && tries === 1) { await clk.sleep(50); throw aiError(); }
      if (kind === 'hang') { await abortable(o.signal); return new Uint8Array(0); }
      await clk.sleep(kind === 'slow' ? 5000 : 80);
      if (o.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      return new Uint8Array(Math.max(150, Math.round(text.length * (c.msPerChar ?? 12))) * 48).fill(1); // a spoken word is never shorter than 150 ms
    },
    async analyst() {
      const kind = planned(c.analyst, calls.analyst++, healed);
      if (kind === 'hang') return new Promise(() => {});
      if (kind === 'fail') throw aiError();
      await clk.sleep(400); return [];
    },
    async report() {
      const kind = planned(c.report, calls.report++, healed);
      if (kind === 'hang') return new Promise(() => {});
      if (kind === 'fail') throw aiError();
      await clk.sleep(500); return JSON.stringify({ headline: 'Synthetic', summary: 'Synthetic.' });
    },
    speaks: lang => lang === 'en' || (c.french && lang === 'fr'),
  };
  if (c.turnModel && c.turnModel !== 'none') ai.turnComplete = async () => {
    const kind = c.turnModel === 'mixed' ? ['sure', 'unsure', 'unfinished', 'hang', 'throw'][calls.turn++ % 5] : c.turnModel;
    if (kind === 'hang') return new Promise(() => {});
    if (kind === 'throw') throw aiError();
    await clk.sleep(60);
    return kind === 'sure' ? { complete: true, probability: 0.95 } : kind === 'unsure' ? { complete: true, probability: 0.5 } : { complete: false, probability: 0.9 };
  };
  const memory = c.memory === 'fast' ? async () => { await clk.sleep(100); return 'PRIVATE MEMORY: synthetic earlier note'; }
    : c.memory === 'slow' ? async () => { await clk.sleep(2000); return ''; } : c.memory === 'hang' ? () => new Promise(() => {}) : null;
  const gaps = c.gap ? async () => { await clk.sleep(c.gap === 'slow' ? 4000 : 100); return c.gap === 'none' ? null : { asks: [{ id: 'a1', field: 'outcome', ask: 'What changed for the service desk, in numbers?' }, { id: 'a2', field: 'evidence', ask: 'What supports that figure?' }] }; } : null;

  // ---- the session, with worker.js-style io --------------------------------------------------------------------------------------
  let bytesSent = 0, stepHerBytes = 0, overlapMs = 0, micAtSend = -1e9, micAtPlay = -1e9;
  const io = {
    send(e) {
      stats.events++;
      if (ended && !['quality', 'quality_warning'].includes(e.type)) find('event_after_ended', e.type);
      if (e.type === 'ended') { if (++ended > 1) find('double_terminal', 'ended x' + ended); }
      if (e.type === 'error') { if (++errors > 1) find('double_terminal', 'error x' + errors); }
      if (e.type === 'audio_stopped') audioStopped = true;
      if (e.type === 'audio_turn') browser.outputItem = e.item_id;
      // a flush drops what the browser held: as the gate does for a cut, count that unplayed lead as if it could still have played
      if (e.type === 'clear_audio') { if (browser.count > 0) micAtPlay = Math.max(micAtPlay, s.bytesIn + browser.count * 48); browser.flush(); }
      if (e.type === 'agent_text') lastAgentText = (lastAgentText + e.text).slice(-400);
      events.push({ at: clk.ms, type: e.type, ...(e.type === 'error' ? { code: e.code } : {}) });
      if (trace && e.type !== 'quality') log('event', e.type, e.item_id || e.text || e.message || '', 'phase', s?.phase, 'gen', s?.gen);
    },
    sendBytes(b) {
      if (s.phase !== 'open') find('audio_outside_open', 'phase ' + s.phase);
      if (audioStopped) find('audio_after_stop');
      const d = s.turnDetector;
      if (!s.greetingPlaying()) stepHerBytes += b.length; // composed speech (or an acknowledgement), not the protected greeting
      if (trace && (s.currentItem !== io.lastItem || d.active !== io.lastActive)) { io.lastItem = s.currentItem; io.lastActive = d.active; log('audio', s.currentItem, 'active', d.active, 'spoken', d.spoken.toFixed(2), 'greeting', s.greetingPlaying(), 'protected', s.protectedItem, s.protectedMs); }
      bytesSent += b.length; stats.bytes += b.length; browser.audio(b.length / 48); micAtSend = s.bytesIn;
    },
    close() { if (++closes > 1) find('double_terminal', 'close x' + closes); },
  };
  const metrics = [];
  s = new Session({ io, ai, csrf: 'tok', voice: 'asteria', model: 'sim', admin: !!c.admin, maxSeconds: c.maxSeconds, speakingLimit: c.speakingLimit, memory, gaps,
    now, sleep: clk.sleep, metric: (name, v) => { metrics.push({ ...v, error: v.name, name, at: clk.ms }); // an error's own name must not overwrite the metric's
      if (name === 'machine_rejected') find('machine_rejected', JSON.stringify(v)); } });
  // Every write of the phase is checked against the lifecycle table (go() is the only writer; a skipped check would hide an edge).
  let phaseNow = s.phase;
  Object.defineProperty(s, 'phase', { configurable: true, enumerable: true, get: () => phaseNow, set: v => {
    if (v !== phaseNow) { let ok = false; for (const t of ['begin', 'open', 'end', 'finish']) { const r = phaseTransition(phaseNow, { type: t }); if (r.ok && r.phase === v) ok = true; } if (!ok) find('phase_edge', phaseNow + ' -> ' + v); }
    phaseNow = v;
  } });
  if (trace) { const play = s.play.bind(s); s.play = (type, v = {}) => { const from = s.playback.phase, ok = play(type, v); if (s.playback.phase !== from || !ok) log('gate', from, '->', s.playback.phase, type, ok ? '' : 'REJECTED', 'ackStalled', s.ackStalled); return ok; }; }
  const call = (fn, what) => { try { const r = fn(); if (r?.catch) r.catch(e => find('unhandled', what + ': ' + (e?.stack || e))); } catch (e) { find('exception', what + ': ' + (e?.stack || e)); } };
  const checkAccounting = () => {
    let sent = 0;
    for (const [item, ms] of Object.entries(s.sentMs)) { sent += ms; const p = s.playedMs[item] || 0; if (p < 0 || ms < 0 || p > ms + 1) find('played_ahead', `${item}: played ${p} sent ${ms}`); }
    for (const [item, p] of Object.entries(s.playedMs)) if (!(item in s.sentMs) && p > 1) find('played_ahead', `${item}: played ${p}, never sent`);
    if (Math.abs(sent - bytesSent / 48) > 1 || Math.abs(s.spokenMs - bytesSent / 48) > 1) find('sent_mismatch', `sentMs ${sent} spokenMs ${s.spokenMs} bytes/48 ${bytesSent / 48}`);
  };

  // ---- the script ------------------------------------------------------------------------------------------------------------------
  const frameBytes = c.frameBytes || 960, frameMs = frameBytes / 48, STEP = 20; // the world moves in 20 ms steps; the microphone sends a frame every frameMs
  const speech = (c.script || []).filter(x => x.kind === 'speak');
  const stalls = (c.script || []).filter(x => x.kind === 'micStall');
  const halts = (c.script || []).filter(x => x.kind === 'halt');
  const discrete = (c.script || []).filter(x => !['speak', 'micStall', 'halt'].includes(x.kind)).sort((a, b) => a.at - b.at);
  const ampAt = ms => { for (const x of speech) if (ms >= x.at * 1000 && ms < (x.at + x.dur) * 1000) return x.amp; return null; };
  const startMsg = { type: 'start', consent: true, csrf: 'tok', voice: 'asteria', capture: c.capture !== false, language: 'en',
    project: { title: 'Project Falcon (synthetic)', role: 'Designer', sector: 'Insurance', stage: 'Pilot', answers: [] }, ...(c.gap ? { gap: 'ab'.repeat(16) } : {}) };
  const CLIENT = { end: { type: 'end' }, discard: { type: 'discard' }, start: startMsg, unknown: { type: 'dance' }, bogusAck: { type: 'playback', item_id: 'agent-999', played_ms: 1 },
    staleAck: { type: 'playback', item_id: 'agent-1', played_ms: 0 }, bigAck: { type: 'playback', item_id: 'agent-1', played_ms: 1e12 } };
  call(() => s.onText(JSON.stringify(startMsg)), 'start');
  const endMs = () => (Math.max(c.maxSeconds, s.maxSeconds || 0) + (c.tailS ?? 90)) * 1000; // gap mode runs on its own (longer) limit
  let lastFrameAt = 0, nextDiscrete = 0, serviceCheck = null, quietSince = null, frameTick = 0;
  while (clk.ms < endMs()) {
    const t = clk.ms;
    if (!healed && t >= healAt) { healed = true; browser.halted = false; } // the case object is never mutated: it must replay as saved
    // out-of-band and client events due now
    while (nextDiscrete < discrete.length && discrete[nextDiscrete].at * 1000 <= t) {
      const x = discrete[nextDiscrete++];
      if (healed) continue;
      if (x.kind === 'client') call(() => s.onText(x.raw ?? JSON.stringify(CLIENT[x.msg])), 'onText ' + x.msg);
      else if (x.kind === 'close') { if (!s.finished) call(() => s.end(false, 'socket_close'), 'close'); }
      else if (x.kind === 'replace') { if (s.alive) call(() => s.fail('This interview continued in another window. Nothing was approved.', 'voice-contract', 'newest_window'), 'replace'); }
      else if (x.kind === 'lockout') call(() => s.fail('Your access was removed.', 'voice-contract', 'subject_blocked'), 'lockout');
      else if (x.kind === 'badFrame') call(() => s.onBinary(new Uint8Array(x.len)), 'badFrame');
      else if (x.kind === 'burst') { for (let i = 0; i < x.n; i++) call(() => s.onBinary(frameFor(QUIET, frameBytes)), 'burst'); lastFrameAt = t; } // frames did arrive
    }
    // the browser plays, halts, reports
    // A halt or a microphone stall is a suspended AudioContext: the one worklet that plays her audio also captures the microphone
    // and sends the playback reports, so all three stop together (the echo gate counts positions in microphone bytes for that reason).
    const stalled = !healed && stalls.some(x => t >= x.at * 1000 && t < (x.at + x.dur) * 1000);
    browser.halted = stalled || (!healed && halts.some(h => t >= h.at * 1000 && t < (h.at + h.dur) * 1000));
    browser.clockMs = t; browser.play(STEP); if (browser.playedAt === t) micAtPlay = s.bytesIn;
    const rep = c.acks?.mode === 'none' ? null : browser.report(t);
    if (rep && !s.finished) call(() => s.onText(JSON.stringify(rep)), 'ack');
    // the microphone: speech, else ATLAS's echo when the speaker is loud and there is no echo canceller, else room quiet
    const service = serviceCheck && t >= serviceCheck.at && t < serviceCheck.at + 1200;
    if (!browser.halted && !s.finished && t % frameMs === 0) {
      const a = healed ? (service ? 0.3 : null) : ampAt(t), amp = a ?? (c.echo && browser.audible() ? c.echo : QUIET);
      const d = s.turnDetector, wasActive = d.active, audible = s.audible(), greeting = s.greetingPlaying(), before = events.length;
      call(() => s.onBinary(frameFor(amp, frameBytes)), 'onBinary');
      lastFrameAt = t; stats.frames++;
      if (trace && wasActive !== d.active) log(d.active ? 'ONSET' : 'utterance-end', 'amp', amp, 'audible', audible, 'greeting', greeting, 'continuing', s.continuing, 'sttBusy', s.sttBusy, 'replyTurn', s.replyTurn, 'turns', s.turns);
      // barge-in: an utterance that begins while her audio is audible (and not the protected greeting) clears it at once
      if (!wasActive && d.active && audible && !greeting && s.phase === 'open' && !events.slice(before).some(e => e.type === 'clear_audio')) find('barge_in_missed', `at onset: continuing ${s.continuing}, replyTurn ${s.replyTurn}, turns ${s.turns}, sttBusy ${s.sttBusy}`);
      // echo gate (ATL-76 row 23): speech that began once nothing of hers had played or left for 0.6 s cannot be her echo. Measured on
      // the gate's own clock, microphone bytes (a suspended worklet stops both, and buffered audio may resume with it).
      const began = s.bytesIn - d.loud * BPS;
      if (!wasActive && d.active && s.echoable && micAtPlay <= began - 0.6 * BPS && micAtSend <= began - 0.6 * BPS) find('echo_gate_overreach', `gate ${JSON.stringify(s.playback)}, began at mic byte ${Math.round(began)} (${(t / 1000).toFixed(2)} s), last played at ${micAtPlay} (${(browser.playedAt / 1000).toFixed(2)} s), ackStalled ${s.ackStalled}, dropped ${Math.round(browser.dropped)} ms, stranded in the browser ${Math.round(browser.count)} ms, ${s.currentItem} played ${Math.round(s.playedMs[s.currentItem] || 0)} of ${Math.round(s.sentMs[s.currentItem] || 0)} ms`);
    }
    if (s.phase === 'open' && t - lastFrameAt > 13500 && t - (s.startedAt - 1000) * 1000 > 13500) find('mic_silence_not_enforced', `${(t - lastFrameAt) / 1000} s without a frame`);
    // liveness once the world healed: back to listening while quiet, then a new turn gets an audible reply
    if (healed && s.phase === 'open') {
      const idle = !s.busy() && s.stage === 'listening' && !s.turnDetector.active && s.sttBusy === 0 && !s.blip;
      if (!serviceCheck) {
        if (idle) { quietSince ??= t; if (t - quietSince > 2000) serviceCheck = { at: t, replies: s.replies, sent: bytesSent, timeUp: s.timeUp }; }
        else quietSince = null;
        if (t - healAt > 75000 && !s.timeUp && !s.wrapped) find('stuck', `stage ${s.stage}, busy ${s.busy()}, active ${s.turnDetector.active}, sttBusy ${s.sttBusy}, queue ${s.queue.length}`);
      } else if (!serviceCheck.done && t - serviceCheck.at > 45000) {
        serviceCheck.done = true;
        if (!(s.replies > serviceCheck.replies && bytesSent > serviceCheck.sent)) find('no_service', `replies ${serviceCheck.replies} -> ${s.replies}, timeUp ${s.timeUp}`);
      }
    }
    if (s.phase === 'open' && s.startedAt && now() - s.startedAt > s.maxSeconds + 2.5) find('cap_not_enforced', `${(now() - s.startedAt).toFixed(1)} s open, limit ${s.maxSeconds}`);
    checkAccounting();
    if (s.finished && ended && !clk.pending()) break;
    stepHerBytes = 0;
    try { await clk.advanceTo(t + STEP, drain); } catch (e) { find('stuck', e.message); break; }
    // Ground truth, not the detector's view: the consultant is really speaking (a scripted segment, no echo in the room to lift the
    // detector's floor) and her non-greeting audio keeps leaving. A barge-in needs 0.45 s of sustained speech, plus a frame or two.
    const speaking = !healed && !c.echo && (ampAt(t) ?? 0) >= 0.15 && !browser.halted; // a suspended worklet neither hears them nor plays her
    overlapMs = speaking && stepHerBytes > 0 && s.phase === 'open' ? overlapMs + STEP : 0;
    if (overlapMs > 450 + 2 * frameMs + 60) find('talk_over', `item ${s.currentItem}, ${overlapMs} ms over continuous speech`);
    frameTick++;
  }
  if (!s.finished) find('not_closed', 'phase ' + s.phase + ' at ' + (clk.ms / 1000).toFixed(1) + ' s');
  stats.replies = s.replies; stats.turns = s.turns; stats.endReason = metrics.find(m => m.name === 'session_end')?.reason || '';
  stats.phase = s.phase; stats.virtualS = Math.round(clk.ms) / 1000; stats.bargeIns = s.tallies.barge_ins; stats.withdrawals = s.tallies.withdrawals; stats.echo = s.tallies.echo_ignored;
  stats.served = !!serviceCheck?.done; stats.metricNames = [...new Set(metrics.map(m => m.name))];
  stats.errors = metrics.filter(m => m.error).map(m => `${m.name}:${m.error}${m.phase ? ':' + m.phase : ''}@${(m.at / 1000).toFixed(2)}`);
  stats.sentMs = Object.fromEntries(Object.entries(s.sentMs).map(([k, v]) => [k, Math.round(v)])); stats.clears = events.filter(e => e.type === 'clear_audio').map(e => e.at / 1000);
  stats.history = s.history.map(m => m.role + ': ' + m.content);
  if (!s.finished) { try { s.end(false, 'sim'); await clk.advanceTo(clk.ms + 60000, drain); } catch { /* best effort */ } }
  for (let i = 0; i < 20; i++) await drain(); // let this case's aborted calls settle under its own timers
  process.off('unhandledRejection', onUnhandled);
  mock.timers.reset();
  return { findings, stats, events: events.length };
}
