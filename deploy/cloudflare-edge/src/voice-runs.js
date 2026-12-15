// Voice observability store (ATL-61): one numbers-only summary per voice session, written only by the interview service (role system)
// and read only as an admin aggregate. No transcript, audio, name or email is ever stored: the person is the telemetry pseudonym
// (telemetry.js personaKeySync), the tenant comes from the verified identity, every field is clamped, and the rows are purged
// with telemetry retention and erased with the persona (operate.js).
import { fail } from './util.js';
import { TENANT_ID } from './authz.js';
import { personaKeySync } from './telemetry.js';
import { libraryStub } from './library-stub.js';

const DAY = 864e5, MAX_COUNTERS_BYTES = 4096, ROWS = 5000;
// Reasons the session itself reports (session.js end/fail), plus 'other' for anything else. Clean: the person or the clock ended it.
export const END_REASONS = Object.freeze(['client_end', 'client_discard', 'wrap_up', 'time_up', 'socket_close', 'newest_window',
  'socket_error', 'mic_silence', 'frame_budget', 'invalid_frame', 'voice_unavailable', 'reply_internal', 'exception', 'error_voice-contract', 'error_voice-unavailable', 'error_voice-failed', 'subject_blocked', 'other']);
export const CLEAN_REASONS = Object.freeze(['client_end', 'client_discard', 'wrap_up', 'time_up', 'socket_close', 'newest_window']);
const STOP_CODES = ['voice-contract', 'voice-unavailable', 'voice-failed'], SOURCES = ['default', 'published', 'last-known-good', 'v0', 'draft'], MODES = ['full', 'gap'];
const STAGES = ['listening', 'transcribing', 'composing', 'synthesizing', 'waiting_floor', 'playing', 'wrapping'];
const COUNTERS = ['turns', 'replies', 'barge_ins', 'withdrawals', 'echo_ignored', 'stt_error', 'reply_error', 'reply_timeout', 'underruns', 'ack_timeout', 'language_switches', 'rate_limited'];
const TURN_ENGINES = ['classic', 'flux-en', 'flux-en>classic'];
const LABEL = /^[A-Za-z0-9@._:\/-]{1,80}$/, HASH = /^[0-9a-f]{64}$/;

const ensured = new WeakSet();
export function ensure(lib) {
  if (ensured.has(lib)) return;
  lib.schema(() => {
    // The decision table plus config_hash: a sandbox run must map to the exact draft it ran (deviation recorded in ATL-60 and BUILD_STATUS).
    lib.exec(`CREATE TABLE IF NOT EXISTS voice_runs (id TEXT PRIMARY KEY, at TEXT, tenant TEXT, persona TEXT, config_version INTEGER,
      config_source TEXT, config_hash TEXT, sandbox INTEGER, mode TEXT, stt_model TEXT, tts_voice TEXT, talker_model TEXT, duration_s INTEGER,
      end_reason TEXT, stop_code TEXT, p50_gap_ms INTEGER, p95_gap_ms INTEGER, p50_first_audio_ms INTEGER, counters TEXT)`);
    lib.exec('CREATE INDEX IF NOT EXISTS voice_runs_at ON voice_runs(at)');
    lib.exec('CREATE INDEX IF NOT EXISTS voice_runs_persona ON voice_runs(persona)'); // ATL-106: erasure of one person
  });
  ensured.add(lib);
}

const int = (v, max) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(0, Math.round(v))) : null);
const pick = (v, list, fallback) => (list.includes(v) ? v : fallback);
const label = v => (typeof v === 'string' && LABEL.test(v) ? v : '');
const tenantOf = user => String(user.tenant || '').trim().toLowerCase();

function countersOf(raw, engine) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}, out = {};
  for (const k of COUNTERS) out[k] = int(src[k], 1e9) ?? 0;
  const turnEngine = pick(engine, TURN_ENGINES, 'classic');
  if (turnEngine !== 'classic') { out.turn_engine = turnEngine; out.flux_turns = int(src.flux_turns, 1e9) ?? 0; } // ATL-73: only a run that wanted Flux (kept with the counters, no new column); production rows are as before
  out.streamed = src.streamed === 1 ? 1 : 0; // ATL-71: did this run stream its speech (0 or 1)
  out.stalls = {};
  const stalls = src.stalls && typeof src.stalls === 'object' && !Array.isArray(src.stalls) ? src.stalls : {};
  for (const stage of STAGES) { const n = int(stalls[stage], 1e6); if (n) out.stalls[stage] = n; }
  const text = JSON.stringify(out);
  if (text.length > MAX_COUNTERS_BYTES) throw fail(400, 'The counters are too large.');
  return text;
}

// The Interview Durable Object's summary (session.js emitRun). The caller is the system role; the person is its x-atlas-user, kept only as a pseudonym.
export function insertRun(lib, user, body) {
  if (user?.role !== 'system') throw fail(403, 'Voice runs are written by the interview service only.');
  ensure(lib);
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const row = [
    lib.newId(), lib.now(), tenantOf(user), personaKeySync({ tenant: user.tenant, email: user.email }),
    int(b.config_version, 1e6) ?? 0, pick(b.config_source, SOURCES, 'default'), HASH.test(b.config_hash) ? b.config_hash : '', b.sandbox === 1 || b.sandbox === true ? 1 : 0,
    pick(b.mode, MODES, 'full'), label(b.stt_model), label(b.tts_voice), label(b.talker_model), int(b.duration_s, 172800) ?? 0,
    pick(b.end_reason, END_REASONS, 'other'), pick(b.stop_code, STOP_CODES, ''), int(b.p50_gap_ms, 6e5), int(b.p95_gap_ms, 6e5), int(b.p50_first_audio_ms, 6e5), countersOf(b.counters, b.turn_engine),
  ];
  lib.housekeeping('voice-runs', () => lib.exec('INSERT INTO voice_runs (id, at, tenant, persona, config_version, config_source, config_hash, sandbox, mode, stt_model, tts_voice, talker_model, duration_s, end_reason, stop_code, p50_gap_ms, p95_gap_ms, p50_first_audio_ms, counters) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', ...row));
  return { stored: true };
}

// Interview Durable Object side: post one summary to the LibraryStore as the system role, best effort (never throws, never waits on a failure).
export async function postRun(env, identity, summary) {
  if (!env?.LIBRARY) return false;
  try {
    const request = new Request('https://atlas.internal/api/library/voice-runs', { method: 'POST', body: JSON.stringify(summary), headers: {
      'content-type': 'application/json', 'x-atlas-user': String(identity?.user || ''), 'x-atlas-role': 'system', 'x-atlas-email': '',
      'x-atlas-tenant': String(identity?.tenant || ''), 'x-atlas-tenant-enforced': identity?.tenantEnforced ? '1' : '0' } });
    const res = await libraryStub(env, identity?.tenant).fetch(request);
    return !!res?.ok;
  } catch { return false; }
}

// The sandbox publish gate: runs of exactly this draft hash, in the sandbox, that ended without a failure and actually ran an interview:
// it lasted, the consultant spoke at least one turn and ATLAS spoke at least one reply. A tab opened and closed ends 'cleanly' but is no test.
export function sandboxRunCount(lib, hash) {
  ensure(lib);
  if (typeof hash !== 'string' || !HASH.test(hash)) return 0;
  return Number(lib.rows(`SELECT COUNT(*) AS n FROM voice_runs WHERE sandbox = 1 AND config_hash = ? AND duration_s > 0
    AND COALESCE(json_extract(counters, '$.turns'), 0) >= 1 AND COALESCE(json_extract(counters, '$.replies'), 0) >= 1 AND end_reason IN (?, ?, ?, ?, ?, ?)`, hash, ...CLEAN_REASONS)[0].n) || 0;
}

export function purgeVoiceRuns(lib, days = 180, user = {}) {
  ensure(lib);
  if (user.tenantEnforced === true && !TENANT_ID.test(String(user.tenant || ''))) throw fail(403, 'A verified tenant is required.');
  const tenant = tenantOf(user), n = Math.min(3650, Math.max(7, Number(days) || 180));
  const cut = new Date(Date.parse(lib.now()) - n * DAY).toISOString();
  const before = lib.rows("SELECT COUNT(*) AS n FROM voice_runs WHERE at < ? AND lower(COALESCE(tenant, '')) = ?", cut, tenant)[0]?.n || 0;
  if (before) lib.housekeeping('voice-runs-purge', () => lib.exec("DELETE FROM voice_runs WHERE at < ? AND lower(COALESCE(tenant, '')) = ?", cut, tenant));
  return { purged: before, retainDays: n, tenant };
}

// Same persona and tenant match as telemetry. Returns the number of rows removed.
export function eraseVoiceRunsFor(lib, user) {
  ensure(lib);
  const tenant = tenantOf(user), persona = personaKeySync(user);
  const n = lib.rows("SELECT COUNT(*) AS n FROM voice_runs WHERE persona = ? AND lower(COALESCE(tenant, '')) = ?", persona, tenant)[0].n;
  if (n) lib.exec("DELETE FROM voice_runs WHERE persona = ? AND lower(COALESCE(tenant, '')) = ?", persona, tenant);
  return n;
}

const rank = (list, q) => { if (!list.length) return null; const a = [...list].sort((x, y) => x - y); return a[Math.max(0, Math.ceil(q * a.length) - 1)]; };

// GET admin/studio/runs?from&to&sandbox=0|1. Per config version, from the stored per-run summaries (not raw samples): the median of the runs' median
// reply gaps, the 95th percentile (nearest rank) of the runs' 95th-percentile gaps, stalls by stage, the top end reasons. Numbers and labels only.
export function runsReport(lib, user, url) {
  ensure(lib);
  const q = url?.searchParams || new URLSearchParams(), now = Date.parse(lib.now()) || Date.now();
  const at = (v, fallback) => (v && !Number.isNaN(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : fallback);
  const to = at(q.get('to'), new Date(now).toISOString()), from = at(q.get('from'), new Date(now - 30 * DAY).toISOString());
  const sandbox = q.get('sandbox') === '1' ? 1 : 0, tenant = tenantOf(user);
  const rows = lib.rows(`SELECT config_version, end_reason, p50_gap_ms, p95_gap_ms, counters FROM voice_runs WHERE lower(COALESCE(tenant, '')) = ? AND sandbox = ? AND at >= ? AND at <= ? ORDER BY at ASC LIMIT ?`,
    tenant, sandbox, from, to, ROWS + 1);
  const truncated = rows.length > ROWS, groups = new Map();
  for (const r of truncated ? rows.slice(0, ROWS) : rows) {
    const g = groups.get(r.config_version) || { configVersion: r.config_version, runs: 0, clean: 0, p50: [], p95: [], stalls: {}, reasons: {} };
    groups.set(r.config_version, g);
    g.runs++; if (CLEAN_REASONS.includes(r.end_reason)) g.clean++;
    if (Number.isFinite(r.p50_gap_ms)) g.p50.push(r.p50_gap_ms);
    if (Number.isFinite(r.p95_gap_ms)) g.p95.push(r.p95_gap_ms);
    g.reasons[r.end_reason] = (g.reasons[r.end_reason] || 0) + 1;
    let c = {}; try { c = JSON.parse(r.counters || '{}'); } catch { c = {}; }
    for (const [stage, n] of Object.entries(c.stalls || {})) if (STAGES.includes(stage) && Number.isFinite(n)) g.stalls[stage] = (g.stalls[stage] || 0) + n;
  }
  const versions = [...groups.values()].sort((a, b) => a.configVersion - b.configVersion).map(g => ({
    configVersion: g.configVersion, runs: g.runs, completedPct: Math.round(100 * g.clean / g.runs), p50GapMs: rank(g.p50, 0.5), p95GapMs: rank(g.p95, 0.95), stalls: g.stalls,
    topEndReasons: Object.entries(g.reasons).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 5).map(([reason, count]) => ({ reason, count })) }));
  return { from, to, sandbox, truncated, versions, note: 'One summary per voice session. Gap figures are the median and 95th percentile across the runs\' own medians and 95th percentiles. Completed means the person or the clock ended it. Numbers and labels only.' };
}
