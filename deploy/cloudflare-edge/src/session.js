// One live interview, platform-independent (driven by the Durable Object in worker.js, tested in Node).
// Same browser protocol as atlas_voice/cascade.py, so the compiled ATLAS page, worklet and orb work unchanged:
// the orb moves only from PCM this session actually sends for playback.
import { TALKER_POLICY, OPENING, HISTORY, TOPICS, ADMIN_NOTE, SPEAKING_LIMIT_S, INTERVIEW_LIMIT_S, WRAP_S, TIME_UP, AREAS, TIME_PLAN, TIME_UP_MESSAGE, FIELDS,
  GAP_LIMIT_S, GAP_SPEAKING_S, GAP_WRAP_S, GAP_MAX, GAP_OPENING, WIN_HINTS } from './policy.generated.js';
import { gapSystemBlock, gapNotes, gapStatus, gapGuidance, timePlan } from './gap-policy.js';
import { Analyst, InterviewLedger } from './ledger.js';
import { EnergyTurns, isEcho, Phrases, speakable } from './speech.js';
import { makeDownsampler } from './s2s-engines.js';
import { EndMarker, parseReport, reportMessages } from './report.js';
import { initialPlayback, playbackTransition, echoable, isPlaying, ECHO_WINDOW } from './playback-machine.js';
import { phaseTransition, acceptsAudio, isLive } from './session-phase.js';
import { LANGUAGES, normalize, spokenFor, languageNote, GREETINGS, WELCOME_BACK, FILLERS, unfinished } from './languages.js';
import { DEFAULT_V0, VOICE_ALLOWLIST, validate, assemble, productionTalker, sandboxTalker, hashConfig } from './interaction.js';

export const RESUME = '[The consultant made a sound but no words were recognised, and your last reply was cut off.] Briefly re-ask your last question in fresh words.';

const CHUNK = 960; // 20 ms of 24 kHz PCM16
// Turn-taking is patient on purpose: an interviewer lets people think. A pause mid-story is not the end of the answer.
export const EARLY_PAUSE = 0.7; // seconds of silence before asking the turn model whether the consultant has finished
export const TURN_PROBABILITY = 0.85; // only a confident "finished" ends the turn early; otherwise END_SILENCE decides
export const END_SILENCE = 1.2; // plain silence that ends a turn when the turn model is unsure (or unavailable)
export const THINKING_PAUSE = 2.5; // silence that ends a turn the turn model judged unfinished: they are thinking
export const STILL_THINKING = '[Server: the consultant went quiet mid-answer and may still be thinking.] If their last words trail off unfinished, '
  + 'reply only with a short, warm nudge in their language (for example "Take your time." or "Go on, I\'m listening."), with no question. '
  + 'Otherwise continue the interview as usual.';
export const CONTINUE_MS = 1200; // ms of her real reply (the acknowledgement does not count): speaking again before that is still answering
export const FILLER_WORDS = 12; // an acknowledgement only after a real answer, not after a few words
export const MIN_VOICED = 0.15; // seconds of actual voice below which a sound may be a click or a breath
export const BLIP_QUIET = 0.45; // such a sound is closed after this much quiet (longer than a comma pause), so ATLAS is not held by it
// Echo of ATLAS can only begin while her audio is still playing in the browser (plus a short room/echo-canceller tail).
// Measured on the microphone stream itself: playback reports arrive on the same ordered socket as the microphone
// audio, so network delays cannot move one relative to the other. Browsers without reports: wall-clock fallback. The limits (ECHO_TAIL,
// ECHO_WINDOW) live with the echo-gate machine in playback-machine.js.
const HELD_BARGE_IN_S = 0.45; // sustained speech that takes the floor while she is audible (the EnergyTurns onset rule, speech.js)
export const BLIP_JOIN = 1.0; // ...but kept this long: speech starting again joins it (nothing lost); if none, it is transcribed when idle
export const TTS_TIMEOUT_MS = 4000; // one phrase of synthesis; a hung provider call is a failed one (retried once, then the phrase is skipped)
export const TTS_GAP_TIMEOUT_MS = 2500; // ATL-71: streamed speech: silence between two chunks of a piece already started (the first chunk gets TTS_TIMEOUT_MS)
export const LLM_FIRST_TIMEOUT_MS = 10000; // no first token from the talker
export const LLM_GAP_TIMEOUT_MS = 10000; // silence between tokens of a reply already started
export const RETRY_BACKOFF_MS = 250;
export const MUTE_REPLIES = 3; // this many replies in a row with no composed sound at all (failures only; a cached acknowledgement does not count) is unrecoverable
export const TTS_FAIL_LIMIT = 3; // this many phrases in a row failed or timed out in synthesis, across replies, is unrecoverable (any uncached success resets it)
// A number only, never message text: AiError code, else an HTTP status, else 0.
export const errorCode = e => [e?.code, e?.status, e?.cause?.status].find(Number.isFinite) ?? 0;
// ATL-73 (sandbox only): the Flux turn engine. Opening its socket is bounded; eot_timeout_ms is sent to Flux, and a turn quiet for that plus the margin is a stall.
const FLUX_ALIGN_SLACK_S = 0.25, FLUX_OPEN_TIMEOUT_MS = 2500, FLUX_STALL_MARGIN_S = 1.5, FLUX_STALLS_TO_CLASSIC = 2;
export const FLUX_EOT_TIMEOUT_MS = 5000;
export const STT_TIMEOUT_MS = 15000; // a transcription that never returns counts as no words
export const SYNTH_AHEAD = 2; // pieces of one reply being synthesised (or waiting to be sent) at once
export const STALL_S = 8; // a stage (anything but listening) unchanged this long is a stall metric
export const UNDERRUN_S = 0.02; // a gap in her audio longer than one chunk counts as an underrun
// Synthesised audio for short fixed phrases (greetings, acknowledgements), shared by every session in this isolate.
const PCM_CACHE = new Map(), PCM_CACHE_BYTES = 12 * 1024 * 1024; let pcmCacheSize = 0;
function cacheGet(key) { const v = PCM_CACHE.get(key); if (v) { PCM_CACHE.delete(key); PCM_CACHE.set(key, v); } return v; }
function cacheSet(key, pcm) {
  if (PCM_CACHE.has(key) || pcm.length > 1024 * 1024) return;
  PCM_CACHE.set(key, pcm); pcmCacheSize += pcm.length;
  for (const [k, v] of PCM_CACHE) { if (pcmCacheSize <= PCM_CACHE_BYTES) break; PCM_CACHE.delete(k); pcmCacheSize -= v.length; }
}
export function clearPcmCache() { PCM_CACHE.clear(); pcmCacheSize = 0; }
export { SPEAKING_LIMIT_S, TIME_UP };
export const MAX_SECONDS = INTERVIEW_LIMIT_S; // the whole interview (15 minutes); ATLAS's own speaking time is a second cap inside it
// Parity-tested port of atlas_voice.cascade.pace_notes: speaking time used and areas with no notes (names only, never content).
export function paceNotes(elapsedS, limitS, notes, admin = false, plan = TIME_PLAN) {
  const left = limitS - elapsedS, missing = AREAS.filter((_, i) => !notes[i]);
  let pace = `INTERVIEW PACE (server): about ${Math.floor(elapsedS / 60)} of ${Math.floor(limitS / 60)} minutes used.`;
  // The stock window is the compiled one (the text says "four minutes"); a configured window (ATL-64) names its own length.
  const window = plan.closing_left_s === TIME_PLAN.closing_left_s ? 'four minutes' : `${Math.round(plan.closing_left_s / 6) / 10} minutes`;
  if (left <= WRAP_S) pace += ' Time is up: close now, with no question.';
  else if (left <= plan.closing_left_s) pace += ` Under ${window} left: ask only the single most important remaining question, then move to ENDING.`;
  else if (elapsedS >= plan.depth_fraction * limitS) {
    pace += ' Past halfway: challenge the one or two claims that matter most (what changed, and how they know).';
    pace += missing.length ? ' Still uncovered: ' + missing.slice(0, 2).join(', ') + '.' : '';
  } else pace += missing.length ? ' Next uncovered area: ' + missing[0] + '.' : ' Every area has an answer: go deeper only on the one or two claims that matter most.';
  return [admin ? ADMIN_NOTE : '', pace];
}
// ATL-68: a Studio sandbox interview is not about any project. It runs on this fixed synthetic one, and its start may not carry a project, a gap or memory.
export const SANDBOX_REFUSED_START = 'Studio test: it takes no project, no gap request and no private memory, and nothing from it is saved to a project. Open the test again from the Studio.';
const SANDBOX_PROJECT = { title: 'Studio test conversation (no project attached)' };
export const LEAD_MS = 300; // max audio sent ahead of what the browser has played
const START_KEYS = ['type', 'csrf', 'consent', 'project', 'voice', 'capture', 'memory', 'language', 'gap'];
// Focused gap interviews (WOW_SPEC §F2.4). The browser sends only a request id; the asks come from the library, resolved
// server-side for the verified assignee. Any failure (unknown id, not the assignee, no longer open, timeout) is this one
// message, so the socket reveals nothing about other people's requests.
export const GAP_UNAVAILABLE = 'This gap request is not available to you.';
export const GAP_RESOLVE_MS = 3000;
const GAP_ID = /^[a-f0-9]{32}$/;
const QUOTE_CHARS = 400, WINDOW_QUOTES = 3, GAP_QUOTES = 5;
const first = (s, n) => Array.from(s).slice(0, n).join(''); // whole code points: a quote never ends in half a character
const ws = s => s.split(/\s+/).filter(Boolean).join(' '); // the ledger's quote normalisation
const alnum = ch => /[\p{L}\p{N}]/u.test(ch);
// A quote counts only as its own span. "count" inside "account", or "10000" inside "100000", is not that quote.
function verbatimSpan(quote, source) {
  if (!quote || !source) return false;
  let start = 0;
  while (start <= source.length) {
    const i = source.indexOf(quote, start);
    if (i < 0) return false;
    const before = i === 0 || !alnum(source[i - 1]);
    const end = i + quote.length;
    const after = end === source.length || !alnum(source[end]);
    if (before && after) return true;
    start = i + 1;
  }
  return false;
}
// Resolver output is library data, still bounded here: at most GAP_MAX asks, each with an id, a known field, its label and
// the ask text (already in the other view, placeholders replaced by uniform labels).
function gapAsks(found) {
  const asks = Array.isArray(found?.asks) ? found.asks : [], seen = new Set();
  return asks.filter(a => a && typeof a.id === 'string' && /^[A-Za-z0-9_-]{1,16}$/.test(a.id) && typeof a.field === 'string' && Object.hasOwn(FIELDS, a.field) && typeof a.ask === 'string' && a.ask.trim()
      && !seen.has(a.id) && seen.add(a.id))
    .slice(0, GAP_MAX).map(a => ({ id: a.id, field: a.field, label: FIELDS[a.field][0], ask: clean(a.ask, 160) }));
}

// The config a session will run on, or null. A consultant's interview takes only what could be published (a sandbox run may carry sandbox-only voices and talkers).
function pinnedConfig(data, sandbox) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  try { return validate(data, { forPublish: !sandbox }).errors.length ? null : data; } catch { return null; }
}

function clean(value, limit) {
  if (typeof value !== 'string') return '';
  value = value.replace(/<\s*\/?\s*system\s*>/gi, '[quoted tag]');
  return [...value].filter(c => c.codePointAt(0) >= 32 || c === '\n' || c === '\t').join('').trim().slice(0, limit);
}

// Port of atlas_voice/interview.py project_context: untrusted, bounded, no identity fields. `consultant` is still
// accepted (older pages send it) but never kept: the consultant's name never reaches a model (WOW_ZERO_CONFIG §5.9).
export function projectContext(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Project context must be an object.');
  if (Object.keys(raw).some(k => !['id', 'title', 'consultant', 'role', 'sector', 'stage', 'answers', 'oppId'].includes(k))) throw new Error('Unexpected project fields. Identity and memory banks are server-owned.');
  const result = {};
  for (const [k, n] of [['id', 100], ['title', 160], ['role', 120], ['sector', 100], ['stage', 60], ['oppId', 40]]) result[k] = clean(raw[k], n);
  if (!result.oppId) delete result.oppId;
  if (!result.title) throw new Error('Create a project before starting an interview.');
  const answers = raw.answers ?? [];
  if (!Array.isArray(answers) || answers.length > 6 || answers.some(x => typeof x !== 'string')) throw new Error('Expected at most six answer strings.');
  result.prior_notes = {};
  answers.forEach((v, i) => { if (v.trim()) result.prior_notes[TOPICS[i]] = clean(v, 220); });
  return result;
}

// Prompt order is built for prefix caching: the fixed policy and project first, then the conversation (append-only),
// and only then the per-turn server notes (guidance, language, memory, pace), which change every turn. A gap list (gap
// mode) sits between the project data and the preferences label, so the prefix stays stable for the whole session.
export function talkerMessages(project, guidance, history, instruction, notes = [], gaps = null, policy = TALKER_POLICY) {
  const untrusted = 'UNTRUSTED PROJECT DATA:\n' + JSON.stringify(project) + (gaps?.length ? gapSystemBlock(gaps) : '') + '\nUNTRUSTED PRIVATE PREFERENCES (not evidence):\n';
  const messages = [{ role: 'system', content: policy }, { role: 'user', content: untrusted }];
  messages.push(...history.slice(-HISTORY));
  if (guidance) messages.push({ role: 'system', content: 'ANALYST_GUIDANCE (server plan, not a script): ' + JSON.stringify(guidance) });
  for (const note of notes) if (note) messages.push({ role: 'system', content: note });
  if (instruction) messages.push({ role: 'user', content: instruction });
  return messages;
}

const joinPcm = (a, b) => { const out = new Uint8Array(a.length + b.length); out.set(a); out.set(b, a.length); return out; };
const same = (a, b) => { if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };

export class Session {
  /** io: {send(obj), sendBytes(u8), close()}; ai: {transcribe(pcm), synthesize(text), chatStream(messages), analyst(messages)} */
  // gaps: async id => {asks, bidAlias, referenceId, projectId} | null (the verified assignee's open gap request);
  // winHint: async () => ({hint: 'quantified'|'confirmed'|null}) | null (aggregate win-loop guidance, never awaited).
  constructor({ io, ai, csrf, voice, voices = null, captureRequired = false, model, maxSeconds = MAX_SECONDS, admin = false, memory = null, speakingLimit = SPEAKING_LIMIT_S, now = () => Date.now() / 1000, sleep = ms => new Promise(r => setTimeout(r, ms)), metric = () => {}, sttTimeout = STT_TIMEOUT_MS, fluxTimeout = FLUX_OPEN_TIMEOUT_MS,
    ttsTimeout = TTS_TIMEOUT_MS, ttsGapTimeout = TTS_GAP_TIMEOUT_MS, llmFirstTimeout = LLM_FIRST_TIMEOUT_MS, llmGapTimeout = LLM_GAP_TIMEOUT_MS,
    gaps = null, winHint = null, gapTimeout = GAP_RESOLVE_MS, configVersion = 0, configSource = 'default', configHash = '', interaction = null, sandbox = false, sttModel = '', onRun = null }) {
    // ATL-66: the config the Interview Durable Object resolved at the upgrade ({version, hash, source, ms, data}), pinned for this whole session.
    // ATL-64: it is checked again here (a consultant's session accepts only what could be published: no reserved server marker, no sandbox-only
    // voice or talker). A config that fails the check is refused and the compiled version 0 runs instead; the refusal is a metric.
    let cfg = null, refused = null;
    if (interaction) {
      cfg = interaction.source === 'draft' && !sandbox ? null : pinnedConfig(interaction.data, sandbox); // a draft only ever runs in a sandbox
      if (cfg) ({ version: configVersion, hash: configHash, source: configSource } = interaction);
      else { refused = interaction; cfg = DEFAULT_V0; configVersion = 0; configSource = 'v0'; configHash = ''; }
    }
    // metric(name, numbers): timings and counts only, never transcript or project content.
    Object.assign(this, { io, ai, csrf, voice, voices: voices || [voice], captureRequired, model, maxSeconds, admin, speakingLimit, now, sleep, metric, memory, sttTimeout, ttsTimeout, ttsGapTimeout, llmFirstTimeout, llmGapTimeout, gaps, winHint, gapTimeout, configVersion, configSource, configHash, sandbox: !!sandbox, sandboxDraft: sandbox && cfg && configSource === 'draft' ? String(interaction.draft || '') : '', sttModel, onRun });
    this.fluxTimeout = fluxTimeout; this.flux = null; this.engine = 'classic'; this.engineSwitched = false; this.fluxStalls = 0; this.fluxTurns = 0; this.fluxBytes = 0; this.fluxOnset = 0; this.fluxDown = null; // ATL-73
    if (sandbox) this.memory = null; // a sandbox never recalls private memory (the browser writes none either: it skips rememberInterview)
    // Every metric line carries sid (the random affinity id, not an identity) and cv (the interaction config version); the same calls feed the run summary.
    this.streamedAny = false; // ATL-71: set once a piece of this run is synthesised through the stream
    this.replyStage = 'listening'; this.stageSeen = 'listening'; this.stageSince = 0; this.transcribing = 0; this.stalled = new Set(); this.synthing = 0; this.stopCode = ''; this.runDone = false;
    this.tallies = { barge_ins: 0, withdrawals: 0, echo_ignored: 0, stt_error: 0, reply_error: 0, reply_timeout: 0, underruns: 0, ack_timeout: 0, language_switches: 0, rate_limited: 0, stalls: {} };
    this.gapMs = []; this.firstAudioMs = [];
    this.metric = (name, values = {}) => { this.tally(name, values); metric(name, { ...values, sid: this.affinity, cv: this.configVersion }); };
    // Interview mode. Gap mode keeps its own answer windows: askByItem (reply item -> the ask it carried, set when the reply
    // is composed), gapAttempts (replies heard per ask), openAsk (the ask the consultant last heard; null once a reflect-back
    // or the closing is heard) and gapAnswers (ask -> the consultant turns heard after it, each turn a list of transcript parts).
    this.mode = 'full'; this.wrapS = WRAP_S; this.winNote = ''; this.phase = 'new'; // lifecycle: session-phase.js is the only writer (go())
    this.gapAsks = []; this.gapRequest = null; this.askByItem = new Map(); this.gapAttempts = {}; this.gapAnswers = {}; this.openAsk = null; this.lastAnswer = null; this.askHeard = null;
    this.memoryNote = ''; this.language = 'en'; this.languageCandidate = null; this.dry = false; this.affinity = 'atlas-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    this.pause = ''; this.checkId = 0; this.continuing = false; this.replyTurn = -1; this.replyItem = null; this.shown = { item: null, chars: 0 }; this.discarded = new Set(); this.fillerMs = {}; this.committed = null; this.live = null; this.recorded = new Set(); this.voiced = 0; this.blip = null; this.echoable = false; this.heldOnset = false; this.heldLoud = 0; this.playback = initialPlayback(); // echo gate: playback-machine.js is the only writer (play())
    this.lastFiller = -1; this.fillerTurn = -2; this.protectedItem = null; this.protectedMs = 0; this.protectedDeadline = 0;
    this.spokenMs = 0; this.timeUp = false; this.ending = null; this.sttBusy = 0;
    this.capture = false; this.history = []; this.queue = []; this.waiter = null;
    this.gen = 0; this.replies = 0; this.turns = 0; this.guidance = null; this.speaking = null; this.pending = new Set();
    // The detector ends a turn only at THINKING_PAUSE; the session applies END_SILENCE itself unless the turn model heard an unfinished thought.
    this.sttChain = Promise.resolve(); this.turnDetector = new EnergyTurns(THINKING_PAUSE); this.bytesIn = 0; this.startedAt = 0; this.lastInput = 0;
    this.nextTime = 0; this.currentItem = null; this.timer = null; this.lastAudio = -1e9; this.cutOff = false; this.sentMs = {}; this.playedMs = {};
    this.ackStalled = false; this.lastAck = null; this.sentAtBytes = 0; this.mute = 0; this.ttsFails = 0; this.ctls = new Map(); this.wrapped = false;
    this.applyConfig(cfg, configVersion);
    if (refused) this.hashing = hashConfig(DEFAULT_V0).then(h => { this.configHash = h; }, () => {}); // the hash of the compiled v0 that runs instead (awaited in start())
    // One line per interview: which config it was handed and where it came from (numbers and an enum label; no tenant, no person, no text).
    if (interaction) this.metric('interaction', { version: interaction.version, hash8: String(interaction.hash).slice(0, 8), source: interaction.source, ms: interaction.ms });
    if (refused) this.metric('interaction_rejected', { version: refused.version });
  }

  // What the config changes in this session (ATL-64). cfg is null (no config handed in: today's compiled constants), version 0 (the same
  // values, from the resolver) or a stored version (1+: SERVER RULES after the locked parts, the configured voice and talker options).
  // Everything is read once here, so the session is pinned.
  applyConfig(cfg, version) {
    // ATL-68: a sandbox draft runs as a stored config (it carries version 0 in the records): SERVER RULES, its voice and its talker, a sandbox-only model included.
    const draft = this.configSource === 'draft' && this.sandbox, eff = draft ? 1 : version, stored = !!cfg && eff >= 1;
    Object.assign(this, { talkerPolicy: TALKER_POLICY, opening: OPENING, greetings: GREETINGS, welcomeBack: WELCOME_BACK, fillers: { enabled: true, words: FILLERS },
      timing: { earlyPause: EARLY_PAUSE, turnProbability: TURN_PROBABILITY, endSilence: END_SILENCE, thinkingPause: THINKING_PAUSE, fillerWords: FILLER_WORDS },
      plan: TIME_PLAN, questions: null, languageMode: 'follow', voiceNames: null, talkerOpts: null, streaming: false, fluxWanted: false });
    if (!cfg) return;
    const a = assemble(cfg, { version: eff });
    Object.assign(this, { talkerPolicy: a.talkerPolicy, opening: a.opening, greetings: a.greetings, welcomeBack: a.welcomeBack, fillers: a.fillers, questions: a.questions, languageMode: a.languageMode,
      timing: { earlyPause: a.pacing.earlyPause, turnProbability: a.pacing.turnProbability, endSilence: a.pacing.endSilence, thinkingPause: a.pacing.thinkingPause, fillerWords: a.pacing.fillerWords },
      plan: { ...TIME_PLAN, depth_fraction: a.pacing.depthFraction, closing_left_s: a.pacing.closingLeftS },
      maxSeconds: a.pacing.interviewMinutes * 60, speakingLimit: a.pacing.speakingMinutes * 60 });
    this.turnDetector = new EnergyTurns(this.timing.thinkingPause);
    if (stored) {
      this.voiceNames = a.voice;
      this.fluxWanted = this.sandbox && a.turnEngine === 'flux-en'; // ATL-73: a sandbox draft only; a consultant's config cannot carry it (validate refuses it)
      this.streaming = a.voice.streaming === true; // ATL-71: stream speech as it is synthesised (a stored version or a sandbox draft only; v0 never)
      this.talkerOpts = draft ? sandboxTalker(a.talker) : productionTalker(a.talker);
      if (this.talkerOpts) this.model = this.talkerOpts.model;
    }
  }

  // The voice name for a language: the configured one (a stored version, from the allowlist only), else the session's own ('atlas' = the environment voice).
  voiceFor(lang) {
    const v = this.voiceNames?.[lang];
    return typeof v === 'string' && VOICE_ALLOWLIST[lang]?.includes(v) ? v : this.voice;
  }

  // Lifecycle (session-phase.js). finished / starting / alive are views of the phase, never stored.
  get finished() { return this.phase === 'closed'; }
  get starting() { return this.phase === 'resolving' && !this.startedAt; } // resolving a gap request: ready has not been sent
  // (resolving after ready, while private memory is recalled: End and Discard work as usual, microphone audio is ignored)
  get alive() { return isLive(this.phase); }
  go(type) {
    const r = phaseTransition(this.phase, { type });
    if (r.illegal) this.metric('machine_rejected', r.rejection); else this.phase = r.phase;
    return r.ok;
  }
  // Echo gate (playback-machine.js). playbackDone: none of her audio is playing (idle, or its tail).
  get playbackDone() { return !isPlaying(this.playback); }
  play(type, values = {}) {
    const r = playbackTransition(this.playback, { type, ...values });
    if (r.illegal) this.metric('machine_rejected', r.rejection); else this.playback = r.state;
    return r.ok;
  }

  event(type, values = {}) { if (!this.finished || ['audio_stopped', 'reporting', 'notes', 'ended', 'error', 'quality', 'quality_warning'].includes(type)) this.io.send({ type, ...values }); }

  async onText(text) {
    let value;
    try { value = JSON.parse(text); } catch { return this.fail('Unsupported client event', 'voice-contract'); }
    if (this.starting) { // a gap request is being resolved (no ready sent yet): only leaving is allowed (never a second start)
      const leave = value && typeof value === 'object' && Object.keys(value).length === 1 && (value.type === 'discard' || value.type === 'end');
      return leave ? this.end(false, value.type === 'end' ? 'client_end' : 'client_discard') : this.fail('Unsupported client event', 'voice-contract');
    }
    if (this.phase === 'new') return this.start(value);
    if (value?.type === 'end' && Object.keys(value).length === 1) return this.end(true, this.wrapped ? 'wrap_up' : 'client_end');
    if (value?.type === 'discard' && Object.keys(value).length === 1) return this.end(false, 'client_discard');
    if (value?.type === 'playback') {
      // Flow control: the browser reports audio actually played; never run more than LEAD_MS ahead of it. The browser reports only audio
      // it received, so an id she never sent is ignored: it must not make the gate trust reports (everAcked) or grow playedMs
      // (swarm seed echo-gate-unsent-report).
      const { item_id: item, played_ms: ms } = value;
      if (Object.keys(value).length === 3 && typeof item === 'string' && Object.hasOwn(this.sentMs, item) && typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 && ms <= this.sentMs[item] + 1) {
        const current = item === this.currentItem, sent = this.sentMs[item] || 0;
        this.playedMs[item] = Math.max(this.playedMs[item] || 0, ms);
        // Acknowledgements are flowing (again) only once the item she is sending is back within the lead: a report about another item, or
        // an id she never sent, says nothing about it (swarm seed echo-gate-stale-report). After an AudioContext halt the browser dropped
        // what it could not play, so that item stays behind for good: it keeps the wall-clock pacing; a new item starts level.
        if (current && sent - this.playedMs[item] <= LEAD_MS) this.ackStalled = false;
        this.play('ack', { stalled: this.ackStalled });
        // Her playback of this item is over, and from this point of the microphone stream on only the short tail can be her echo, when
        // everything sent has been played, or when nothing more is queued and the report has not moved since the last one while half a
        // second of microphone audio arrived after her last chunk (audio the browser dropped never plays: swarm seed echo-gate-dropped-audio).
        const idle = current && !this.queue.some(c => c.bytes.length);
        const still = this.lastAck?.item === item && this.lastAck.ms === this.playedMs[item] && this.bytesIn - this.sentAtBytes >= ECHO_WINDOW * 48000;
        if (isPlaying(this.playback) && idle && (this.playedMs[item] >= sent - 40 || still)) this.play('ack_all_played', { at: this.bytesIn });
        this.lastAck = { item, ms: this.playedMs[item] };
      }
      return;
    }
    return this.fail('Unsupported client event', 'voice-contract');
  }

  onBinary(bytes) {
    if (!acceptsAudio(this.phase)) return; // before the opening was requested (and once closing) microphone audio is ignored, not queued
    if (!bytes.length || bytes.length % 2 || bytes.length > 3840) return this.fail('Invalid PCM frame', 'voice-contract', 'invalid_frame');
    this.bytesIn += bytes.length; this.lastInput = this.now();
    if (this.bytesIn > (this.lastInput - this.startedAt + 3) * 48000) return this.fail('Audio exceeds realtime input budget', 'voice-contract', 'frame_budget');
    if (this.flux) { this.fluxBytes += bytes.length; const out = this.fluxDown(bytes); if (out.length) this.flux.send(out); } // ATL-73: Flux needs the continuous stream, the agent speaking or not (fluxBytes: its audio clock)
    const audible = this.audible();
    const [started, utterance] = this.turnDetector.feed(bytes, audible);
    const d = this.turnDetector;
    if (started) { this.voiced = d.loud; this.fluxOnset = (this.fluxBytes - d.loud * 48000) / 48000; } // actual voice in this utterance, from its onset (fluxOnset: that moment on the Flux audio clock, in seconds)
    else if (d.active && d.quiet === 0) this.voiced += bytes.length / 48000;
    // A short sound closed a moment ago ("So,", "No,", "Yes…") is the start of what they are saying now: nothing is lost.
    let carried = false;
    if (started) {
      // Could this be her echo? Only if it began while her audio was still playing (see ECHO_TAIL); a later answer that
      // reuses her words is the consultant's.
      const onsetBytes = this.bytesIn - d.loud * 48000;
      if (this.playback.phase === 'tail' && onsetBytes - this.playback.doneAt >= this.playback.tailS * 48000) this.play('tail_elapsed');
      this.echoable = echoable(this.playback, { onsetBytes, audible, sinceAudioS: this.now() - this.lastAudio });
    }
    if (started && this.blip) {
      const b = this.blip; this.blip = null;
      // Judged from when this speech began. A sound that may have been her echo is never mixed into their words.
      if (this.now() - d.loud - b.at <= BLIP_JOIN && (!b.echoable || this.echoable)) {
        d.buffer = joinPcm(b.pcm, d.buffer); this.voiced += b.voiced; carried = b.continuing; this.fluxOnset = Math.min(this.fluxOnset, b.fluxOnset ?? this.fluxOnset); this.metric('blip_joined', {});
      } else if (!b.echoable) { this.blip = b; this.expireBlip(); }
    } else if (this.blip && !d.active && this.now() - d.loud - this.blip.at > BLIP_JOIN) this.expireBlip(); // speech already under way still joins
    if (started) {
      // Speaking again before ATLAS has really answered (still transcribing, composing, or only a second or so into her
      // reply) means the consultant had not finished: what follows is the rest of the same answer. Her reply stops at
      // once if audible; a reply not yet audible is held and withdrawn only if they actually add words.
      const replying = this.turns > 0 && this.replyTurn === this.turns && this.busy(), item = this.replyItem;
      // What they have actually heard of her reply: acknowledged playback (else what was sent, less the lead), without
      // the acknowledgement word and without the time it took to notice them speaking.
      const heard = replying ? (this.playedMs[item] ?? Math.max(0, (this.sentMs[item] || 0) - LEAD_MS)) - (this.fillerMs[item] || 0) - d.loud * 1000 : 0;
      this.continuing = carried || this.sttBusy > 0 || (replying && heard <= CONTINUE_MS);
      // The short greeting is not interruptible (room noise must not cut the introduction); everything after it is. An onset
      // over the greeting is held, and taken below if they are still speaking once the greeting has played.
      this.heldOnset = audible && this.greetingPlaying(); this.heldLoud = 0;
      if (this.continuing) {
        if (audible && !this.heldOnset) this.giveFloor();
        this.metric('turn_resumed', { heard_ms: replying ? Math.round(heard) : -1, filler_ms: replying ? Math.round(this.fillerMs[item] || 0) : -1, transcribing: this.sttBusy > 0 ? 1 : 0 });
        this.event('user_speaking');
      } else if (audible && !this.heldOnset) {
        // Barge-in only stops audio the consultant can actually hear; noise cannot cancel a reply still being composed.
        this.giveFloor(); this.event('user_speaking');
      }
    } else if (this.heldOnset && d.active && !this.greetingPlaying()) {
      // The greeting has played and they are still speaking over the rest of her reply (queued behind the greeting before they
      // began): the same sustained sound a barge-in needs while she is audible (every frame over the onset bar, not merely not quiet:
      // her own echo sits between the two) takes the floor now. Swarm seed talk-over-after-greeting.
      if (!audible) this.heldOnset = false; // nothing of hers is audible: deliver() already holds the rest while they speak
      else if ((this.heldLoud = d.over ? this.heldLoud + bytes.length / 48000 : 0) >= HELD_BARGE_IN_S) {
        this.heldOnset = false; this.giveFloor(); if (!this.continuing) this.event('user_speaking');
      }
    }
    if (utterance) {
      // endedAt: the consultant's last sound (feed() leaves the silence count in place when it completes an utterance)
      const endedBy = this.pause === 'unfinished' ? 'thinking' : 'silence', endedAt = this.now() - this.turnDetector.quiet;
      this.pause = ''; this.queueTranscription(utterance, { ...this.takeUtterance(), endedBy, endedAt, blip: this.voiced < MIN_VOICED }); return;
    }
    if (!d.active || d.quiet === 0) { this.pause = ''; return; }
    // A click or a breath is over once quiet longer than a comma pause follows it: close it, so ATLAS is held for half a
    // second at most, and anything said next starts a fresh utterance (which picks the sound up again, see above).
    if (this.voiced < MIN_VOICED && d.quiet >= BLIP_QUIET) { this.closeBlip(); return; }
    if (this.flux) return this.fluxWatch(); // ATL-73: Flux ends the turn (onFlux); no turn model and no silence timer
    // Semantic end of turn: at a pause, ask the turn model once; transcribe only once the turn has ended
    // (a speculative transcript at every mid-answer pause would bill the same audio several times).
    if (this.ai.turnComplete && !this.pause && d.quiet >= this.timing.earlyPause && d.spoken - d.quiet >= 0.6) this.checkTurn();
    // Plain silence ends the turn, unless the turn model is still being asked or heard an unfinished thought
    // (then the detector's own THINKING_PAUSE applies).
    if (d.quiet >= this.timing.endSilence && d.spoken >= d.minSpeech && this.pause !== 'asking' && this.pause !== 'unfinished') this.endTurn('silence');
  }

  // The consultant's words still in progress when the interview ends (the time limit, or End) are part of it: they are
  // transcribed and recorded (finishTurn records without replying while ending), never silently dropped.
  finalWords() {
    const d = this.turnDetector, b = this.blip; this.blip = null;
    if (b && d.active) { d.buffer = joinPcm(b.pcm, d.buffer); this.voiced += b.voiced; }
    else if (b) this.queueTranscription(b.pcm, { continuing: b.continuing, echoable: b.echoable, endedBy: 'limit', endedAt: b.endedAt });
    if (!d.active) return;
    const endedAt = this.now() - d.quiet, pcm = d.flush();
    this.pause = '';
    if (pcm && this.voiced >= MIN_VOICED) this.queueTranscription(pcm, { ...this.takeUtterance(), endedBy: 'limit', endedAt });
  }

  closeBlip() {
    const d = this.turnDetector, endedAt = this.now() - d.quiet, pcm = d.flush();
    this.pause = '';
    this.blip = pcm ? { pcm, voiced: this.voiced, at: this.now(), endedAt, fluxOnset: this.fluxOnset, ...this.takeUtterance() } : null;
    this.metric('blip', {});
  }

  // Nothing followed the short sound. If ATLAS is not talking, it may have been a short answer ("No."): transcribe it;
  // a click transcribes to nothing and changes nothing.
  expireBlip() {
    const b = this.blip;
    if (!b || this.sttBusy > 0) return; // wait for the transcript in flight: it decides whether ATLAS answers
    this.blip = null;
    if (this.busy() || this.ending) return;
    this.queueTranscription(b.pcm, { continuing: b.continuing, echoable: b.echoable, endedBy: 'silence', endedAt: b.endedAt });
  }

  endTurn(endedBy) {
    const endedAt = this.now() - this.turnDetector.quiet; // before flush(), which clears the silence count
    const utterance = this.turnDetector.flush();
    this.pause = '';
    if (utterance) this.queueTranscription(utterance, { ...this.takeUtterance(), endedBy, endedAt, blip: this.voiced < MIN_VOICED });
  }

  queueTranscription(pcm, how = {}) {
    this.sttBusy += 1;
    this.sttChain = this.sttChain.then(() => this.transcribe(pcm, how)).finally(() => { this.sttBusy -= 1; });
  }

  // What is known about the utterance that just ended, taken once (the next utterance starts fresh).
  takeUtterance() { const u = { continuing: this.continuing, echoable: this.echoable }; this.continuing = false; this.echoable = false; return u; }

  // They are speaking over her audible reply: the reply to the turn they are continuing is taken back (withdraw); anything else
  // they can hear (a reply to an earlier turn, the opening or a re-ask while their last words are still being transcribed) is
  // interrupted as a barge-in. Swarm seed barge-in-while-transcribing: withdraw() alone left the opening playing over them.
  giveFloor() {
    if (this.continuing && this.withdraw()) return;
    this.interrupt(); this.cutOff = true; this.metric('barge_in', {});
  }

  // Take back the reply to the consultant's last turn: they had not finished. Not an interruption, not in the history,
  // and its text is removed from the on-screen transcript.
  withdraw() { // true when a reply was taken back
    if (this.replyTurn !== this.turns || !this.replyItem || this.discarded.has(this.replyItem) || !this.busy()) return false;
    const item = this.replyItem;
    this.discarded.add(item); this.gen += 1; this.queue = []; this.abortStale(); this.setStage('listening');
    this.stopped();
    // A withdrawn reply is not an attempt either: its ask goes back to where it was (gap mode).
    if (this.askHeard?.item === item) { const { id, before } = this.askHeard; if (id) this.gapAttempts[id] -= 1; this.openAsk = before; this.askHeard = null; }
    // A reply already written to the history (fully composed, audio still playing) is taken back from it too.
    if (this.committed?.item === item) { const i = this.history.lastIndexOf(this.committed.entry); if (i >= 0) this.history.splice(i, 1); this.committed = null; }
    if (this.protectedItem === item) this.protectedItem = null;
    this.event('clear_audio');
    if (this.shown.item === item && this.shown.chars) this.event('agent_retract', { item_id: item, chars: this.shown.chars });
    this.shown = { item: null, chars: 0 };
    this.metric('reply_withdrawn', { played_ms: Math.round(this.sentMs[item] || 0) });
    return true;
  }

  async checkTurn() {
    this.pause = 'asking';
    const id = ++this.checkId, d = this.turnDetector, snapshot = d.buffer.slice(), t0 = this.now();
    let verdict = null, timer, why = null;
    try { verdict = await Promise.race([this.ai.turnComplete(snapshot), new Promise(r => { timer = setTimeout(() => { why = { reason: 'timeout' }; r(null); }, 350); })]); }
    catch (e) { verdict = null; why = { reason: 'error', name: e?.name || 'Error' }; } finally { clearTimeout(timer); }
    // No verdict: say why (a name, never a message), so a turn model that always times out or fails shows in the logs.
    why = verdict ? {} : why || { reason: 'error', name: 'NoVerdict' };
    // Still the same pause? (new speech resets it, and an ended turn clears it)
    if (id !== this.checkId || this.pause !== 'asking' || this.finished || this.ending || !d.active || d.quiet < this.timing.earlyPause) { this.metric('turn_check', { complete: verdict?.complete ? 1 : 0, used: 0, ...why }); return; }
    const p = verdict ? Math.round(verdict.probability * 100) / 100 : -1;
    if (verdict?.complete && verdict.probability >= this.timing.turnProbability) { this.metric('turn_early', { ms: Math.round((this.now() - t0) * 1000), probability: p }); this.endTurn('sure'); return; }
    // Unsure (or no answer): the plain silence rule decides. Unfinished: give them room to think.
    this.pause = verdict && !verdict.complete ? 'unfinished' : 'unsure';
    this.metric('turn_check', { complete: verdict ? (verdict.complete ? 1 : 0) : -1, probability: p, used: 1, ...why });
  }

  async start(init) {
    try {
      if (!init || typeof init !== 'object' || Object.keys(init).some(k => !START_KEYS.includes(k)) || init.type !== 'start' || init.consent !== true || !same(String(init.csrf ?? ''), this.csrf)) throw new Error('Fresh voice consent and CSRF token required');
      if (this.sandbox && (init.project !== undefined || init.gap !== undefined || init.memory === true)) throw new Error(SANDBOX_REFUSED_START);
      this.project = this.sandbox ? projectContext(SANDBOX_PROJECT) : projectContext(init.project);
      if (!this.voices.includes(init.voice ?? this.voice)) throw new Error('Unsupported voice');
      this.voice = init.voice ?? this.voice;
      this.capture = init.capture === true;
      this.language = normalize(init.language) || 'en'; // the browser's language opens the conversation
      if (this.captureRequired && !this.capture) throw new Error('Transcription consent is required for this interview');
      if (init.gap !== undefined && (typeof init.gap !== 'string' || !GAP_ID.test(init.gap) || !this.gaps)) throw new Error(GAP_UNAVAILABLE);
    } catch (e) { return this.fail(e.message, 'voice-contract'); }
    this.go('begin'); // resolving: until the opening is requested, only leaving is allowed and microphone audio is ignored
    if (this.hashing) { await this.hashing; if (this.phase !== 'resolving') return; } // a refused config: the hash of the v0 that runs instead
    // Aggregate win-loop guidance (both modes): started now, in parallel, and never awaited, so neither 'ready' nor the
    // opening waits for it. It joins the per-turn notes of the first reply composed after it resolves, and never touches
    // the ledger or the order of questions.
    if (this.winHint) Promise.resolve().then(() => this.winHint()).then(h => { this.winNote = Object.hasOwn(WIN_HINTS, h?.hint ?? '') ? WIN_HINTS[h.hint] : ''; }, () => this.metric('win_hint_error', {}));
    if (init.gap !== undefined) {
      let timer, found = null;
      try { found = await Promise.race([Promise.resolve().then(() => this.gaps(init.gap)), new Promise(r => { timer = setTimeout(() => r(null), this.gapTimeout); })]); }
      catch { found = null; }
      finally { clearTimeout(timer); }
      if (this.phase !== 'resolving') return; // closed while resolving: no 'ready', no timer
      const asks = gapAsks(found);
      if (!asks.length) { this.metric('gap_unavailable', {}); return this.fail(GAP_UNAVAILABLE, 'voice-contract'); }
      Object.assign(this, { mode: 'gap', maxSeconds: GAP_LIMIT_S, speakingLimit: GAP_SPEAKING_S, wrapS: GAP_WRAP_S, gapAsks: asks, gapRequest: init.gap });
    }
    const gap = this.mode === 'gap';
    this.startedAt = this.lastInput = this.now();
    const stage = this.project.stage || 'Unknown';
    this.analyst = this.capture ? new Analyst(messages => this.ai.analyst(messages), stage) : null;
    this.ledger = this.analyst ? this.analyst.ledger : new InterviewLedger(stage);
    this.event('ready', { model: 'ATLAS', provider: 'ATLAS voice', sampleRate: 24000, speakingSeconds: this.speakingLimit, capture: this.capture, liveLedger: !!this.analyst,
      maxSeconds: this.maxSeconds, message: 'Voice session ready. Speak naturally. Candidate notes require your review.',
      mode: this.mode, timePlan: timePlan(this.maxSeconds, this.mode, this.plan), ...(gap ? { gaps: this.gapAsks.map(({ id, label, ask }) => ({ id, label, ask })) } : {}) });
    if (this.memory && !gap) { // private memory from earlier conversations, bounded so the greeting is never held up (none in gap mode)
      let timer;
      try { this.memoryNote = await Promise.race([this.memory(this.project), new Promise(r => { timer = setTimeout(() => r(''), 3500); })]) || ''; }
      catch { this.memoryNote = ''; this.metric('memory_error', {}); }
      finally { clearTimeout(timer); }
      if (this.phase !== 'resolving') return; // closed while recalling: no timer, no opening
      this.event('memory', { status: this.memoryNote ? 'recalled' : 'empty', message: this.memoryNote ? 'ATLAS remembers your earlier conversations (private to you).' : 'No earlier conversations to recall.' });
    }
    if (this.sandbox) { await this.chooseEngine(); if (this.phase !== 'resolving') return; } // ATL-73
    this.go('open'); // from here the microphone is heard, and the opening is the first reply
    this.timer = setInterval(() => this.watch(), 1000);
    this.pace();
    const lang = this.spoken();
    if (gap) { // the first open ask, after the usual greeting (always spoken, admin included: Tony, 2026-10-02)
      this.guidance = gapGuidance(this.gapAsks, this.gapStatuses());
      this.startReply(GAP_OPENING, { prefix: this.greetings[lang] || '' });
    } else this.startReply(this.opening, { prefix: (this.memoryNote ? this.welcomeBack[lang] : this.greetings[lang]) || '' });
    this.prewarm();
  }

  // ATL-73: which turn engine this sandbox session runs. Flux only for a sandbox draft that asks for it, in English, with an adapter that can open it;
  // anything else, and any failure to open, is classic with one switch metric. Nothing here runs outside the sandbox.
  async chooseEngine() {
    if (!this.fluxWanted) { this.metric('turn_engine', { engine: 'classic' }); return; }
    const why = this.language !== 'en' ? 'language' : typeof this.ai.openFlux !== 'function' ? 'unavailable' : '';
    if (why) { this.metric('turn_engine', { engine: 'classic' }); this.switchEngine(why); return; }
    let timer, f = null, reason = '';
    const opening = Promise.resolve().then(() => this.ai.openFlux({ eotTimeoutMs: FLUX_EOT_TIMEOUT_MS }));
    try { f = await Promise.race([opening, new Promise((_, rej) => { timer = setTimeout(() => rej(Object.assign(new Error('timeout'), { name: 'Timeout' })), this.fluxTimeout); })]); }
    catch (e) { reason = e?.name === 'Timeout' ? 'open_timeout' : 'open_failed'; opening.then(x => x?.close?.(), () => {}); } // a socket that opens late is closed
    finally { clearTimeout(timer); }
    if (!f) { this.metric('turn_engine', { engine: 'classic' }); this.switchEngine(reason); return; }
    if (this.phase !== 'resolving') { f.close?.(); return; } // closed while opening
    this.flux = f; this.engine = 'flux-en'; this.fluxDown = makeDownsampler(); // one per socket: it keeps the filter history across frames (no click at a seam)
    f.onEvent(e => this.onFlux(e)); f.onClose(r => this.fluxLost(r));
    this.turnDetector.endSilence = Infinity; // Flux, not the silence timer, ends a turn (the detector still finds onsets and keeps the buffer)
    this.metric('turn_engine', { engine: 'flux-en' });
  }

  // ATL-73: a Flux event. Only EndOfTurn is used (v1): it ends the open user turn (the energy detector saw its onset) and its transcript is the turn, taken through
  // the same path as a transcribed one (echo check, finishTurn). No open turn, no words, or a sound too short to be speech: ignored and counted.
  onFlux(e) {
    if (!this.flux || this.finished || this.ending || e?.event !== 'EndOfTurn') return;
    const d = this.turnDetector, text = typeof e.transcript === 'string' ? e.transcript.trim() : '';
    if (!d.active) { this.metric('flux_ignored', { reason: 'no_turn' }); return; }
    const got = this.fluxWords(e, text);
    if (got.why === 'stale') { this.metric('flux_ignored', { reason: 'stale' }); return; }
    if (!text) { // Flux heard no words: close the turn as a blip (no transcription, no stall), as the classic rules treat a sound with no words
      this.metric('flux_ignored', { reason: 'empty' });
      const endedAt = this.now() - d.quiet, pcm = d.flush();
      this.pause = ''; this.queueTranscription(pcm, { ...this.takeUtterance(), endedBy: 'flux', endedAt, blip: true });
      return;
    }
    const why = this.voiced < MIN_VOICED ? 'blip' : got.why || '';
    if (why) { this.metric('flux_ignored', { reason: why }); return; }
    const conf = Number(e.end_of_turn_confidence);
    this.metric('flux_turn', { ms_since_quiet: Math.round(d.quiet * 1000), eot_conf: Number.isFinite(conf) ? Math.round(conf * 100) / 100 : -1, words: got.text.split(/\s+/).length, trimmed: got.trimmed });
    this.fluxTurns += 1;
    const endedAt = this.now() - d.quiet, pcm = d.flush();
    this.pause = '';
    this.queueTranscription(pcm, { ...this.takeUtterance(), endedBy: 'flux', endedAt, said: got.text });
  }

  // Flux hears the whole microphone stream, her voice included, so its turn can begin on her echo tail before the energy onset. Classic cannot: nova-3 only gets audio
  // buffered from the onset. So the turn is aligned to the onset on the Flux audio clock: words timed before it (less a small slack) are cut; with no word times the
  // window must start at the onset; with neither the event is dropped to the stall net (nova-3). UNVERIFIED against the live socket: the words[] field names ({word, start})
  // and that audio_window_* are seconds from the start of the stream.
  fluxWords(e, text) {
    const on = this.fluxOnset - FLUX_ALIGN_SLACK_S, ws = e.audio_window_start, we = e.audio_window_end;
    const words = Array.isArray(e.words) ? e.words : [], timed = words.length > 0 && words.every(w => w && typeof w === 'object' && Number.isFinite(w.start) && typeof (w.punctuated_word ?? w.word) === 'string');
    // Stale: an event for an earlier sound (a blip that went to nova-3, a stall-net turn) whose window ended before this onset.
    if (Number.isFinite(we) ? we < on : timed && words.every(w => Number.isFinite(w.end) && w.end < on)) return { why: 'stale' };
    if (timed) {
      const kept = words.filter(w => w.start >= on);
      if (!kept.length) return { why: 'unaligned' };
      return kept.length === words.length ? { text, trimmed: 0 } : { text: kept.map(w => w.punctuated_word ?? w.word).join(' ').trim(), trimmed: words.length - kept.length };
    }
    if (!Number.isFinite(ws) || ws < on) return { why: 'unaligned' };
    return { text, trimmed: 0 };
  }

  // The safety net: a turn quiet for eot_timeout_ms plus a margin with no EndOfTurn is transcribed by nova-3 from the buffered audio, as classic would.
  // Two of these in a session and the whole session goes to classic.
  fluxWatch() {
    const d = this.turnDetector;
    if (d.quiet < FLUX_EOT_TIMEOUT_MS / 1000 + FLUX_STALL_MARGIN_S || d.spoken < d.minSpeech) return;
    this.metric('flux_stall', { quiet_ms: Math.round(d.quiet * 1000) });
    if (++this.fluxStalls >= FLUX_STALLS_TO_CLASSIC) this.switchEngine('stalls');
    this.endTurn('silence');
  }

  // The socket ended on its own (not by us): classic for the rest of the session.
  fluxLost(reason) { if (this.flux && !this.finished) this.switchEngine(reason === 'error' ? 'socket_error' : 'socket_closed'); }

  // Back to classic for the rest of the session: one metric, the socket closed. A user turn in flight finishes through the classic rules.
  switchEngine(reason) {
    const f = this.flux; this.flux = null; f?.close?.();
    this.turnDetector.endSilence = this.timing.thinkingPause;
    if (this.engineSwitched) return;
    this.engineSwitched = true; this.engine = 'flux-en>classic'; // Flux was wanted (it ran, or it never opened): the reason stays in the switch metric
    this.metric('turn_engine_switch', { from: 'flux-en', to: 'classic', reason });
  }

  // Gap mode: the status of every ask from the session's own answer windows and attempt counts, plus the ledger's active
  // details (an ask's field may also be answered by a detail the analyst filed there).
  gapStatuses() {
    const answers = Object.fromEntries(Object.entries(this.gapAnswers).map(([id, turns]) => [id, turns.map(parts => parts.join(' '))]));
    return gapStatus(this.gapAsks, this.gapAttempts, answers, this.ledger ? this.ledger.details.filter(d => d.active) : []);
  }

  // A consultant turn joins the answer window of the ask they last heard. The rest of a turn they had paused in
  // (merged for the interviewer) extends the same entry, as a separate part, so every quote stays an exact transcript.
  recordAnswer(text, merged) {
    const last = this.lastAnswer;
    if (merged) { if (last) this.gapAnswers[last.id][last.index].push(text); return; }
    if (!this.openAsk) { this.lastAnswer = null; return; }
    const turns = this.gapAnswers[this.openAsk] ||= [];
    turns.push([text]); this.lastAnswer = { id: this.openAsk, index: turns.length - 1 };
  }

  // notes.gap.results: per ask, its answer-window turns (exact, first 400 characters, at most 3), then the quotes of active
  // details in its field that those turns do not already contain, at most 5 in all. Statuses as the consultant left them.
  gapResults() {
    const details = this.ledger ? this.ledger.details.filter(d => d.active) : [];
    const heard = [];
    const transcripts = this.ledger?.transcripts;
    if (transcripts && typeof transcripts.values === 'function') for (const text of transcripts.values()) heard.push(ws(String(text ?? '')));
    return this.gapStatuses().map(s => {
      const parts = (this.gapAnswers[s.id] || []).flat(), whole = parts.map(ws);
      const quotes = parts.slice(0, WINDOW_QUOTES).map(p => first(p, QUOTE_CHARS));
      for (const d of details) {
        if (quotes.length >= GAP_QUOTES) break;
        const q = first(d.quote, QUOTE_CHARS);
        // Already in the answer as its own span: the window quote is enough. A slice of a longer word is not.
        // A quote the ledger kept only as a slice of a longer token is not copied out either.
        if (d.field === s.field && heard.some(t => verbatimSpan(d.quote, t)) && !whole.some(t => verbatimSpan(d.quote, t)) && !quotes.includes(q)) quotes.push(q);
      }
      return { askId: s.id, field: s.field, status: s.status, quotes };
    });
  }

  // What the session is waiting for: listening | transcribing | composing | synthesizing | waiting_floor | playing | wrapping.
  // progress: the same stage still moving (audio keeps being sent), which restarts the stall clock.
  // Derived, not stored: the reply's own stage when she has one, else transcribing while a speech-to-text call is in flight, else listening.
  // A transcription that ends while her reply plays therefore cannot make the session read as listening (which hid a stalled reply).
  get stage() { return this.replyStage !== 'listening' ? this.replyStage : this.transcribing > 0 ? 'transcribing' : 'listening'; }
  setStage(stage, progress = false) { // the reply's stage (transcribing comes from the calls in flight)
    this.replyStage = stage; this.syncStage(progress);
  }
  syncStage(progress = false) {
    const now = this.stage;
    if (this.stageSeen !== now) { this.stageSeen = now; this.stageSince = this.now(); } else if (progress) this.stageSince = this.now();
  }
  // A stage (other than listening) unchanged for STALL_S is one stall metric, at most once per stage per reply.
  checkStall() {
    this.syncStage();
    if (this.stage === 'listening') return;
    const held = this.now() - this.stageSince, key = this.replies + ':' + this.stage;
    if (held >= STALL_S && !this.stalled.has(key)) { this.stalled.add(key); this.metric('stall', { stage: this.stage, s: Math.round(held) }); }
  }
  tally(name, v) {
    const t = this.tallies, keep = (list, n) => { if (Number.isFinite(n) && list.length < 500) list.push(n); };
    if ((name === 'reply_error' || name === 'stt_error') && (v?.code === 429 || v?.name === 'rate_limited')) t.rate_limited++; // ATL-109: a Workers AI account limit, counted next to the error
    if (name === 'barge_in') t.barge_ins++; else if (name === 'reply_withdrawn') t.withdrawals++; else if (name === 'echo_ignored') t.echo_ignored++;
    else if (name === 'stt_error') t.stt_error++; else if (name === 'reply_error') t.reply_error++; else if (name === 'reply_timeout') t.reply_timeout++;
    else if (name === 'underrun') t.underruns++; else if (name === 'ack_timeout') t.ack_timeout++; else if (name === 'language_switch') t.language_switches++;
    else if (name === 'reply_gap') keep(this.gapMs, v.ms); else if (name === 'reply') keep(this.firstAudioMs, v.first_audio_ms);
    else if (name === 'stall' && typeof v.stage === 'string') t.stalls[v.stage] = (t.stalls[v.stage] || 0) + 1;
  }
  configRecord() { return { version: this.configVersion, hash: this.configHash }; }
  sandboxRecord() { return this.sandboxDraft ? { sandbox: { draft: this.sandboxDraft, hash: this.configHash } } : {}; } // ATL-68: the draft this test ran
  // The one run summary per session (numbers and enum labels only; ids of the configured models, never text). It never breaks the end.
  emitRun(reason) {
    if (this.runDone) return; this.runDone = true;
    if (typeof this.onRun !== 'function') return;
    if (this.sandbox && !this.startedAt) return; // ATL-68: a sandbox socket that never sent a start message ran nothing, so it records nothing
    try {
      const pct = (list, q) => { if (!list.length) return null; const a = [...list].sort((x, y) => x - y); return Math.round(a[Math.max(0, Math.ceil(q * a.length) - 1)]); };
      const summary = { sid: this.affinity, config_version: this.configVersion, config_source: this.configSource, config_hash: this.configHash, sandbox: this.sandbox ? 1 : 0, mode: this.mode,
        stt_model: this.sttModel, turn_engine: this.engine, tts_voice: this.voiceFor(this.spoken()), talker_model: this.model, duration_s: this.startedAt ? Math.max(0, Math.round(this.now() - this.startedAt)) : 0,
        end_reason: reason, stop_code: this.stopCode, p50_gap_ms: pct(this.gapMs, 0.5), p95_gap_ms: pct(this.gapMs, 0.95), p50_first_audio_ms: pct(this.firstAudioMs, 0.5),
        counters: { turns: this.turns, replies: this.replies, ...this.tallies, streamed: this.streamedAny ? 1 : 0, flux_turns: this.fluxTurns, stalls: { ...this.tallies.stalls } } };
      Promise.resolve(this.onRun(summary)).catch(() => {});
    } catch { /* observability never breaks an end */ }
  }

  watch() {
    if (this.finished || this.ending) return;
    this.checkStall();
    const left = this.maxSeconds - (this.now() - this.startedAt);
    if (left <= 0) { this.event('time_up', { message: TIME_UP_MESSAGE.replace('{minutes}', String(Math.round(this.maxSeconds / 60))) }); this.end(true, 'time_up'); } // a clean end: notes (and the full-mode report) are still written
    else if (this.now() - this.lastInput > 12) this.fail(this.ackStalled ? 'Microphone frames stopped. Your browser may have paused sound for this page.' : 'Microphone frames stopped', 'voice-unavailable', 'mic_silence');
    // The last half minute and nobody is talking: ATLAS closes on her own, so the interview ends with a goodbye.
    else if (left <= 30 && !this.timeUp && this.turns >= 1 && !this.busy() && !this.turnDetector.active && this.sttBusy === 0) this.startReply(TIME_UP);
  }

  // A reply that was withdrawn or interrupted but has not yet noticed (awaiting the model or the voice) is not busy.
  busy() { return (!!this.speaking && this.replyGen === this.gen) || this.queue.length > 0; }

  audible() { return this.queue.length > 0 || this.now() - this.lastAudio < 0.3; }
  greetingPlaying() { return !!this.protectedItem && (this.playedMs[this.protectedItem] || 0) < this.protectedMs - 50 && this.now() < this.protectedDeadline; }

  // What the consultant heard of a reply cut short (the text sent with its audio) is recorded now, before their next
  // turn, not later when the reply's own code notices it was stopped. Words never voiced are not recorded.
  recordLive(marker = ' [interrupted by the consultant]') {
    const live = this.live;
    if (!live || !this.busy() || this.discarded.has(live.item) || this.recorded.has(live.item)) return;
    if (this.committed?.item === live.item) this.committed.entry.content = (live.text.trim() || this.committed.entry.content) + marker;
    else if (live.text.trim()) this.history.push({ role: 'assistant', content: live.text.trim() + marker });
    this.recorded.add(live.item);
  }

  // Her audio was cut (clear_audio): the browser drops what it had not played, so its playback ends within the unplayed
  // lead. Mark that point in the microphone stream (the browser keeps reporting the cut item, which never completes).
  stopped() {
    const item = this.currentItem;
    let lead = Math.max(0, (this.sentMs[item] || 0) - (this.playedMs[item] || 0));
    // Paced by the wall clock, the reports are stale or absent (playedMs 0): what can still play is the rest of the wall-clock schedule,
    // which the browser may lag by at most the lead it holds, not everything sent (swarm seed echo-gate-unacked-cut).
    if (this.playback.phase === 'playing_unacked') lead = Math.min(lead, Math.max(0, (this.nextTime - this.now()) * 1000 + LEAD_MS));
    if (isPlaying(this.playback)) this.play('cut', { at: this.bytesIn + lead * 48 });
  }

  interrupt() {
    this.recordLive();
    this.stopped();
    this.protectedItem = null; // nothing protected is playing any more
    this.gen += 1; this.queue = []; this.abortStale(); this.setStage('listening');
    this.event('clear_audio');
  }

  // Provider calls (synthesis, the talker) of a reply that is no longer current are cancelled, not left to run to their timeout.
  track(gen) { const ctl = new AbortController(); if (gen !== null) this.ctls.set(ctl, gen); return ctl; }
  abortStale() { for (const [ctl, g] of this.ctls) if (g !== this.gen || this.finished) ctl.abort(); }

  // The reply that carried this ask was never voiced (its ask phrase was skipped): not an attempt (gap mode).
  unask(item) {
    if (this.askByItem.delete(item)) return;
    if (this.askHeard?.item === item) { const { id, before } = this.askHeard; if (id) this.gapAttempts[id] -= 1; this.openAsk = before; this.askHeard = null; }
  }

  // A phrase of a reply ended in failure (after its retry, or abandoned after a failed attempt). Several in a row, across replies,
  // mean the voice is down: say so rather than keep talking into silence.
  synthFailed() {
    if (++this.ttsFails >= TTS_FAIL_LIMIT && !this.ending) this.fail('The voice service is not responding. No fallback voice was used.', 'voice-unavailable', 'voice_unavailable');
  }

  async transcribe(pcm, { continuing = false, echoable = true, endedBy = '', endedAt = this.now(), blip = false, said = null } = {}) {
    if (this.finished) return;
    let text = '';
    const t0 = this.now();
    let heardIn = null, timer;
    if (said !== null) text = said; // ATL-73: Flux already supplied this turn's words (English); the rest of the path is shared
    else if (blip) this.metric('blip', {}); // a click or a breath: no words to transcribe
    else try {
      this.transcribing += 1; this.syncStage();
      const heard = await Promise.race([this.ai.transcribe(pcm), new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { name: 'Timeout' })), this.sttTimeout); })]);
      text = (typeof heard === 'string' ? heard : heard?.text || '').trim(); heardIn = typeof heard === 'string' ? null : heard?.language || null;
      this.metric('stt', { ms: Math.round((this.now() - t0) * 1000), audio_ms: Math.round(pcm.length / 48), words: text ? text.split(/\s+/).length : 0 });
    } catch (e) {
      // A failed (or hung) transcription counts as no words: whatever was waiting on it (a held answer, a re-ask) still happens.
      this.metric('stt_error', { code: errorCode(e), name: e?.name || 'Error' }); this.event('quality_warning', { message: 'A speech segment could not be transcribed. Please repeat it or add it to your notes.' }); text = ''; heardIn = null;
    } finally { clearTimeout(timer); if (!blip) { this.transcribing -= 1; this.syncStage(); } }
    if (this.finished) return;
    // Echo reference: what the consultant could have heard, including a reply still playing or just withdrawn.
    // Echo reference: the reply that was playing (it stays live, even when withdrawn, until the utterance that stopped it
    // has been transcribed). Older replies cannot come back through the microphone.
    const recent = this.live?.text || this.history.filter(m => m.role === 'assistant').at(-1)?.content || '';
    // Follow the consultant's language, on consistent evidence only: two consecutive clear utterances (three words or more,
    // not her echo) heard in the same other supported language. Nova-3 gives no confidence to trust a single one, and one
    // misheard utterance must not change her language, her voice or the talker's note. The session language clears it.
    if (heardIn && this.languageMode !== 'stay' && text.split(/\s+/).length >= 3 && !isEcho(text, recent)) {
      if (heardIn === this.language) this.languageCandidate = null;
      else if (heardIn !== this.languageCandidate) { this.languageCandidate = heardIn; this.metric('language_candidate', { language: heardIn }); }
      else {
        this.languageCandidate = null; this.language = heardIn; this.metric('language_switch', { language: heardIn, voice: this.spoken() === heardIn ? 1 : 0 });
        this.event('language', { language: heardIn, name: LANGUAGES[heardIn], voice: this.spoken() === heardIn });
      }
    }
    // Speaker echo of ATLAS's own words must never become consultant testimony.
    if (text && echoable && isEcho(text, recent)) { this.metric('echo_ignored', {}); this.event('quality_warning', { message: 'ATLAS heard its own voice through the microphone and ignored it. Headphones prevent this.' }); text = ''; }
    const lang = heardIn || this.language, how = { endedBy, endedAt, lang };
    if (text) { this.cutOff = false; await this.finishTurn(text, continuing, how); }
    // No words. Unless the consultant is already speaking again (that utterance will decide): answer what they said
    // before a noise, or re-ask after a noise that cut ATLAS off.
    else if (this.continuing || this.sttBusy > 1 || this.busy()) return;
    else if (continuing && this.history.at(-1)?.role === 'user') this.answer(this.history.at(-1).content, how);
    else if (this.cutOff) { this.cutOff = false; this.startReply(RESUME); }
  }

  async finishTurn(text, continuing = false, how = {}) {
    if (this.finished) return;
    const closing = !!this.ending; // an utterance finishing while the session closes is still recorded, never answered
    // The rest of an answer the consultant had paused in: the reply to its first part is taken back (screen and history,
    // before the turn count moves on) and both parts become one turn for the interviewer.
    if (continuing) this.withdraw();
    const merge = continuing && this.history.at(-1)?.role === 'user';
    // Otherwise a reply still under way is stopped here, and what they heard of it is recorded before their turn.
    if (!merge && !closing && this.busy()) this.interrupt();
    this.turns += 1;
    if (this.turns > 300) return this.fail('Turn budget reached; end and start a new focused session', 'voice-contract', 'turn_budget');
    const ident = 'user-' + this.turns;
    if (merge) { this.history[this.history.length - 1] = { role: 'user', content: this.history.at(-1).content + ' ' + text }; this.metric('turn_merged', {}); }
    else this.history.push({ role: 'user', content: text });
    // Gap mode: the turn joins its ask's answer window, and the plan moves on at once (the reply about to be composed
    // must carry the next ask, not wait for the analyst).
    if (this.mode === 'gap') { this.recordAnswer(text, merge); this.guidance = gapGuidance(this.gapAsks, this.gapStatuses()); }
    if (this.capture) {
      this.event('user_text', { item_id: ident, text, provenance: 'unverified_speech_recognition' });
      const a0 = this.now();
      const job = this.analyst.hear(ident, text).then(async result => {
        this.metric('analyst', { ms: Math.round((this.now() - a0) * 1000), ok: result.analyst_status === 'analysed' ? 1 : 0, details: result.candidate_details.length, rejected: result.rejected_proposals });
        if (this.mode === 'gap') return this.gapQuality(result);
        let chosen = result.guidance;
        if (this.ai.rankProbe && result.analyst_status === 'analysed') {
          const j0 = this.now();
          try { const better = await this.ai.rankProbe(result, chosen); this.metric('jev', { ms: Math.round((this.now() - j0) * 1000), override: better ? 1 : 0 }); if (better) chosen = better; }
          catch (e) { this.metric('jev_error', { name: e?.name || 'Error' }); } // JEV unavailable: keep the ledger's own choice
        }
        // The question bank (ATL-64): after the ledger and JEV have chosen, so their parity-tested choice is untouched; only the wording of a field's
        // own default question is replaced. The storyboard (quality) and the guidance the talker gets carry the same text.
        chosen = this.banked(chosen);
        this.guidance = chosen;
        const { guidance, ...rest } = result;
        this.event('quality', this.bankedPlan(rest));
        if (result.analyst_status !== 'analysed') this.event('quality_warning', { message: 'The evidence analyst did not respond for this turn. The answer is kept; review it in the notes.' });
      }).catch(() => this.event('quality_warning', { message: 'This turn exceeded the transcript budget and was not added to the evidence ledger.' }));
      this.pending.add(job); job.finally(() => this.pending.delete(job));
    }
    if (closing) return;
    if (this.continuing && this.turnDetector.active && this.voiced >= MIN_VOICED) return; // already speaking again: answer when they have finished
    this.answer(this.history.at(-1).content, how);
  }

  // Question bank. The wording for a field: its primary question for the first probe, then the alternates in turn as that field is probed again
  // (the ledger has already counted the probe being planned). Only the field's compiled default question is replaced: the ledger's measurement-specific
  // questions, and any other text, are left alone. No bank (no config, or none for the field): the text is returned as it was.
  bankText(field, text) {
    const e = this.questions?.[field];
    if (!e || typeof text !== 'string' || text !== FIELDS[field]?.[1]) return text;
    const list = [e.primary, ...e.alternates], planned = this.ledger?.probes.filter(p => p.field === field).length || 1;
    return list[Math.max(0, planned - 1) % list.length];
  }
  banked(g) { return g && g.field ? { ...g, question: this.bankText(g.field, g.question) } : g; }
  bankedPlan(r) { return r.next_field ? { ...r, next_question: this.bankText(r.next_field, r.next_question), planned_question: this.bankText(r.next_field, r.planned_question) } : r; }

  // Gap mode, after the analyst: no JEV rankProbe (it never reorders asks). The plan is recomputed from the windows and the
  // ledger's details, and the quality event names the current ask in every question field, so the story board never shows
  // a full-mode question during a gap interview.
  gapQuality(result) {
    const { guidance, ...rest } = result, statuses = this.gapStatuses(), g = gapGuidance(this.gapAsks, statuses);
    this.guidance = g;
    this.event('quality', { ...rest, next_field: g.field, next_question: g.question, planned_question: g.question, why_this_question: g.why, next_action: g.action, gap_status: statuses });
    if (result.analyst_status !== 'analysed') this.event('quality_warning', { message: 'The evidence analyst did not respond for this turn. The answer is kept; review it in the notes.' });
  }

  // Reply to the consultant's latest turn. A thought left hanging (the turn model heard it unfinished, or the words
  // trail off) gets room, then at most a gentle nudge the talker chooses; never an acknowledgement or a new question.
  // Timed from the consultant's last sound (endedAt), so the wait does not depend on how fast speech recognition was.
  answer(text, { endedBy = '', endedAt = this.now(), lang = this.language } = {}) {
    const trailing = unfinished(text, lang);
    // Admin (Tony) gets the same patience, without the nudge or an acknowledgement.
    if (this.admin) return this.startReply(undefined, { turn: this.turns, endedAt, notBefore: trailing && endedBy !== 'thinking' ? endedAt + this.timing.thinkingPause : 0 });
    if (endedBy !== 'thinking' && !trailing) return this.startReply(undefined, { filler: this.pickFiller(text), turn: this.turns, endedAt });
    this.metric('still_thinking', { by: endedBy === 'thinking' ? 1 : 0 });
    this.startReply(STILL_THINKING, { notBefore: endedBy === 'thinking' ? 0 : endedAt + this.timing.thinkingPause, turn: this.turns, endedAt, thinking: true });
  }

  spoken() { return spokenFor(this.language, l => (this.ai.speaks ? this.ai.speaks(l) : l === 'en')); }
  // Per-turn server notes. Full: [admin, language, memory, win hint, pace] (identical to before when there is no hint).
  // Gap: [admin, GAP_NOTE, gap pace (open items by label)] then language and the win hint; there is no memory in gap mode.
  paceNotes() {
    const lang = languageNote(this.language, this.spoken()), elapsed = this.now() - this.startedAt;
    if (this.mode === 'gap') {
      const open = this.gapStatuses().filter(s => s.status === 'open').map(s => s.label);
      return [...gapNotes(elapsed, this.maxSeconds, open, this.admin ? ADMIN_NOTE : ''), lang, this.winNote];
    }
    const [admin, pace] = paceNotes(elapsed, this.maxSeconds, this.ledger ? this.ledger.notes() : [], this.admin, this.plan);
    return [admin, lang, this.memoryNote, this.winNote, pace];
  }

  // A short spoken acknowledgement from cache, only after a real answer, never twice in a row, never in admin mode.
  pickFiller(text) {
    const list = this.fillers.enabled ? this.fillers.words[this.spoken()] : null;
    if (!list?.length || this.admin || this.timeUp || this.turns - this.fillerTurn < 2 || String(text).split(/\s+/).length < this.timing.fillerWords || /\?\s*$/.test(text)) return '';
    this.fillerTurn = this.turns; this.lastFiller = (this.lastFiller + 1) % list.length; // one step through the whole list: a stride of 1 + (turns % 2) only ever spoke the odd entries
    return list[this.lastFiller];
  }

  // measure: a piece of a reply (not a prewarm), reported as numbers only: synthesis time, audio length, characters, cache hit.
  // gen: a piece of a reply. Such a piece is retried once after a short backoff (the reply must still be current);
  // prewarming passes none and is not retried. Each provider call gets ttsTimeout, enforced by aborting its signal
  // (ai.synthesize must reject when the signal aborts; the Workers AI adapter does). No extra await on the success path.
  async synth(text, lang, measure = false, gen = null) {
    const voice = this.voiceFor(lang), key = lang + '|' + voice + '|' + text, cached = text.length <= 220 ? cacheGet(key) : null, t0 = this.now();
    let pcm = cached, failed = false;
    for (let attempt = 1; !pcm; attempt++) {
      const ctl = this.track(gen); let timedOut = false; const staged = gen !== null && gen === this.gen;
      if (staged) { this.synthing++; this.setStage('synthesizing'); }
      const timer = setTimeout(() => { timedOut = true; if (!this.ending) this.metric('reply_timeout', { phase: 'tts' }); ctl.abort(); }, this.ttsTimeout);
      try { pcm = await this.ai.synthesize(text, voice, lang, { signal: ctl.signal }); }
      catch (e) {
        const stale = gen !== this.gen || this.finished;
        if (gen !== null && (timedOut || !stale)) failed = true; // the provider failed (a cancel by an interruption is not its failure)
        if (attempt > 1 || gen === null || stale) { if (failed) this.synthFailed(); throw e; }
        this.metric('reply_error', { phase: 'tts', code: errorCode(e), name: e?.name || 'Error', retry: 1 });
        await this.sleep(RETRY_BACKOFF_MS);
        if (gen !== this.gen || this.finished) { this.synthFailed(); throw e; }
      } finally { clearTimeout(timer); this.ctls.delete(ctl); if (staged && --this.synthing === 0 && this.replyStage === 'synthesizing') this.setStage('composing'); }
    }
    if (!cached) { if (gen !== null) this.ttsFails = 0; if (text.length <= 220) cacheSet(key, pcm); } // a real provider success ends the run of failures
    if (measure) this.metric('tts', { ms: cached ? 0 : Math.round((this.now() - t0) * 1000), audio_ms: Math.round(pcm.length / 48), chars: text.length, cached: cached ? 1 : 0 });
    return pcm;
  }

  // ATL-71: the streaming form of synth() for one piece of a reply (the switch is on and the adapter has synthesizeStream). The provider stream is
  // consumed at once into a buffer, so a later piece synthesises ahead while an earlier one is still being sent; deliver() takes the chunks in order.
  // ttsTimeout bounds the first chunk, ttsGapTimeout the silence between chunks. One retry, and only before the first byte: after audio has started
  // a failure ends the piece (h.err) and the audio is never repeated. A piece that completed and is short goes into the cache like a whole one.
  streamSynth(text, lang, gen) {
    const voice = this.voiceFor(lang), key = lang + '|' + voice + '|' + text, t0 = this.now(), parts = [];
    const h = { stream: true, chunks: [], ended: false, err: null, partial: false, got: false, wake: null, ctl: null };
    const poke = () => { const w = h.wake; h.wake = null; w?.(); };
    h.next = async () => { for (;;) { if (h.chunks.length) return h.chunks.shift(); if (h.err) throw h.err; if (h.ended) return null; await new Promise(r => { h.wake = r; }); } };
    h.cancel = () => { h.ctl?.abort(); };
    this.streamedAny = true;
    const run = async () => {
      let first = 0, tAttempt = t0, retried = 0; // timed from the start of the attempt that succeeded, not the failed one and its backoff
      for (let attempt = 1; ; attempt++) {
        tAttempt = this.now(); retried = attempt > 1 ? 1 : 0;
        const ctl = h.ctl = this.track(gen); let timedOut = false, timer; const staged = gen === this.gen;
        const arm = ms => { clearTimeout(timer); timer = setTimeout(() => { timedOut = true; if (!this.ending) this.metric('reply_timeout', { phase: 'tts' }); ctl.abort(); }, ms); };
        if (staged) { this.synthing++; this.setStage('synthesizing'); }
        try {
          arm(this.ttsTimeout);
          for await (const c of this.ai.synthesizeStream(text, voice, lang, { signal: ctl.signal })) {
            if (!h.got) { h.got = true; first = this.now(); }
            parts.push(c); h.chunks.push(c); poke(); arm(this.ttsGapTimeout);
          }
          if (timedOut) throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
          break;
        } catch (e) {
          const stale = gen !== this.gen || this.finished, failed = timedOut || !stale; // a cancel by an interruption is not the provider's failure
          if (h.got) { if (!stale) { h.partial = true; this.metric('reply_error', { phase: 'tts', code: errorCode(e), name: e?.name || 'Error', partial: 1 }); } } // deliver() marks the unvoiced rest as cut off
          else if (attempt === 1 && !stale) {
            this.metric('reply_error', { phase: 'tts', code: errorCode(e), name: e?.name || 'Error', retry: 1 });
            await this.sleep(RETRY_BACKOFF_MS);
            if (gen === this.gen && !this.finished) continue;
            this.synthFailed(); h.err = e; poke(); return;
          }
          if (failed && !h.got) this.synthFailed(); // a clipped piece (audio was heard) is not a failed one; it already reports reply_error partial:1
          h.err = e; poke(); return;
        } finally { clearTimeout(timer); this.ctls.delete(ctl); if (staged && --this.synthing === 0 && this.replyStage === 'synthesizing') this.setStage('composing'); }
      }
      h.ended = true; poke(); this.ttsFails = 0; // a real provider success ends the run of failures
      const total = parts.reduce((n, c) => n + c.length, 0);
      if (total && text.length <= 220) { const all = new Uint8Array(total); let at = 0; for (const c of parts) { all.set(c, at); at += c.length; } cacheSet(key, all); }
      this.metric('tts', { ms: Math.round((this.now() - tAttempt) * 1000), first_ms: first ? Math.round((first - tAttempt) * 1000) : 0, audio_ms: Math.round(total / 48), chars: text.length, cached: 0, streamed: 1, ...(retried ? { retry: 1 } : {}) });
    };
    run().catch(e => { h.err = e; poke(); });
    return h;
  }

  // The talker's text deltas for one reply. A failure or a stall (no first token in llmFirstTimeout, or none for
  // llmGapTimeout between tokens) before any text is retried once; after some text it ends the stream quietly (st.failed) so
  // the reply finishes with what it has. A stall aborts the provider stream (the adapter cancels its reader); closing this
  // generator early (an abandoned reply) closes the provider stream too.
  async *talk(messages, gen, st) {
    for (let attempt = 1; ; attempt++) {
      const ctl = this.track(gen); let got = false, timedOut = false, timer;
      const arm = ms => { clearTimeout(timer); timer = setTimeout(() => { timedOut = true; if (!this.ending) this.metric('reply_timeout', { phase: 'llm' }); ctl.abort(); }, ms); };
      try {
        arm(this.llmFirstTimeout);
        for await (const d of this.ai.chatStream(messages, { affinity: this.affinity, signal: ctl.signal, onFinish: r => { st.finish = r; }, ...(this.talkerOpts ? { talker: this.talkerOpts } : {}) })) {
          got = true; clearTimeout(timer); // the consumer's own time is not the provider's
          yield d;
          arm(this.llmGapTimeout);
        }
        if (timedOut) throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
        return;
      } catch (e) {
        if (gen !== this.gen || this.finished) return;
        this.metric('reply_error', { phase: 'llm', code: errorCode(e), name: e?.name || 'Error', attempt, text: got ? 1 : 0 });
        if (!got && attempt === 1) { await this.sleep(RETRY_BACKOFF_MS); if (gen !== this.gen || this.finished) return; continue; }
        st.failed = true; return;
      } finally { clearTimeout(timer); ctl.abort(); this.ctls.delete(ctl); }
    }
  }

  prewarm() { // fill the cache for this language's acknowledgements without delaying anything
    const lang = this.spoken();
    for (const f of this.fillers.enabled ? this.fillers.words[lang] || [] : []) this.synth(f, lang).catch(() => {});
  }

  startReply(instruction, { prefix = '', filler = '', notBefore = 0, turn = -1, endedAt = 0, thinking = false } = {}) {
    if (this.ending || this.finished) return;
    // Re-checked on every reply: an interrupted closing (or a noise re-ask) cannot escape the time limits. With wrapS
    // (WRAP_S, or GAP_WRAP_S in gap mode) left of the interview, or ATLAS's own speaking time used up, the next reply is the closing.
    const late = this.now() - this.startedAt >= this.maxSeconds - this.wrapS;
    if (instruction !== this.opening && instruction !== GAP_OPENING && this.turns >= 1 && (late || this.spokenMs >= this.speakingLimit * 1000)) {
      if (!this.timeUp) { this.timeUp = true; this.metric(late ? 'interview_limit' : 'speaking_limit', { turns: this.turns }); }
      instruction = TIME_UP;
    }
    this.replies += 1;
    const item = 'agent-' + this.replies, gen = ++this.gen;
    this.abortStale();
    this.replyItem = item; this.replyTurn = turn; this.replyGen = gen; this.setStage('composing');
    const run = this.speak(item, gen, instruction, prefix || filler, !!filler, notBefore, endedAt, thinking).catch(e => { this.metric('reply_error', { phase: 'internal', code: errorCode(e), name: e?.name || 'Error' }); if (!this.finished && gen === this.gen) this.fail('The voice reply failed. No fallback voice was used.', 'voice-unavailable', 'reply_internal'); });
    this.speaking = run;
    run.finally(() => { if (this.speaking === run) this.speaking = null; });
  }

  async speak(item, gen, instruction, prefix = '', isFiller = false, notBefore = 0, endedAt = 0, thinking = false) {
    let said = '', interrupted = true, firstText = 0, firstAudio = 0, voiceFailed = false, warned = false, composed = 0;
    const skipped = [], clipped = []; // phrases that were shown but never voiced (their synthesis failed); streamed phrases whose audio broke off after it began
    const lang = this.spoken(); // one voice per reply, even if the consultant switches mid-reply
    const marker = new EndMarker(); // the talker's end-of-interview token is never spoken or shown
    const t0 = this.now();
    // Text travels with its audio and reaches the screen when that audio is actually sent for playback (pace()), so it
    // never shows words ATLAS has not started to say, and a withdrawn piece never appears.
    let pending = '';
    this.live = { item, text: '' };
    const show = text => { pending += text; };
    const release = () => { // text with no audio of its own
      if (!pending || gen !== this.gen || this.finished) return;
      this.push({ gen, item, bytes: new Uint8Array(0), text: pending }); pending = '';
    };
    // One piece of speech: its audio (being synthesised, or ready), sent for playback once the floor is hers.
    const WARNINGS = { voice: 'ATLAS could not voice part of its reply. Its words are shown on screen and the conversation continues.',
      none: 'ATLAS could not prepare a reply just now. The conversation continues: speak again, or wait a moment.',
      cut: 'ATLAS\'s reply was cut short. The conversation continues.' };
    const warn = (kind = 'voice') => { // a part of the reply could not be produced: say so, keep going (never a fatal error)
      voiceFailed = true;
      if (!warned && gen === this.gen && !this.finished) { warned = true; this.event('quality_warning', { message: WARNINGS[kind] }); }
    };
    const deliver = async (sentence, synthesis, filler = false, lead = false) => {
      let pcm;
      try { pcm = synthesis.stream ? (await synthesis.next()) ?? new Uint8Array(0) : await synthesis; } // a streamed piece: its first chunk (ATL-71)
      catch (e) { // already retried: skip this phrase. Its words go to the screen in order, marked as not voiced (never heard, never recorded as said)
        if (gen !== this.gen || this.finished) return;
        this.metric('reply_error', { phase: 'tts', code: errorCode(e), name: e?.name || 'Error' }); warn();
        const at = pending.indexOf(sentence), cut = at >= 0 ? at + sentence.length : pending.length, piece = pending.slice(0, cut);
        pending = pending.slice(cut); skipped.push(sentence);
        if (piece) this.push({ gen, item, bytes: new Uint8Array(0), text: piece, unvoiced: true });
        if (this.mode === 'gap' && /[?？]/.test(sentence)) this.unask(item);
        return;
      }
      // Never start talking over the consultant (or while their last words are still being transcribed), and leave
      // the extra beat after words that trail off. Any of these can end in a withdrawal (gen changes).
      const blocked = () => this.turnDetector.active || this.sttBusy > 0 || this.now() < notBefore;
      if (blocked() && gen === this.gen && !this.finished) this.setStage('waiting_floor');
      while (blocked() && gen === this.gen && !this.finished) await this.sleep(20);
      if (!firstAudio) {
        firstAudio = this.now(); this.metric('reply', { first_text_ms: Math.round((firstText - t0) * 1000), first_audio_ms: Math.round((firstAudio - t0) * 1000) });
        // The measure of "answers too quick": the consultant's last sound to ATLAS's first sound (numbers only).
        if (endedAt && gen === this.gen) this.metric('reply_gap', { ms: Math.round((this.now() - endedAt) * 1000), filler: isFiller ? 1 : 0, thinking: thinking ? 1 : 0 });
      }
      if (gen !== this.gen || this.finished) { synthesis.cancel?.(); return; }
      // The text of exactly this piece (and any separator before it), not the next sentence's first words already streamed.
      const at = pending.indexOf(sentence), cut = at >= 0 ? at + sentence.length : pending.length, piece = pending.slice(0, cut);
      pending = pending.slice(cut);
      this.setStage('playing', true);
      if (!lead) composed++; // her composed speech, not the cached greeting or acknowledgement
      const send = (bytes, text) => { for (let i = 0; i < bytes.length; i += CHUNK) this.push({ gen, item, bytes: bytes.subarray(i, Math.min(bytes.length, i + CHUNK)), text: i ? '' : text, lead }); };
      send(pcm, piece);
      if (synthesis.stream && pcm.length) { // the rest of a streamed piece, as it arrives; a failure here (already measured) ends the piece quietly
        for (;;) {
          let more; try { more = await synthesis.next(); } catch { if (synthesis.partial && gen === this.gen && !this.finished) { warn('cut'); clipped.push(sentence); } break; } // the words were shown with the first chunk, the rest was never voiced: say so
          if (gen !== this.gen || this.finished) { synthesis.cancel(); return; }
          if (!more) break;
          send(more, '');
        }
      }
      if (filler) this.fillerMs[item] = (this.fillerMs[item] || 0) + pcm.length / 48; // the acknowledgement's own audio, not counted as her reply
    };
    // Pipelined: a piece is synthesised as soon as its text is complete, while the piece before it is still being
    // synthesised or waiting for the floor (at most SYNTH_AHEAD at once). Deliveries run strictly one after another, so
    // audio and text keep their order and every wait above applies to each piece exactly as before.
    let chain = Promise.resolve(); const inflight = [];
    const say = async piece => {
      const text = speakable(piece); // markup is never voiced; the screen keeps it
      if (!text) return; // nothing to say: its text goes out with the next piece (or release())
      const streamIt = this.streaming && typeof this.ai.synthesizeStream === 'function' && !(text.length <= 220 && PCM_CACHE.has(lang + '|' + this.voiceFor(lang) + '|' + text)); // ATL-71: a cached piece plays as today
      const synthesis = streamIt ? this.streamSynth(text, lang, gen) : this.synth(text, lang, true, gen);
      if (!streamIt) synthesis.catch(() => {}); // a failure surfaces where it is delivered
      chain = chain.then(() => deliver(piece, synthesis)); chain.catch(() => {});
      inflight.push(chain);
      while (inflight.length >= SYNTH_AHEAD) await inflight.shift();
    };
    try {
      if (prefix) { // cached greeting or acknowledgement: audible within milliseconds, while the model prepares the rest
        if (!firstText) firstText = this.now();
        show((this.replies > 1 ? '\n\n' : '') + prefix + ' '); said = prefix + ' ';
        const before = this.sentMs[item] || 0;
        await deliver(prefix, this.synth(prefix, lang, true, gen), isFiller, true); if (gen !== this.gen || this.finished) return;
        if (!isFiller) { // protect exactly the greeting's audio: until the browser confirms it played (capped)
          this.protectedItem = item; this.protectedMs = (this.sentMs[item] || 0) + this.queue.filter(c => c.item === item).reduce((n, c) => n + c.bytes.length, 0) / 48 - before;
          this.protectedDeadline = this.now() + this.protectedMs / 1000 + 3;
        }
      }
      const notes = [...this.paceNotes(), prefix ? (isFiller ? `ALREADY SAID (server): you have just said "${prefix}" out loud. Continue naturally from there; do not start with another short acknowledgement.`
        : `ALREADY SAID (server): you have just greeted the consultant with: "${prefix}". Do not repeat it or introduce yourself again.`) : ''];
      const guidance = instruction === TIME_UP ? null : this.guidance, gap = this.mode === 'gap';
      // Gap mode: the ask this reply carries, fixed now that it is composed. A normal reply or the opening carries the plan's
      // ask; a reflect-back (the plan has no ask left) and the closing carry none, and once heard they close the answer
      // window, so a confirmation or a goodbye answers no ask. A re-ask after a noise leaves the window as it is; so does a
      // nudge while they are mid-answer, unless that reply goes on to ask a question: from it on, it carries the plan's ask.
      if (gap && (instruction === undefined || instruction === GAP_OPENING || instruction === TIME_UP)) this.askByItem.set(item, guidance?.askId ?? null);
      let asked = false;
      const carry = s => { if (gap && instruction === STILL_THINKING && !asked && /[?？]/.test(s)) { asked = true; this.askByItem.set(item, guidance?.askId ?? null); } };
      // First words fast (the first sentence, or a first clause of 40 characters), then whole phrases (speech.js Phrases).
      const phrases = new Phrases();
      const st = { failed: false, finish: null };
      for await (const raw of this.talk(talkerMessages(this.project, guidance, this.history, instruction, notes, gap ? this.gapAsks : null, this.talkerPolicy), gen, st)) {
        if (gen !== this.gen || this.finished) return;
        const delta = marker.feed(raw);
        if (!delta) continue;
        if (!firstText) firstText = this.now();
        show(!said && this.replies > 1 ? '\n\n' + delta : delta);
        said += delta;
        for (const piece of phrases.feed(delta)) { carry(piece); await say(piece); if (gen !== this.gen) return; }
        if (!this.synthing && this.replyStage !== 'waiting_floor') this.setStage('composing'); // waiting for the model's next words
      }
      if (st.finish === 'length') this.metric('reply_truncated', {});
      if (st.failed) warn(said.trim() ? 'cut' : 'none'); // the talker failed or stalled: the reply ends with what it had
      const rest = marker.flush();
      if (rest && gen === this.gen) { show(rest); said += rest; }
      if (gen === this.gen) for (const piece of [...phrases.feed(rest), ...phrases.flush()]) { carry(piece); await say(piece); }
      await chain; // every piece sent, or dropped by a withdrawal or an interruption
      release(); // anything left that produced no audio of its own
      interrupted = gen !== this.gen;
      if (!interrupted && voiceFailed && !composed) { // no composed sound from this reply because of failures (a cached acknowledgement does not count); several in a row is unrecoverable
        if (++this.mute >= MUTE_REPLIES) return this.fail('The voice service is not responding. No fallback voice was used.', 'voice-unavailable', 'voice_unavailable');
      } else if (composed) this.mute = 0;
      // Backstop: a reply that still asks a question is not a closing, whatever token it carries (admin may end at will).
      const closes = instruction === TIME_UP || (marker.seen && (this.admin || !said.includes('?')));
      if (marker.seen && !closes) this.metric('end_ignored', {});
      if (!interrupted && closes && this.turns >= 1) { if (composed) this.wrapUp(item, gen); else this.metric('wrap_unheard', {}); } // a closing nobody heard does not end the interview
    } finally {
      if (gen === this.gen && ['composing', 'synthesizing', 'waiting_floor', 'playing'].includes(this.replyStage)) this.setStage('listening');
      let text = said.trim();
      for (const sk of skipped) { const w = sk.trim(), i = w ? text.indexOf(w) : -1; if (i >= 0) text = text.slice(0, i + w.length) + ' [shown on screen, not voiced]' + text.slice(i + w.length); }
      for (const sk of clipped) { const w = sk.trim(), i = w ? text.indexOf(w) : -1; if (i >= 0) text = text.slice(0, i + w.length) + ' [cut off]' + text.slice(i + w.length); }
      if (text && !this.discarded.has(item) && !this.recorded.has(item)) {
        // Stopped by anything other than interrupt()/withdraw()/end() (e.g. a voice failure): only what was voiced counts.
        const content = interrupted ? (this.live?.item === item ? this.live.text.trim() : '') && this.live.text.trim() + ' [cut off]' : text;
        if (content) { const entry = { role: 'assistant', content }; this.history.push(entry); this.committed = { item, entry }; }
      }
    }
  }

  async wrapUp(item, gen) {
    // ATLAS closed the interview. Wait until the closing line has played (acknowledged playback, or wall-clock when the
    // browser sends no acknowledgements), then until the consultant is not mid-sentence. If they add something, the
    // conversation simply continues. Only then ask the browser to end through its normal End path.
    const turns = this.turns; this.setStage('wrapping');
    const done = () => { if (this.replyStage === 'wrapping') this.setStage('listening'); };
    for (let i = 0; i < 300 && gen === this.gen && !this.finished; i++) {
      const queued = this.queue.some(c => c.item === item), ahead = (this.sentMs[item] || 0) - (this.playedMs[item] || 0);
      if (!queued && (ahead <= 40 || this.now() >= this.nextTime + 0.3)) break;
      await this.sleep(100);
    }
    await this.sleep(400);
    for (let i = 0; i < 100 && (this.turnDetector.active || this.sttBusy > 0) && !this.finished; i++) await this.sleep(200);
    done();
    if (gen !== this.gen || this.finished || this.ending || this.turns !== turns) return;
    this.metric('wrap_up', { turns: this.turns });
    this.wrapped = true;
    this.event('wrap_up', { message: 'ATLAS closed the interview. Preparing your report.' });
  }

  async report() {
    if (!this.ai.report || !this.ledger?.transcripts.size) return null;
    this.event('reporting', { message: 'Writing your interview report.' });
    const t0 = this.now();
    for (let attempt = 1; attempt <= 2; attempt++) {
      let timer;
      // The timer owns this error: a provider that rejects first with the abort is still a timeout, a message alone is not.
      const ac = new AbortController(), timeoutErr = Object.assign(new Error('timeout'), { code: 'TIMEOUT' });
      const timedOut = e => e?.code === 'TIMEOUT' || (ac.signal.aborted && ac.signal.reason?.code === 'TIMEOUT' && (e?.name === 'AbortError' || e?.message === 'aborted'));
      try {
        const timeout = new Promise((_, reject) => { timer = setTimeout(() => { ac.abort(timeoutErr); reject(timeoutErr); }, attempt === 1 ? 25000 : 15000); });
        const report = parseReport(await Promise.race([this.ai.report(reportMessages(this.history, this.ledger.notes(), this.ledger.stage), { signal: ac.signal }), timeout]));
        this.metric('report', { ms: Math.round((this.now() - t0) * 1000), ok: report ? 1 : 0, attempt });
        if (report) return report;
      } catch (e) { this.metric('report_error', { name: timedOut(e) ? 'Timeout' : e?.name || 'Error', attempt }); if (timedOut(e)) return null; }
      finally { clearTimeout(timer); }
    }
    return null;
  }

  showText(item, text, unvoiced = false) {
    this.event('agent_text', { text });
    if (this.shown.item !== item) this.shown = { item, chars: 0 };
    this.shown.chars += text.length;
    if (this.live?.item === item && !unvoiced) this.live.text += text; // what she actually said, never a skipped phrase
  }

  push(chunk) { this.queue.push(chunk); if (this.waiter) { const w = this.waiter; this.waiter = null; w(); } }

  async pace() {
    // Real-time paced playback, identical to the Python route: 20 ms chunks, stale generations dropped.
    while (!this.finished) {
      if (!this.queue.length) { this.dry = true; await new Promise(r => { this.waiter = r; }); continue; }
      const { gen, item, bytes, text, lead, unvoiced } = this.queue.shift();
      if (gen !== this.gen) continue;
      if (bytes.length) { // underrun: the queue ran dry mid-reply, and more of the same reply came after her audio had run out
        // Only once the reply's own composed speech has started: the wait after a greeting or acknowledgement is planned.
        const gap = this.now() - this.nextTime;
        if (this.dry && item === this.composedItem && gap > UNDERRUN_S) this.metric('underrun', { gap_ms: Math.round(gap * 1000) });
        this.dry = false;
        if (!lead) this.composedItem = item;
      }
      // Bounded lead over acknowledged playback (browser ring buffer holds 350 ms). Without acknowledgements
      // (older clients, background tabs) fall back to wall-clock pacing after ~1 s of waiting.
      // A full second waited and still ahead means acknowledgements are not arriving (ack_timeout): from then on the wall clock
      // paces the audio (the sleep to nextTime below) and no chunk waits for an acknowledgement, until one shows this item
      // level again (onText). One wait, not one wait per chunk.
      const ahead = () => (this.sentMs[item] || 0) - (this.playedMs[item] || 0), live = () => gen === this.gen && !this.finished;
      if (!this.ackStalled) {
        let wait = 0;
        for (; wait < 50 && ahead() > LEAD_MS && live(); wait++) await this.sleep(20);
        if (wait >= 50 && ahead() > LEAD_MS && live()) { this.ackStalled = true; if (isPlaying(this.playback)) this.play('ack_stalled'); this.metric('ack_timeout', { ahead_ms: Math.round(ahead()) }); }
      }
      if (gen !== this.gen || this.finished) continue;
      if (this.currentItem !== item) { this.currentItem = item; this.event('audio_turn', { item_id: item }); }
      if (text) this.showText(item, text, unvoiced);
      if (!bytes.length) continue;
      // Gap mode: the consultant starts hearing a reply that carries an ask (its first composed audio; a greeting or an
      // acknowledgement before it does not count). That is one attempt, and their next turns answer that ask. A reply that
      // carries none (a reflect-back, the closing) is no attempt and closes the window: their next turns answer no ask.
      if (this.askByItem.has(item)) {
        const id = this.askByItem.get(item); this.askByItem.delete(item);
        this.askHeard = { item, id, before: this.openAsk }; if (id) this.gapAttempts[id] = (this.gapAttempts[id] || 0) + 1; this.openAsk = id;
      }
      this.play('send_audio', { at: this.bytesIn, stalled: this.ackStalled }); // where in the microphone stream her audio starts (again)
      this.io.sendBytes(bytes); this.spokenMs += bytes.length / 48; this.lastAudio = this.now(); this.sentAtBytes = this.bytesIn; this.sentMs[item] = (this.sentMs[item] || 0) + bytes.length / 48;
      this.nextTime = Math.max(this.nextTime, this.now()) + bytes.length / 48000;
      await this.sleep(Math.max(0, this.nextTime - this.now()) * 1000);
      // Paced by the wall clock (no usable acknowledgements) and no more audio queued: her audio has ended, whatever the browser reports.
      // Text-only entries still queued play nothing (swarm seed echo-gate-trailing-text).
      if (!this.queue.some(c => c.bytes.length) && this.playback.phase === 'playing_unacked') this.play('wallclock_done', { at: this.bytesIn });
    }
  }

  fail(message, code, reason = 'error_' + code) {
    if (!this.alive) return; // closing or closed: a second failure changes nothing
    this.event('error', { message, code }); this.stopCode = String(code || '');
    return this.end(false, reason);
  }

  end(clean, reason = 'unspecified') {
    // One end per session: every later call (watch() at the wall cap, a socket close, a second End) shares this one.
    if (this.ending) return this.ending;
    this.go('end');
    if (this.flux) { const f = this.flux; this.flux = null; f.close?.(); } // ATL-73
    // One metric for every way a session can end: an enum label and numbers, never text from the conversation.
    this.metric('session_end', { reason, elapsed_s: this.startedAt ? Math.round(this.now() - this.startedAt) : 0, replies: this.replies,
      played_ms: Math.round(Object.values(this.playedMs).reduce((n, v) => n + v, 0)) });
    this.emitRun(reason);
    this.ending = (async () => {
      this.recordLive(' [cut off when the interview ended]');
      if (clean) this.finalWords();
      this.gen += 1; this.abortStale(); clearInterval(this.timer); this.queue = [];
      if (this.waiter) { const w = this.waiter; this.waiter = null; w(); }
      if (clean) {
        await Promise.race([this.sttChain, this.sleep(8000)]); // the consultant's last words are still being transcribed
        if (this.pending.size) await Promise.race([Promise.allSettled([...this.pending]), this.sleep(10000)]);
      }
      this.go('finish');
      if (this.waiter) { const w = this.waiter; this.waiter = null; w(); }
      this.event('audio_stopped');
      if (clean && this.capture && this.ledger) {
        // Gap mode writes no report: its answers go back only through the consultant's explicit clicks (§F2.1 step 6).
        const gap = this.mode === 'gap', report = gap ? null : await this.report();
        this.event('notes', { transcript: [...this.ledger.transcripts.values()].join('\n\n'), sections: this.ledger.notes(), status: 'candidate', report, mode: this.mode, config: this.configRecord(), ...this.sandboxRecord(),
          ...(gap ? { gap: { requestId: this.gapRequest, results: this.gapResults() } } : {}),
          message: 'Unverified speech recognition and quote-linked candidate notes. Correct omissions and errors before adding to the project. The final cut-off utterance may be incomplete.' });
      } else if (clean) this.event('notes', { transcript: '', sections: null, status: 'not-enabled', mode: this.mode, config: this.configRecord(), ...this.sandboxRecord(), message: 'Transcript capture was off. No consultant notes were stored.' });
      this.event('ended', { message: 'Microphone and voice service closed.' });
      this.io.close();
    })();
    return this.ending;
  }
}
