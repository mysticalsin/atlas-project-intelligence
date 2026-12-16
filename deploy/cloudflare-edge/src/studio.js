// Interaction Studio store and admin API (ATL-60 decision, ATL-65). Drafts, immutable published versions and the active pointer live in
// the global LibraryStore. Every route here sits behind the Worker's /api/library forward (Access, CSRF, origin) and then behind
// operate.js deny() (verified admin, verified tenant when enforced); the two runtime reads are for the system role (the Interview
// Durable Object) and for an admin previewing a draft. Nothing here lets an agent approve or publish: a person calls publish.
// Publishing is gated (409) on a passing replay evaluation of the exact draft hash, a note, and, for audio-path changes, three
// sandbox runs. The replay evaluation is ATL-67 (simulate and eval below); sandbox runs are the clean sandbox rows of voice_runs for that draft hash (ATL-61).
import { MIGRATIONS } from './library.js';
import { runsReport, sandboxRunCount } from './voice-runs.js';
import { fail, obj } from './util.js';
import { sameTenant } from './authz.js';
import { aiOff, aiOffError } from './kill-switches.js';
import { normalize, languageNote } from './languages.js';
import { talkerMessages } from './session.js';
import { SCENARIOS, PERSONALITY_SCENARIOS, scenariosFor, checkReply } from './studio-scenarios.js';
import { assertTalkerCanCarry } from './talker-capacity.js';
import { DEFAULT_V0, MAX_CONFIG_BYTES, VOICE_ALLOWLIST, TALKER_ALLOWLIST, TURN_ENGINES, validate, hashConfig, canonical, assembleParts, assembleOpeningParts, assemble, applyPreset, library, PRESETS } from './interaction.js';

export const NOTE_CHARS = 200, SANDBOX_RUNS_NEEDED = 3, EVAL_BYTES = 8192, SIM_TURNS = 20, SIM_TURN_CHARS = 1000, EVAL_PARALLEL = 4, TALKER_TIMEOUT_MS = 30000;
const ID = /^[0-9a-f]{32}$/, HASH = /^[0-9a-f]{64}$/;

const DDL = [
  `CREATE TABLE IF NOT EXISTS interaction_drafts (id TEXT PRIMARY KEY, base_version INTEGER, data TEXT, hash TEXT,
  author TEXT, tenant TEXT NOT NULL DEFAULT '', created_at TEXT, updated_at TEXT, eval TEXT, eval_hash TEXT, status TEXT)`,
  `CREATE TABLE IF NOT EXISTS interaction_versions (version INTEGER PRIMARY KEY, data TEXT NOT NULL, hash TEXT NOT NULL,
  base_version INTEGER, author TEXT, note TEXT, eval TEXT, created_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS interaction_active (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL,
  set_by TEXT, set_at TEXT, reason TEXT)`,
  'CREATE INDEX IF NOT EXISTS interaction_drafts_tenant ON interaction_drafts(tenant, status)',
];
const TRIGGERS = ['interaction-versions-no-update', 'interaction-versions-no-delete', 'interaction-versions-no-replace'];
const ensured = new WeakSet();
export function ensure(lib) {
  if (ensured.has(lib)) return;
  lib.schema(() => {
    for (const q of DDL) lib.exec(q);
    for (const name of TRIGGERS) lib.exec(MIGRATIONS[name]);
  });
  ensured.add(lib);
}

// Sandbox runs (voice_runs, ATL-61) of exactly this draft hash that ended without a failure. Tests replace the hook.
export async function sandboxRunsFor(lib, hash) { return sandboxRunCount(lib, hash); }
export const hooks = { sandboxRunsFor };

const parse = (text, fallback = null) => { try { return JSON.parse(text) ?? fallback; } catch { return fallback; } };
const clone = x => JSON.parse(JSON.stringify(x));
let v0Hash = null;
const defaultHash = () => (v0Hash ||= hashConfig(DEFAULT_V0));
const hash8 = h => String(h).slice(0, 8);
const enforced = user => user.tenantEnforced === true;
const tenantOf = user => (enforced(user) ? String(user.tenant || '').toLowerCase() : '');
const visible = (row, user) => !enforced(user) || sameTenant(row.tenant, user.tenant, true);
const bytes = v => new TextEncoder().encode(canonical(v)).length;
const clean = (v, max) => (typeof v === 'string' ? v.trim() : '').slice(0, max + 1);
const rejected = (error, r) => ({ status: 400, body: { error, errors: r.errors, warnings: r.warnings } });

function activeOf(lib) {
  const r = lib.rows('SELECT version, set_by, set_at, reason FROM interaction_active WHERE id = 1')[0];
  return r ? { version: Number(r.version), setBy: r.set_by, setAt: r.set_at, reason: r.reason } : { version: 0, setBy: null, setAt: null, reason: null };
}
// A stored version, or the compiled default for 0. A pointer at a missing or unreadable row yields null.
async function configOf(lib, version) {
  if (version === 0) return { version: 0, hash: await defaultHash(), data: clone(DEFAULT_V0) };
  const r = lib.rows('SELECT * FROM interaction_versions WHERE version = ?', version)[0];
  const data = r && parse(r.data);
  return data ? { version, hash: r.hash, data, note: r.note, author: r.author, baseVersion: r.base_version, createdAt: r.created_at, eval: parse(r.eval) } : null;
}
function draftRow(lib, user, id) {
  const row = ID.test(String(id)) ? lib.rows('SELECT * FROM interaction_drafts WHERE id = ?', String(id))[0] : null;
  if (!row || !visible(row, user)) throw fail(404, 'Draft not found.');
  return row;
}
const draftView = row => {
  const ev = parse(row.eval);
  return { id: row.id, baseVersion: row.base_version, hash: row.hash, data: parse(row.data), status: row.status, author: row.author, createdAt: row.created_at, updatedAt: row.updated_at,
    evalPassed: ev?.passed === true, evalCurrent: !!row.eval_hash && row.eval_hash === row.hash };
};
const listView = row => { const { data, ...rest } = draftView(row); void data; return rest; };
const bodyData = (body) => {
  const data = body.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail(400, 'data must be a config object.');
  if (bytes(data) > MAX_CONFIG_BYTES) throw fail(413, `The config is larger than ${MAX_CONFIG_BYTES} bytes.`);
  return data;
};
const expected = body => { if (typeof body.expectedHash !== 'string' || !HASH.test(body.expectedHash)) throw fail(400, 'expectedHash is required.'); return body.expectedHash; };
const setPointer = (lib, user, version, reason) => {
  const at = lib.now();
  if (lib.rows('SELECT 1 AS x FROM interaction_active WHERE id = 1').length) lib.exec('UPDATE interaction_active SET version = ?, set_by = ?, set_at = ?, reason = ? WHERE id = 1', version, user.email, at, reason);
  else lib.exec('INSERT INTO interaction_active (id, version, set_by, set_at, reason) VALUES (1, ?, ?, ?, ?)', version, user.email, at, reason);
};

// Changes the audio path (a voice, speech streaming, a timing, the turn engine) need sandbox runs; wording and the time plan do not.
const AUDIO_PACING = ['earlyPause', 'turnProbability', 'endSilence', 'thinkingPause', 'fillerWords'];
export function audioPathChanged(from, to) {
  const pick = c => ({ voice: { ...c.voice, streaming: c.voice?.streaming === true }, turnEngine: c.turnEngine, pacing: Object.fromEntries(AUDIO_PACING.map(k => [k, c.pacing?.[k]])) });
  return canonical(pick(from)) !== canonical(pick(to));
}

// ---- operations -----------------------------------------------------------------------------------------------------
async function overview(lib, user) {
  const rows = lib.rows('SELECT * FROM interaction_drafts ORDER BY updated_at DESC LIMIT 200').filter(r => visible(r, user));
  const versions = lib.rows('SELECT version, hash, base_version, author, note, created_at FROM interaction_versions ORDER BY version DESC LIMIT 200')
    .map(r => ({ version: r.version, hash: r.hash, baseVersion: r.base_version, author: r.author, note: r.note, createdAt: r.created_at }));
  const active = activeOf(lib);
  const cfg = await configOf(lib, active.version);
  return { active: { ...active, hash: cfg ? cfg.hash : await defaultHash() }, v0Hash: await defaultHash(), versions, drafts: rows.map(listView),
    allowlists: { voices: VOICE_ALLOWLIST, talkers: TALKER_ALLOWLIST, turnEngines: TURN_ENGINES }, library: { ...library(), scenarios: { base: SCENARIOS.length, personality: PERSONALITY_SCENARIOS.length } } };
}
async function versionView(lib, raw) {
  if (!/^\d+$/.test(raw)) throw fail(400, 'A version is a whole number.');
  const cfg = await configOf(lib, Number(raw));
  if (!cfg) throw fail(404, 'Version not found.');
  return cfg;
}
async function createDraft(lib, user, body) {
  const base = body.baseVersion === undefined ? activeOf(lib).version : body.baseVersion;
  if (!Number.isInteger(base) || base < 0) throw fail(400, 'baseVersion is a whole number from 0.');
  let data;
  if (body.preset !== undefined) { // ATL-115: a preset is an overlay on the base version, saved as an ordinary open draft (never published here)
    if (body.data !== undefined) throw fail(400, 'Give a preset or a config, not both.');
    if (typeof body.preset !== 'string' || !Object.hasOwn(PRESETS, body.preset)) throw fail(400, 'Unknown preset.');
    const cfg = await configOf(lib, base); if (!cfg) throw fail(404, 'Version not found.');
    data = applyPreset(cfg.data, body.preset);
  } else if (body.data !== undefined) data = bodyData(body);
  else { const cfg = await configOf(lib, base); if (!cfg) throw fail(404, 'Version not found.'); data = cfg.data; }
  const r = validate(data);
  if (r.errors.length) return rejected('The config is not valid.', r);
  const row = { id: lib.newId(), base_version: base, data: canonical(data), hash: await hashConfig(data), author: user.email, tenant: tenantOf(user), at: lib.now() };
  lib.recorded(() => lib.exec(`INSERT INTO interaction_drafts (id, base_version, data, hash, author, tenant, created_at, updated_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
    row.id, row.base_version, row.data, row.hash, row.author, row.tenant, row.at, row.at));
  return { status: 201, body: { ...draftView(lib.rows('SELECT * FROM interaction_drafts WHERE id = ?', row.id)[0]), warnings: r.warnings } };
}
async function saveDraft(lib, user, id, body) {
  const row = draftRow(lib, user, id);
  const want = expected(body), data = bodyData(body);
  if (row.status !== 'open') throw fail(409, 'This draft is ' + row.status + ' and can no longer be edited.');
  if (row.hash !== want) throw fail(409, 'The draft changed since you loaded it. Reload and try again.');
  const r = validate(data);
  if (r.errors.length) return rejected('The config is not valid.', r);
  const hash = await hashConfig(data);
  if (hash !== row.hash) {
    lib.recorded(() => {
      const now = lib.rows('SELECT hash, status FROM interaction_drafts WHERE id = ?', row.id)[0];
      if (now.hash !== want || now.status !== 'open') throw fail(409, 'The draft changed since you loaded it. Reload and try again.');
      lib.exec('UPDATE interaction_drafts SET data = ?, hash = ?, updated_at = ? WHERE id = ?', canonical(data), hash, lib.now(), row.id);
    });
  }
  return { body: { ...draftView(lib.rows('SELECT * FROM interaction_drafts WHERE id = ?', row.id)[0]), warnings: r.warnings } };
}
function validateDraft(lib, user, id, body) {
  const row = draftRow(lib, user, id), data = parse(row.data);
  const r = validate(data, { forPublish: body.forPublish === true, publishing: body.forPublish === true });
  let preview = null;
  if (!r.errors.length) {
    const { talkerPolicy, opening } = assemble(data, { version: 1 });
    preview = { parts: assembleParts(data, { version: 1 }), openingParts: assembleOpeningParts(data), talkerPolicy, opening };
  }
  return { body: { hash: row.hash, errors: r.errors, warnings: r.warnings, preview } };
}
const EVAL_NEEDED = 'Publishing needs a passing replay evaluation of this exact draft. Run the evaluation, and run it again after any edit.';
async function publishDraft(lib, user, id, body, env = {}) {
  const row = draftRow(lib, user, id);
  const want = expected(body), note = clean(body.note, NOTE_CHARS);
  if (!note) throw fail(400, 'A note is required.');
  if (note.length > NOTE_CHARS) throw fail(400, `The note is at most ${NOTE_CHARS} characters.`);
  if (row.status !== 'open') throw fail(409, 'This draft is ' + row.status + ' and cannot be published.');
  if (row.hash !== want) throw fail(409, 'The draft changed since you loaded it. Reload and try again.');
  const data = parse(row.data);
  if (!data || await hashConfig(data) !== row.hash) throw fail(409, 'The stored draft does not match its hash.');
  const r = validate(data, { forPublish: true, publishing: true });
  if (r.errors.length) return rejected('The config cannot be published.', r);
  // ATL-110: the published talker serves every interview the voice gate admits, so its account rate limit must carry the gate cap.
  try { if (data.talker?.model) assertTalkerCanCarry(data.talker.model, env); } catch (e) { throw Object.assign(fail(409, e.message + ' Pick a talker whose limit can carry it, or lower VOICE_GATE_CAP.'), { code: e.code || 'talker_capacity' }); }
  if (row.eval_hash !== row.hash || parse(row.eval)?.passed !== true) throw fail(409, EVAL_NEEDED); // checked again in the transaction below
  const current = activeOf(lib), live = await configOf(lib, current.version);
  if (audioPathChanged((live || { data: DEFAULT_V0 }).data, data)) {
    const runs = Number(await hooks.sandboxRunsFor(lib, row.hash)) || 0;
    if (runs < SANDBOX_RUNS_NEEDED) throw fail(409, `This changes the voice, speech streaming, the pacing timings or the turn engine, so it needs at least ${SANDBOX_RUNS_NEEDED} sandbox runs of this exact draft that ended with no failure (found ${runs}).`);
  }
  const out = lib.recorded(() => {
    // Everything the publish depends on is read again here, in the transaction: the evaluation and the active version can change while
    // the checks above await (the stored hash, a sandbox count), and what is published must be what passed, on top of what is live.
    const now = lib.rows('SELECT hash, status, base_version, eval, eval_hash FROM interaction_drafts WHERE id = ?', row.id)[0];
    if (!now || now.hash !== row.hash || now.status !== 'open') throw fail(409, 'The draft changed since you loaded it. Reload and try again.');
    if (now.eval_hash !== now.hash || parse(now.eval)?.passed !== true) throw fail(409, EVAL_NEEDED);
    if (Number(now.base_version) !== activeOf(lib).version) throw fail(409, 'A newer version was published since this draft was made; start a new draft from it.');
    const next = Number(lib.rows('SELECT COALESCE(MAX(version), 0) AS v FROM interaction_versions')[0].v) + 1;
    lib.exec('INSERT INTO interaction_versions (version, data, hash, base_version, author, note, eval, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      next, row.data, row.hash, row.base_version, user.email, note, now.eval, lib.now());
    setPointer(lib, user, next, note);
    lib.exec("UPDATE interaction_drafts SET status = 'published', updated_at = ? WHERE id = ?", lib.now(), row.id);
    lib.log('library', user.email, 'interaction publish', `v${next} ${hash8(row.hash)} from v${current.version}: ${note}`);
    return { version: next, hash: row.hash };
  });
  return { body: out };
}
function discardDraft(lib, user, id) {
  const row = draftRow(lib, user, id);
  if (row.status === 'published') throw fail(409, 'A published draft cannot be discarded.');
  if (row.status !== 'discarded') lib.recorded(() => lib.exec("UPDATE interaction_drafts SET status = 'discarded', updated_at = ? WHERE id = ? AND status = 'open'", lib.now(), row.id));
  return { body: { id: row.id, status: 'discarded' } };
}
async function rollback(lib, user, body) {
  const version = body.version, reason = clean(body.reason, NOTE_CHARS);
  if (!Number.isInteger(version) || version < 0) throw fail(400, 'version is a whole number from 0.');
  if (!reason) throw fail(400, 'A reason is required.');
  if (reason.length > NOTE_CHARS) throw fail(400, `The reason is at most ${NOTE_CHARS} characters.`);
  const cfg = await configOf(lib, version);
  if (!cfg) throw fail(404, 'Version not found.');
  const current = activeOf(lib).version;
  if (current === version) throw fail(409, `Version ${version} is already active.`);
  lib.recorded(() => {
    setPointer(lib, user, version, reason);
    lib.log('library', user.email, 'interaction rollback', `to v${version} ${hash8(cfg.hash)} from v${current}: ${reason}`);
  });
  return { body: { version, hash: cfg.hash } };
}
// What the Interview Durable Object reads at session start. A pointer at a missing or unreadable row never fails an interview: it answers v0.
async function runtime(lib) {
  const active = activeOf(lib);
  const cfg = await configOf(lib, active.version);
  if (cfg) return { body: { version: cfg.version, hash: cfg.hash, data: cfg.data } };
  return { body: { version: 0, hash: await defaultHash(), data: clone(DEFAULT_V0), source: 'fallback' } };
}

// ---- simulate and replay evaluation (ATL-67) -------------------------------------------------------------------------------
// The talker call is injected: ctx.chat({model, messages, temperature, maxTokens}) -> reply text (tests pass a fake). Without one the
// Interview-free default below calls env.AI.run once, non-streaming, with the draft's own model options. Reasoning fields in the answer
// are ignored: only the content is the reply. Messages come from session.js talkerMessages (the same layout a live turn uses) with the
// system policy replaced by the draft's assembled policy, so a draft is tested with exactly the words it would publish.
const contentOf = r => (typeof r?.choices?.[0]?.message?.content === 'string' ? r.choices[0].message.content
  : typeof r?.response === 'string' ? r.response : typeof r?.output_text === 'string' ? r.output_text : '');
function talkerCall(ctx) {
  if (aiOff(ctx.env)) throw aiOffError();
  if (ctx.chat) return ctx.chat;
  const ai = ctx.env?.AI;
  if (!ai || typeof ai.run !== 'function') throw fail(503, 'The talker model is not available on this deployment.');
  return async ({ model, messages, temperature, maxTokens }) => {
    const input = { messages, temperature, max_tokens: maxTokens };
    if (/deepseek/i.test(model)) input.reasoning_effort = 'none'; // the studio default talker answers without hidden reasoning
    return contentOf(await ai.run(model, input));
  };
}
const withTimeout = (p, ms) => { let t; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timeout')), ms); })]).finally(() => clearTimeout(t)); };
async function talk(chat, data, assembled, { project, history, instruction, language }) {
  const notes = language && language !== 'en' ? [languageNote(language, language)] : [];
  const messages = talkerMessages(project, null, history.map(t => ({ role: t.role, content: t.text })), instruction, notes);
  messages[0] = { role: 'system', content: assembled.talkerPolicy };
  const reply = await withTimeout(Promise.resolve(chat({ model: data.talker.model, messages, temperature: data.talker.temperature, maxTokens: data.talker.maxTokens })), TALKER_TIMEOUT_MS);
  return typeof reply === 'string' ? reply.trim() : '';
}
function openDraft(lib, user, id) {
  const row = draftRow(lib, user, id);
  if (row.status !== 'open') throw fail(409, 'This draft is ' + row.status + ' and cannot be tested.');
  const data = parse(row.data), r = validate(data);
  if (!data || r.errors.length) return { row, bad: rejected('The config is not valid.', r) };
  return { row, data, assembled: assemble(data) };
}
function turnsOf(body) {
  const t = body.turns;
  if (!Array.isArray(t) || !t.length || t.length > SIM_TURNS) throw fail(400, `turns is a list of 1 to ${SIM_TURNS} turns.`);
  const out = t.map(x => {
    if (!x || typeof x !== 'object' || !['user', 'assistant'].includes(x.role)) throw fail(400, 'Each turn has a role of user or assistant.');
    if (typeof x.text !== 'string' || !x.text.trim() || Array.from(x.text).length > SIM_TURN_CHARS) throw fail(400, `Each turn has text of 1 to ${SIM_TURN_CHARS} characters.`);
    return { role: x.role, text: x.text };
  });
  if (out.at(-1).role !== 'user') throw fail(400, 'The last turn must be the consultant\'s.');
  return out;
}
async function simulate(ctx, id) {
  const { lib, user, body } = ctx;
  const chat = talkerCall(ctx), history = turnsOf(body);
  let language = null;
  if (body.language !== undefined && body.language !== null && body.language !== '') {
    language = normalize(body.language);
    if (!language) throw fail(400, 'language is a supported language code.');
  }
  const d = openDraft(lib, user, id);
  if (d.bad) return d.bad;
  let reply;
  try { reply = await talk(chat, d.data, d.assembled, { project: SCENARIOS[0].project, history, instruction: null, language }); }
  catch (e) { if (e?.code === 'AI_OFF') throw e; throw fail(502, 'The talker model did not answer.'); }
  const r = checkReply(reply, { id: 'simulate', allowEnd: true, ...(language && language !== 'en' ? { lang: language } : {}) }, { policy: d.assembled.talkerPolicy });
  return { body: { hash: d.row.hash, reply, passed: r.passed, checks: r.checks } };
}
async function runScenario(chat, d, s) {
  try {
    const reply = await talk(chat, d.data, d.assembled, { project: s.project, history: s.history, instruction: s.opening ? d.assembled.opening : null, language: s.lang });
    const r = checkReply(reply, s, { policy: d.assembled.talkerPolicy });
    return { id: s.id, passed: r.passed, failedChecks: r.checks.filter(c => !c.ok).map(c => c.id), reply: reply.slice(0, 200) };
  } catch (e) {
    if (e?.code === 'AI_OFF') throw e;
    return { id: s.id, passed: false, failedChecks: ['reply'], reply: '' }; // a dead or slow model fails the scenario; its message is not kept
  }
}
async function evaluate(ctx, id) {
  const { lib, user } = ctx;
  const chat = talkerCall(ctx), d = openDraft(lib, user, id);
  if (d.bad) return d.bad;
  const results = [], list = scenariosFor(d.data); // ATL-115: a draft with a personality or an enabled skill also runs the personality scenarios
  for (let i = 0; i < list.length; i += EVAL_PARALLEL) results.push(...await Promise.all(list.slice(i, i + EVAL_PARALLEL).map(s => runScenario(chat, d, s))));
  const passedCount = results.filter(r => r.passed).length;
  const result = { passed: passedCount === list.length, scenarios: list.length, passedCount, failed: results.filter(r => !r.passed).map(r => r.id),
    hash: d.row.hash, model: d.data.talker.model, results };
  recordEval(lib, d.row.id, d.row.hash, result, user.email);
  return { body: result };
}

// The store side of the replay evaluation (ATL-67 runs it). The result is kept against the hash it was run on.
export function recordEval(lib, id, hash, result, by = 'atlas') {
  ensure(lib);
  const found = ID.test(String(id)) ? lib.rows('SELECT status FROM interaction_drafts WHERE id = ?', String(id))[0] : null;
  if (!found) throw fail(404, 'Draft not found.');
  if (found.status !== 'open') throw fail(409, 'This draft is ' + found.status + ' and its evaluation can no longer change.');
  if (typeof hash !== 'string' || !HASH.test(hash)) throw fail(400, 'An evaluation is recorded against a draft hash.');
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw fail(400, 'An evaluation result is an object.');
  const text = canonical(result);
  if (new TextEncoder().encode(text).length > EVAL_BYTES) throw fail(413, 'The evaluation result is too large.');
  lib.recorded(() => {
    lib.exec('UPDATE interaction_drafts SET eval = ?, eval_hash = ? WHERE id = ?', text, hash, String(id));
    lib.log('library', by, 'interaction eval', `${hash8(hash)} ${result.passed === true ? 'pass' : 'fail'}${Number.isInteger(result.passedCount) && Number.isInteger(result.scenarios) ? ` ${result.passedCount}/${result.scenarios}` : ''}`);
  });
}

// rest: the path after `studio`. scope 'admin': came through admin/studio (adminRoutes ran deny()). scope 'plain': came through studio/ (library-routes
// ran deny() for an admin; a system caller reaches only the runtime read).
export async function studioRoutes(ctx, rest = [], scope = 'admin') {
  const { method, user, lib } = ctx;
  const body = obj(ctx.body);
  ensure(lib);
  const [a, b, c] = rest;
  if (scope === 'plain') {
    if (method === 'GET' && a === 'runtime' && !b) { if (user.role !== 'system') throw fail(403, 'The runtime read is for the interview service.'); return runtime(lib); }
    if (method === 'GET' && a === 'drafts' && b && c === 'runtime' && rest.length === 3) {
      if (user.role !== 'admin') throw fail(403, 'Only a verified admin can read a draft.');
      return draftRuntime(lib, user, b, true); // the sandbox read: an open draft only
    }
    throw fail(404, 'Not found.');
  }
  if (user.role !== 'admin') throw fail(403, 'The admin dashboard is only for a verified admin.');
  if (method === 'GET' && !a) return { body: await overview(lib, user) };
  if (method === 'GET' && a === 'versions' && b && rest.length === 2) return { body: await versionView(lib, b) };
  if (a === 'drafts') {
    if (method === 'POST' && !b) return createDraft(lib, user, body);
    if (method === 'POST' && b && !c) return saveDraft(lib, user, b, body);
    if (method === 'POST' && b && c === 'validate' && rest.length === 3) return validateDraft(lib, user, b, body);
    if (method === 'POST' && b && c === 'simulate' && rest.length === 3) return simulate(ctx, b);
    if (method === 'POST' && b && c === 'eval' && rest.length === 3) return evaluate(ctx, b);
    if (method === 'POST' && b && c === 'publish' && rest.length === 3) return publishDraft(lib, user, b, body, ctx.env);
    if (method === 'POST' && b && c === 'discard' && rest.length === 3) return discardDraft(lib, user, b);
    if (method === 'GET' && b && c === 'runtime' && rest.length === 3) return draftRuntime(lib, user, b);
  }
  if (method === 'GET' && a === 'runs' && !b) return { body: runsReport(lib, user, ctx.url) };
  if (method === 'POST' && a === 'rollback' && !b) return rollback(lib, user, body);
  throw fail(404, 'Not found.');
}
function draftRuntime(lib, user, id, openOnly = false) {
  const row = draftRow(lib, user, id);
  if (openOnly && row.status !== 'open') throw fail(409, 'This draft is ' + row.status + ' and cannot be tested live.');
  return { body: { version: 'draft', hash: row.hash, data: parse(row.data) } };
}
