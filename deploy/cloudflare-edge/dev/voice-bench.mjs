// Voice session benchmark: runs a real Session (src/session.js) through deterministic fault scenarios with a fake AI and a
// scripted browser, and prints one JSON array plus a markdown table. Dev tool: never deployed, no network, no provider calls.
//
// Usage (from deploy/cloudflare-edge):
//   node dev/voice-bench.mjs                      # this checkout's ../src, JSON then markdown
//   node dev/voice-bench.mjs --md                 # markdown table only      (--json: JSON only)
//   node dev/voice-bench.mjs --only halt          # scenarios whose id contains "halt"
//   node dev/voice-bench.mjs --src /path/to/old/deploy/cloudflare-edge/src
//
// Comparing with an older commit (the tool itself always comes from the working tree):
//   mkdir -p $TMPDIR/old && git archive <commit> deploy/cloudflare-edge | tar -x -C $TMPDIR/old
//   node dev/voice-bench.mjs --src $TMPDIR/old/deploy/cloudflare-edge/src
// Extracting only .../src also works for the Session scenarios. app.js imports ../teams and ../generated, so the three
// scenarios that go through the Workers AI adapter (ai_run_hang, sse_no_final_newline) report "n/a" unless the whole
// deploy/cloudflare-edge directory of that commit is extracted. Features the old code lacks (timeouts, session_end, abort
// signals) are reported as they behave: a stuck scenario shows completed=n; a missing metric shows "n/a", never a crash.
//
// Virtual seconds include the greeting (about 2.5 s) that opens every session.
// Columns: survived (still open and no error event; otherwise the end reason), delivered ms of composed reply audio against
// the expected ms, virtual seconds from start to the end of the reply (sleep() advances a virtual clock) and real ms,
// warnings (quality_warning events), fatal errors (error events), metric counts (names only, never text).
// The fake synthesiser returns 50 ms of audio per character, so audio length shows exactly which text was voiced.
// Scenarios marked fatal are expected to end the session (a total TTS outage); every other scenario must survive.
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MS_PER_CHAR = 50, BYTES_PER_MS = 48; // 24 kHz PCM16 mono
const pcmFor = text => new Uint8Array(Math.round(text.length * MS_PER_CHAR * BYTES_PER_MS)).fill(1);
const sentence = n => 'word '.repeat(Math.ceil(n / 5)).slice(0, n - 1) + '.'; // n characters, one sentence, no commas
const REPLY_10S = sentence(200); // 10 s
const START = { type: 'start', consent: true, csrf: 'tok', voice: 'asteria', capture: true, memory: false,
  project: { title: 'Project Falcon (synthetic)', role: 'Designer', sector: 'Insurance', stage: 'Pilot', answers: [] } };
const tick = () => new Promise(r => setImmediate(r));

export async function loadSource(src) {
  const dir = path.resolve(src || path.join(HERE, '..', 'src'));
  const imp = async name => import(pathToFileURL(path.join(dir, name)).href);
  const session = await imp('session.js'), languages = await imp('languages.js'), policy = await imp('policy.generated.js');
  let adapter = null, adapterWhy = '';
  try { adapter = (await imp('app.js')).workersAI; } catch (e) { adapterWhy = 'app.js not importable (' + (e?.code || e?.name) + ')'; }
  return { dir, Session: session.Session, clearPcmCache: session.clearPcmCache || (() => {}), GREETINGS: languages.GREETINGS, FILLERS: languages.FILLERS, TIME_UP: policy.TIME_UP, adapter, adapterWhy };
}

const abortable = o => new Promise((_, rej) => o?.signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
const never = () => new Promise(() => {});

// The scripted browser: acknowledges playback of what it can play. mode 'acks' plays everything; 'none' sends no acknowledgements;
// 'halt' stops playing (and acknowledging) for `haltS` virtual seconds once `afterMs` of composed audio has been sent, dropping
// what arrives meanwhile, then acknowledges again from what it actually played.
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

function scenarios(api) {
  const { GREETINGS, FILLERS, TIME_UP, adapter, adapterWhy } = api;
  const cached = t => t === GREETINGS.en || FILLERS.en.includes(t);
  const greetingMs = GREETINGS.en.length * MS_PER_CHAR, fillerMs = FILLERS.en[0].length * MS_PER_CHAR;
  const say = (...parts) => async function* () { for (const p of parts) yield p; };
  const synth = (fail = () => null) => async (text, _v, _l, o) => { if (cached(text)) return pcmFor(text); const f = fail(text, o); if (f) return f; return pcmFor(text); };
  const aiError = () => Object.assign(new Error('provider failure'), { name: 'AiError', code: 3040 });
  const TWO = ['One phrase of speech that goes on for a while. ', 'Two phrase of speech that goes on for a while too. '];
  const adapterEnv = (run, model = 't') => ({ TALKER_MODEL: model, TTS_MODEL: 'tts', TTS_VOICE: 'v', AI: { run } });
  const sse = chunks => new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(new TextEncoder().encode(x)); c.close(); } });
  const viaAdapter = (run, extra = {}, model) => { const a = adapter(adapterEnv(run, model)); return { chatStream: a.chatStream.bind(a), ...extra }; };
  const needAdapter = () => { if (!adapter) throw Object.assign(new Error(adapterWhy), { na: true }); };
  return [
    { id: 'normal_10s_reply', expected: 10000, ai: { chatStream: say(REPLY_10S), synthesize: synth() } },
    { id: 'tts_fail_once', expected: 10000, ai: { chatStream: say(REPLY_10S), synthesize: (() => { let n = 0; return synth(t => { if (++n === 1) throw aiError(); }); })() } },
    { id: 'tts_fail_twice_skip', expected: TWO[0].trim().length * MS_PER_CHAR, ai: { chatStream: say(...TWO), synthesize: synth(t => { if (t.startsWith('Two')) throw aiError(); }) } },
    { id: 'tts_total_outage_5_replies', fatal: true, expected: 0, replies: 5, ai: { chatStream: say('Thanks. ', 'What was the baseline for it?'), synthesize: synth(() => { throw aiError(); }) } },
    { id: 'tts_hung_phrase', expected: TWO[0].trim().length * MS_PER_CHAR, session: { ttsTimeout: 40 }, ai: { chatStream: say(...TWO), synthesize: synth((t, o) => { if (t.startsWith('Two')) return abortable(o).catch(e => { throw e; }); }) } },
    { id: 'ai_run_hang_before_stream', expected: 'Back again.'.length * MS_PER_CHAR, session: { llmFirstTimeout: 40 },
      ai: () => { needAdapter(); let n = 0; return viaAdapter((_m, _i, _o) => (++n === 1 ? never() : sse(['data: {"response":"Back again."}\n\n'])), { synthesize: synth() }); } },
    { id: 'talker_error_mid_reply', expected: TWO[0].trim().length * MS_PER_CHAR, ai: { async *chatStream() { yield TWO[0]; throw aiError(); }, synthesize: synth() } },
    { id: 'no_playback_acks_whole_reply', expected: 10000, client: { mode: 'none' }, ai: { chatStream: say(REPLY_10S), synthesize: synth() } },
    { id: 'audio_halt_3s_mid_reply', expected: 10000, client: { mode: 'halt', haltS: 3, afterMs: 1500 }, ai: { chatStream: say(REPLY_10S), synthesize: synth() } },
    { id: 'final_sse_line_no_newline', expected: 'Hello there.'.length * MS_PER_CHAR,
      ai: () => { needAdapter(); return viaAdapter(() => sse(['data: {"response":"Hel"}\n\ndata: {"response":"lo there."}']), { synthesize: synth() }); } },
    { id: 'deepseek_reasoning_interleaved', expected: 'Hello there.Next one.'.length * MS_PER_CHAR, // ATL-72: only content is spoken, reasoning and <think> are dropped
      ai: () => { needAdapter(); const d = o => 'data: ' + JSON.stringify(o) + '\n\n';
        return viaAdapter(() => sse([d({ choices: [{ delta: { reasoning_content: 'plan the reply' } }] }), d({ response: '<thi' }), d({ response: 'nk>hidden</think>Hello there.' }), d({ choices: [{ delta: { reasoning: 'more' } }] }), d({ choices: [{ delta: { content: ' Next one.' } }] }) ]), { synthesize: synth() }, '@cf/deepseek-ai/deepseek-v4.1-flash-1017'); } },
    { id: 'barge_in_mid_reply', expected: 2000, bargeInAtMs: 2000, ai: { chatStream: say(REPLY_10S), synthesize: synth() } },
  ].map(sc => ({ ...sc, greetingMs, fillerMs, TIME_UP }));
}

async function runScenario(api, sc, deadlineMs) {
  api.clearPcmCache();
  const events = [], metrics = [], sent = []; let t = 1000, closed = false;
  const ai = { async transcribe() { return ''; }, async analyst() { return []; }, ...(typeof sc.ai === 'function' ? sc.ai() : sc.ai) };
  const h = { events, metrics, sent, now: () => t };
  const s = new api.Session({ ...(sc.session || {}), io: { send: e => events.push(e), sendBytes: b => sent.push({ n: b.length, t }), close: () => { closed = true; } }, ai, csrf: 'tok', voice: 'asteria', model: 'bench',
    now: () => t, sleep: ms => { t += ms / 1000; return tick(); }, metric: (name, v) => metrics.push({ ...v, name }) });
  h.s = s;
  const t0 = t, w0 = Date.now(), client = browser(h, { ...(sc.client || {}), leadMs: api.GREETINGS.en.length * MS_PER_CHAR });
  const idle = () => events.some(e => e.type === 'ready') && !s.busy() && s.queue.length === 0;
  let completed = false, doneAt = null, fillers = 0, started = 0, barged = false;
  await s.onText(JSON.stringify(START));
  const replies = sc.replies || 1;
  for (let i = 0; i < 400000 && Date.now() - w0 < deadlineMs && !s.finished; i++) {
    await tick(); s.lastInput = t; // the microphone keeps streaming
    await client();
    if (sc.bargeInAtMs && !barged && sent.reduce((a, c) => a + c.n, 0) / BYTES_PER_MS - sc.greetingMs >= sc.bargeInAtMs) { barged = true; s.interrupt(); }
    if (idle()) {
      if (started + 1 < replies) { started++; fillers++; s.startReply(undefined, { filler: api.FILLERS.en[0], turn: 1 }); continue; }
      if (doneAt === null) doneAt = t; if (t - doneAt >= 0 && i > 0) { await tick(); await tick(); if (idle()) { completed = true; break; } }
    }
  }
  const virtualS = Math.round((t - t0) * 10) / 10, wallMs = Date.now() - w0;
  const total = sent.reduce((a, c) => a + c.n, 0) / BYTES_PER_MS;
  const delivered = Math.max(0, Math.round(total - (events.some(e => e.type === 'ready') ? sc.greetingMs : 0) - fillers * sc.fillerMs));
  const counts = {}; for (const m of metrics) if (!['tts', 'reply', 'reply_gap', 'session_end', 'stt', 'analyst'].includes(m.name)) counts[m.name] = (counts[m.name] || 0) + 1;
  const end = metrics.find(m => m.name === 'session_end');
  const errs = events.filter(e => e.type === 'error');
  // An old Session answers a fatal failure with an error event and stays open (the browser then closes the socket): not survived.
  const survived = !s.finished && !errs.length;
  const endReason = s.finished ? (end ? end.reason : errs[0] ? 'error:' + errs[0].code + ' (no session_end metric)' : 'ended') : errs.length ? 'error:' + errs.at(-1).code + ' (browser closes)' : 'open';
  const result = { scenario: sc.id, survived, endReason, completed,
    deliveredMs: delivered, expectedMs: sc.expected, virtualS, wallMs, warnings: events.filter(e => e.type === 'quality_warning').length, fatalErrors: errs.length, metrics: counts, expectedFatal: !!sc.fatal };
  if (!s.finished) await s.end(false, 'bench');
  return result;
}

export async function runBench({ src, only = '', deadlineMs = 4000 } = {}) {
  const api = await loadSource(src), out = [];
  for (const sc of scenarios(api).filter(x => x.id.includes(only))) {
    try { out.push(await runScenario(api, sc, deadlineMs)); }
    catch (e) { out.push({ scenario: sc.id, survived: 'n/a', endReason: 'n/a', completed: 'n/a', deliveredMs: 'n/a', expectedMs: sc.expected, virtualS: 'n/a', wallMs: 'n/a', warnings: 'n/a', fatalErrors: 'n/a', metrics: {}, expectedFatal: !!sc.fatal, note: e?.na ? e.message : 'n/a: ' + (e?.name || 'Error') }); }
  }
  return { src: api.dir, results: out };
}

export function markdown({ src, results }) {
  const y = v => v === true ? 'y' : v === false ? 'n' : String(v);
  const rows = results.map(r => `| ${r.scenario}${r.expectedFatal ? ' (fatal expected)' : ''} | ${y(r.survived)} | ${r.endReason} | ${y(r.completed)} | ${r.deliveredMs} / ${r.expectedMs} | ${r.virtualS} | ${r.wallMs} | ${r.warnings} | ${r.fatalErrors} | ${Object.entries(r.metrics).map(([k, v]) => k + '×' + v).join(' ') || '-'}${r.note ? ' (' + r.note + ')' : ''} |`);
  return ['Source: ' + src, '', '| scenario | survived | end reason | completed | delivered / expected ms | virtual s | wall ms | warnings | fatal errors | metrics |', '|---|---|---|---|---|---|---|---|---|---|', ...rows].join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), arg = k => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  const report = await runBench({ src: arg('--src'), only: arg('--only') || '', deadlineMs: Number(arg('--deadline-ms')) || 4000 });
  if (!args.includes('--md')) console.log(JSON.stringify(report, null, 2));
  if (!args.includes('--json')) console.log((args.includes('--md') ? '' : '\n') + markdown(report));
  process.exit(0);
}
