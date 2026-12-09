// Interaction Studio store and admin API (ATL-60 decision, ATL-65). Drafts, immutable published versions and the active pointer live in
// the global LibraryStore. Every route here sits behind the Worker's /api/library forward (Access, CSRF, origin) and then behind
// operate.js deny() (verified admin, verified tenant when enforced); the two runtime reads are for the system role (the Interview
// Durable Object) and for an admin previewing a draft. Nothing here lets an agent approve or publish: a person calls publish.
// Publishing is gated (409) on a passing replay evaluation of the exact draft hash, a note, and, for audio-path changes, three
// sandbox runs. The evaluation itself (ATL-67) and the sandbox run table (ATL-61) do not exist yet: recordEval() is the store side
// of the first, and sandboxRunsFor() answers 0 until the second lands, so an audio-path change cannot be published today.
import { MIGRATIONS } from './library.js';
import { fail, obj } from './util.js';
import { sameTenant } from './authz.js';
import { DEFAULT_V0, MAX_CONFIG_BYTES, VOICE_ALLOWLIST, TALKER_ALLOWLIST, TURN_ENGINES, validate, hashConfig, canonical, assembleParts, assembleOpeningParts, assemble } from './interaction.js';

export const NOTE_CHARS = 200, SANDBOX_RUNS_NEEDED = 3, EVAL_BYTES = 8192;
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

// The sandbox run table (voice_runs) belongs to ATL-61. Until it exists there are no runs to count: 0 means an audio-path change
// cannot pass the publish gate yet. Tests replace the hook; ATL-61 replaces this function.
export async function sandboxRunsFor(lib, hash) { void lib; void hash; return 0; }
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

// Changes the audio path (a voice, a timing, the turn engine) need sandbox runs; wording and the time plan do not.
const AUDIO_PACING = ['earlyPause', 'turnProbability', 'endSilence', 'thinkingPause', 'fillerWords'];
export function audioPathChanged(from, to) {
  const pick = c => ({ voice: c.voice, turnEngine: c.turnEngine, pacing: Object.fromEntries(AUDIO_PACING.map(k => [k, c.pacing?.[k]])) });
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
    allowlists: { voices: VOICE_ALLOWLIST, talkers: TALKER_ALLOWLIST, turnEngines: TURN_ENGINES } };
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
  if (body.data !== undefined) data = bodyData(body);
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
  const r = validate(data, { forPublish: body.forPublish === true });
  let preview = null;
  if (!r.errors.length) {
    const { talkerPolicy, opening } = assemble(data, { version: 1 });
    preview = { parts: assembleParts(data, { version: 1 }), openingParts: assembleOpeningParts(data), talkerPolicy, opening };
  }
  return { body: { hash: row.hash, errors: r.errors, warnings: r.warnings, preview } };
}
async function publishDraft(lib, user, id, body) {
  const row = draftRow(lib, user, id);
  const want = expected(body), note = clean(body.note, NOTE_CHARS);
  if (!note) throw fail(400, 'A note is required.');
  if (note.length > NOTE_CHARS) throw fail(400, `The note is at most ${NOTE_CHARS} characters.`);
  if (row.status !== 'open') throw fail(409, 'This draft is ' + row.status + ' and cannot be published.');
  if (row.hash !== want) throw fail(409, 'The draft changed since you loaded it. Reload and try again.');
  const data = parse(row.data);
  if (!data || await hashConfig(data) !== row.hash) throw fail(409, 'The stored draft does not match its hash.');
  const r = validate(data, { forPublish: true });
  if (r.errors.length) return rejected('The config cannot be published.', r);
  const ev = parse(row.eval);
  if (row.eval_hash !== row.hash || ev?.passed !== true) throw fail(409, 'Publishing needs a passing replay evaluation of this exact draft. Run the evaluation, and run it again after any edit.');
  const current = activeOf(lib), live = await configOf(lib, current.version);
  if (audioPathChanged((live || { data: DEFAULT_V0 }).data, data)) {
    const runs = Number(await hooks.sandboxRunsFor(lib, row.hash)) || 0;
    if (runs < SANDBOX_RUNS_NEEDED) throw fail(409, `This changes the voice, the pacing timings or the turn engine, so it needs at least ${SANDBOX_RUNS_NEEDED} sandbox runs of this exact draft that ended with no failure (found ${runs}).`);
  }
  const out = lib.recorded(() => {
    const now = lib.rows('SELECT hash, status FROM interaction_drafts WHERE id = ?', row.id)[0];
    if (!now || now.hash !== row.hash || now.status !== 'open') throw fail(409, 'The draft changed since you loaded it. Reload and try again.');
    const next = Number(lib.rows('SELECT COALESCE(MAX(version), 0) AS v FROM interaction_versions')[0].v) + 1;
    lib.exec('INSERT INTO interaction_versions (version, data, hash, base_version, author, note, eval, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      next, row.data, row.hash, row.base_version, user.email, note, row.eval, lib.now());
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

// The store side of the replay evaluation (ATL-67 runs it). The result is kept against the hash it was run on.
export function recordEval(lib, id, hash, result, by = 'atlas') {
  ensure(lib);
  if (!ID.test(String(id)) || !lib.rows('SELECT 1 AS x FROM interaction_drafts WHERE id = ?', String(id)).length) throw fail(404, 'Draft not found.');
  if (typeof hash !== 'string' || !HASH.test(hash)) throw fail(400, 'An evaluation is recorded against a draft hash.');
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw fail(400, 'An evaluation result is an object.');
  const text = canonical(result);
  if (new TextEncoder().encode(text).length > EVAL_BYTES) throw fail(413, 'The evaluation result is too large.');
  lib.recorded(() => {
    lib.exec('UPDATE interaction_drafts SET eval = ?, eval_hash = ? WHERE id = ?', text, hash, String(id));
    lib.log('library', by, 'interaction eval', `${hash8(hash)} ${result.passed === true ? 'pass' : 'fail'}`);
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
      return draftRuntime(lib, user, b);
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
    if (method === 'POST' && b && c === 'publish' && rest.length === 3) return publishDraft(lib, user, b, body);
    if (method === 'POST' && b && c === 'discard' && rest.length === 3) return discardDraft(lib, user, b);
    if (method === 'GET' && b && c === 'runtime' && rest.length === 3) return draftRuntime(lib, user, b);
  }
  if (method === 'POST' && a === 'rollback' && !b) return rollback(lib, user, body);
  throw fail(404, 'Not found.');
}
function draftRuntime(lib, user, id) {
  const row = draftRow(lib, user, id);
  return { body: { version: 'draft', hash: row.hash, data: parse(row.data) } };
}
