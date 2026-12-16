// ATL-105: periodic work in small resumable batches (handoff/decisions/ATL-105-106-maintenance.md).
// Every periodic job (nightly chain verification, stale scan, outreach and profile dailies, retention, consent retention) is a row of
// `maintenance_jobs` {name, cursor, next_at, last_ok, last_error, runs, scope}. The LibraryStore Durable Object runs the due jobs from
// alarm(): one budgeted slice per job per alarm (rows and milliseconds, env ATLAS_MAINT_ROWS / ATLAS_MAINT_MS), the cursor stored
// after each slice, the alarm set again for the earliest next_at. The daily cron only ensures that the rows and the alarm exist.
// This module imports nothing from cloudflare:workers, so Node tests drive it with a plain Library and a fake storage.
// A slice and its cursor write are two commits: a crash in between repeats the slice, so every step is idempotent.
import { secEvent } from './security-log.js';
import { sha256Hex } from './audit-chain.js';
import { sweep as retentionSweep, sweepConsent } from './retention.js';
import * as outreach from './outreach.js';
import * as profile from './profile.js';
import { readOnly } from './kill-switches.js';
import { ERASE_AUDIT_JOB } from './audit-scrub.js';
import { walkStep } from './tenant-registry.js';
import { migrationStep } from './tenant-migration.js';
import { frozen } from './migration-plan.js';
import { invitationSuppressor } from './scim.js';
import * as inboundKeys from './inbound-keys.js';

export const DAY_MS = 86400000;
export const DEFAULTS = Object.freeze({ rows: 2000, ms: 200, gapMs: 1000, errorBackoffMs: 300000, blockedBackoffMs: 3600000 });
const clampInt = (v, lo, hi, fallback) => { const n = Math.trunc(Number(v)); return Number.isFinite(n) && n >= lo && n <= hi ? n : fallback; };
// The budget one job may spend in one alarm. rows: rows read or written (an audited write counts ten); ms: wall time, checked between slices.
export const budgetFrom = (env = {}) => ({ rows: clampInt(env.ATLAS_MAINT_ROWS, 50, 20000, DEFAULTS.rows), ms: clampInt(env.ATLAS_MAINT_MS, 20, 5000, DEFAULTS.ms),
  gapMs: clampInt(env.ATLAS_MAINT_GAP_MS, 100, 600000, DEFAULTS.gapMs) });

// ATL-101 nightly verification, report side: every slice that passed is witnessed in the security log as {tenant hash, n, head}
// (numbers and hashes only). `slice` and `maxSlices` default to the old one-call behaviour (20 slices of 50,000).
export async function reportChain(lib, env, tenant = '', opts = {}) {
  try {
    const r = lib.dailyChain(opts);
    const head = String(r.head || '').slice(0, 16);
    const tenantHash = tenant ? sha256Hex('audit-witness-tenant|' + String(tenant).toLowerCase()).slice(0, 16) : '';
    for (const w of r.witnesses || []) await secEvent(env, 'audit_chain_witness', { reason: 'WITNESS', n: w.n, head: String(w.head).slice(0, 32), tenant: tenantHash });
    if (r.ok && r.done === false) await secEvent(env, 'audit_chain_ok', { reason: 'CHAIN_PARTIAL', n: r.checked, head, legacy: r.legacyUnverified || 0 });
    else if (r.ok) await secEvent(env, 'audit_chain_ok', { reason: r.reason === 'CHAIN_CLEAN_ACK_REQUIRED' ? 'CHAIN_CLEAN_ACK_REQUIRED' : 'CHAIN_VERIFIED', n: r.checked, head, legacy: r.legacyUnverified || 0 });
    else await secEvent(env, 'audit_chain_break', { reason: r.reason || 'VERIFY_FAILED', n: r.brokenSeq ?? r.checked, head });
    return r;
  } catch { await secEvent(env, 'audit_chain_break', { reason: 'VERIFY_FAILED' }); return { ok: false, reason: 'VERIFY_FAILED' }; }
}

const parse = (s, fallback) => { try { return JSON.parse(s); } catch { return fallback; } };
const scopeUser = scope => ({ email: 'atlas-cron', mail: '', role: 'system', tenant: String(scope?.tenant || ''), tenantEnforced: scope?.enforced === true });
export const scopeOf = user => JSON.stringify({ tenant: String(user?.tenant || '').toLowerCase(), enforced: user?.tenantEnforced === true });

// One slice of 'sealed-retention'. cursor: { t: the last tenant finished, cur: the tenant in progress, c: its retention cursor }. Tenants come from the
// stories held in the object and from its migration runs, in id order; a blank tenant is never swept here (that is the local sandbox).
function sealedRetentionStep({ lib, budget, cursor }) {
  const t = cursor.t ?? '';
  let tid = cursor.cur;
  if (tid === undefined) {
    const stories = lib.rows("SELECT lower(COALESCE(tenant, '')) AS t FROM refs WHERE lower(COALESCE(tenant, '')) > ? ORDER BY t LIMIT 1", t)[0]?.t;
    const hasRuns = lib.rows("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'migration_runs'").length > 0;
    const runs = hasRuns ? lib.rows('SELECT lower(tenant) AS t FROM migration_runs WHERE lower(tenant) > ? ORDER BY t LIMIT 1', t)[0]?.t : undefined;
    tid = [stories, runs].filter(x => x !== undefined).sort()[0];
  }
  if (tid === undefined) return { done: true, rows: 1, cursor: {}, out: { sealedRetention: {} } };
  const r = tid === '' ? { counts: {}, done: true, cursor: {}, rows: 1 } : retentionSweep(lib, { tenant: tid, consent: false, budget: budget.rows, cursor: cursor.cur === undefined ? undefined : cursor.c });
  return { done: false, rows: r.rows ?? 1, cursor: r.done === false ? { t, cur: tid, c: r.cursor } : { t: tid }, out: { sealedRetention: r.counts ?? r } };
}

// A step is (ctx) => { done, cursor, rows, out? }. ctx: { lib, env, user, budget, cursor (parsed), now }. It does at most about budget.rows of work.
// `every` is the wait after a finished run; an unfinished run is back after budget.gapMs. `readOnlyOk`: runs while ATLAS_READ_ONLY is on.
// The tenant an invitation of this run is written under (the same rule scanStaleSlice and outreach.daily use).
const scopedTenant = user => (user?.tenantEnforced === true ? String(user.tenant || '').toLowerCase() : '');
export const JOBS = Object.freeze({
  'chain-verify': { every: DAY_MS, readOnlyOk: true, step: async ({ lib, env, user, budget }) => {
    const r = await reportChain(lib, env, user.tenant, { slice: budget.rows, maxSlices: 1 });
    return { done: r.done !== false, rows: Math.min(Number(r.checked) || 0, budget.rows), cursor: {}, error: r.ok ? '' : String(r.reason || 'VERIFY_FAILED'), out: { chain: r } };
  } },
  // ATL-125b follow-up: both invitation jobs skip a person SCIM deprovisioned (src/scim.js invitationSuppressor; null when SCIM is off).
  'scan-stale': { every: DAY_MS, step: ({ lib, env, user, budget, cursor }) => {
    const r = lib.scanStaleSlice(user, { after: cursor.after || null, units: budget.rows, skip: invitationSuppressor(lib, env, scopedTenant(user)) });
    return { done: r.done, rows: r.examined, cursor: r.done ? {} : { after: r.last }, out: { invited: r.invited } };
  } },
  'outreach-daily': { every: DAY_MS, step: ({ lib, env, user }) => ({ done: true, rows: 1, cursor: {}, out: outreach.daily(lib, user, { skip: invitationSuppressor(lib, env, scopedTenant(user)) }) }) }, // not row-sliced: see the decision note
  // ATL-23 review fix: expired Idempotency-Keys, one bounded batch a slice; a full batch means more may remain, so the job is back after budget.gapMs the same day.
  'inbound-keys-prune': { every: DAY_MS, step: ({ lib, now }) => { const n = inboundKeys.prune(lib, now); return { done: n < inboundKeys.PRUNE_BATCH, rows: Math.max(1, n), cursor: {}, out: n ? { inboundKeysPruned: n } : {} }; } },
  'profile-daily': { every: DAY_MS, step: ({ lib, user, now }) => ({ done: true, rows: 1, cursor: {}, out: profile.READY ? profile.daily(lib, now, user) : {} }) }, // not row-sliced
  'retention': { every: DAY_MS, step: ({ lib, user, budget, cursor }) => {
    const r = retentionSweep(lib, { tenant: user.tenantEnforced === true ? user.tenant : '', consent: false, budget: budget.rows, cursor });
    return { done: r.done !== false, rows: r.rows ?? 1, cursor: r.done === false ? r.cursor : {}, out: { retention: r.counts ?? r } };
  } },
  // ATL-106: fills ref_people (who is listed or named on which story) on a database that predates it, so erasure can stop scanning stories.
  'ref-people': { every: DAY_MS, step: ({ lib, budget }) => {
    const r = lib.backfillPeople(Math.max(1, Math.min(budget.rows, 2000)));
    return { done: r.complete === true, rows: Math.max(1, r.done), cursor: {}, out: { people: r.done } };
  } },
  'consent-retention': { every: DAY_MS, step: ({ lib, user, budget, cursor }) => {
    const r = sweepConsent(lib, { tenant: user.tenantEnforced === true ? user.tenant : '', budget: budget.rows, cursor });
    return { done: r.done !== false, rows: r.rows ?? 1, cursor: r.done === false ? r.cursor : {}, out: { consent: r.counts ?? r } };
  } },
  // ATL-107: only the registry object runs this (it is not in ORDER, so a tenant object never creates the row): one slice of the daily walk over the tenant list.
  'registry-walk': { every: DAY_MS, readOnlyOk: true, step: ctx => walkStep(ctx) },
  // ATL-108 review F6: retention for the SEALED global object, which holds every tenant's old rows and no longer gets the daily scan. It only
  // deletes (the same sweep as 'retention'), once per tenant that has rows there; `frozenOk` lets it run on the frozen object. Not in ORDER:
  // the cron in tenant routing asks for it by name (POST rights/retention), and global routing is covered by 'retention' as before.
  'sealed-retention': { every: DAY_MS, frozenOk: true, step: sealedRetentionStep },
  // ATL-108: one slice of the global to tenant copy (only a started migration has work; not in ORDER). Runs while the source is read-only.
  'tenant-migration': { every: 15 * 60000, readOnlyOk: true, step: ctx => migrationStep(ctx) },
  // ATL-104: one slice of the Vectorize outbox drain and backfill (src/vectors.js). Unfinished: back after the gap; finished, nothing
  // pending, or no binding: back in 15 minutes. Post-write wakes and the daily cron still run it too; the outbox makes repeats harmless.
  'vector-sync': { every: 15 * 60000, step: async ({ lib, budget }) => {
    const r = await lib.vectorRun({ maxSlices: 1, limit: Math.max(1, Math.min(budget.rows, 500)) });
    const moved = (r.pushed || 0) + (r.deleted || 0) + (r.queued || 0);
    const done = !!r.skipped || moved === 0 || (r.backfillComplete === true && !r.pending);
    return { done, rows: Math.max(1, moved), cursor: {}, out: { vectors: { pushed: r.pushed || 0, deleted: r.deleted || 0, queued: r.queued || 0, dead: r.dead || 0, pending: r.pending ?? null } } };
  } },
  // ATL-20: delivers the approval outbox (src/outbox.js). A batch per slice; finished: back when the earliest waiting row is due (a backoff of 30 s is not
  // made to wait a quarter of an hour), at most 15 minutes. A new row wakes it at once (library-routes). Not readOnlyOk: it calls other systems.
  'outbox-drain': { every: 15 * 60000, step: async ({ lib, budget }) => {
    const r = await lib.outboxDrain({ limit: Math.max(1, Math.min(budget.rows, 25)) });
    const moved = r.delivered + r.superseded + r.retried + r.blocked;
    const wait = r.nextAt == null ? null : Math.max(budget.gapMs, Date.parse(r.nextAt) - Date.parse(lib.now()));
    return { done: !!r.skipped || !r.due, rows: Math.max(1, moved), cursor: {}, afterMs: wait == null ? undefined : Math.min(15 * 60000, wait),
      out: { outbox: { delivered: r.delivered, superseded: r.superseded, retried: r.retried, dead: r.dead, blocked: r.blocked, pending: r.pending } } };
  } },
});
// The order a full pass runs in (the old scan-stale route's order, the chain check last).
export const ORDER = Object.freeze(['scan-stale', 'outreach-daily', 'profile-daily', 'inbound-keys-prune', 'retention', 'consent-retention', 'ref-people', 'vector-sync', 'outbox-drain', 'chain-verify']);

const iso = ms => new Date(ms).toISOString();
const msOf = s => { const t = Date.parse(s); return Number.isFinite(t) ? t : 0; };
const jobRows = lib => lib.rows('SELECT name, cursor, next_at, last_ok, last_error, runs, scope FROM maintenance_jobs ORDER BY name');
const known = name => Object.hasOwn(JOBS, name) || /^erase-audit:/.test(name);
// ATL-106: the pseudonymisation of one erased person in the audit trail continues as 'erase-audit:<token>' (audit-scrub.js).
const def = name => Object.hasOwn(JOBS, name) ? JOBS[name] : (/^erase-audit:/.test(name) ? ERASE_AUDIT_JOB : null);

// Which jobs may run now. ATLAS_READ_ONLY: only the readOnlyOk jobs. A source object frozen by the ATL-108 migration: the same, plus the audit part of an
// erasure (the subject's rights reach the sealed copy), which must keep running, plus the delete-only jobs marked frozenOk (ATL-108 review F6: retention).
function jobAllowed(lib, env) {
  const ro = readOnly(env), fz = frozen(lib);
  return name => (!ro || def(name)?.readOnlyOk === true) && (!fz || def(name)?.readOnlyOk === true || def(name)?.frozenOk === true || /^erase-audit:/.test(name));
}

// ---- the job table ----
const INSERT = "INSERT OR IGNORE INTO maintenance_jobs (name, cursor, next_at, last_ok, last_error, runs, scope) VALUES (?, '', ?, NULL, '', 0, ?)";
const SCOPE = 'UPDATE maintenance_jobs SET scope = ? WHERE name = ? AND scope != ?';
const DUE = 'UPDATE maintenance_jobs SET next_at = ? WHERE name = ?';
const SAVE = 'UPDATE maintenance_jobs SET cursor = ?, next_at = ?, last_ok = ?, last_error = ?, runs = runs + 1 WHERE name = ?';
const PUT = "INSERT OR REPLACE INTO maintenance_jobs (name, cursor, next_at, last_ok, last_error, runs, scope) VALUES (?, ?, ?, NULL, '', 0, ?)";
// Creates the row when it is missing (due at once) and records the scope. Never moves next_at of an existing row: the cron calls this daily.
export function ensureJob(lib, name, user, now = lib.now()) {
  if (!known(name)) throw new Error('Unknown maintenance job.');
  const scope = scopeOf(user);
  lib.housekeeping('maintenance', () => { lib.exec(INSERT, name, now, scope); lib.exec(SCOPE, scope, name, scope); });
}
export function ensureAll(lib, user, { readOnlyMode = false, now = lib.now() } = {}) {
  for (const name of ORDER) if (!readOnlyMode || JOBS[name].readOnlyOk) ensureJob(lib, name, user, now);
}
// Makes a job due now (a route asked for it). A running job keeps its cursor.
export function kick(lib, name, user, now = lib.now()) {
  ensureJob(lib, name, user, now);
  lib.housekeeping('maintenance', () => lib.exec(DUE, now, name));
}
// A one-off job with its own cursor (an erasure's audit scrub). Due at once.
export function enqueue(lib, name, cursor, user, now = lib.now()) {
  if (!known(name)) throw new Error('Unknown maintenance job.');
  lib.housekeeping('maintenance', () => lib.exec(PUT, name, JSON.stringify(cursor), now, scopeOf(user)));
}
export function status(lib) {
  return jobRows(lib).map(j => ({ name: j.name, running: j.cursor !== '', nextAt: j.next_at, lastOk: j.last_ok, lastError: j.last_error || '', runs: Number(j.runs) }));
}

// Runs one slice of one job and stores its cursor. Returns { name, done, rows, error, out }.
export async function runJob(lib, row, { env = {}, budget = budgetFrom(env), now = lib.now() } = {}) {
  const d = def(row.name), t = msOf(now);
  let res;
  try {
    if (!d) throw Object.assign(new Error('unknown job'), { code: 'UNKNOWN_JOB' });
    res = await d.step({ lib, env, user: scopeUser(parse(row.scope, {})), budget, now, cursor: parse(row.cursor || '{}', {}) });
  } catch (e) {
    // An error is a code, never a message (it can hold client data). The cursor stays where it was; the job is back after a wait.
    const code = String(e?.code || e?.name || 'ERROR').replace(/[^A-Za-z0-9_:.-]/g, '').slice(0, 48) || 'ERROR';
    const wait = e?.status === 409 ? DEFAULTS.blockedBackoffMs : DEFAULTS.errorBackoffMs;
    lib.housekeeping('maintenance', () => lib.exec(SAVE, row.cursor || '', iso(t + wait), row.last_ok, code, row.name));
    return { name: row.name, done: false, rows: 0, error: code, thrown: e };
  }
  const cursor = res.done ? '' : JSON.stringify(res.cursor || {});
  const next = res.done ? iso(t + (res.afterMs ?? d.every ?? DAY_MS)) : iso(t + budget.gapMs); // afterMs: a finished job that knows when its next work is due
  lib.housekeeping('maintenance', () => lib.exec(SAVE, cursor, next, res.error ? row.last_ok : now, res.error || '', row.name));
  if (res.done && d.after) d.after(lib, row);
  return { name: row.name, done: res.done, rows: res.rows || 0, error: res.error || '', out: res.out };
}

// One alarm: every due job gets one slice. A slow slice (over the ms budget) stops the alarm from starting more jobs; they stay due.
// Returns { ran, nextAt (epoch ms or null) }.
export async function runDue(lib, { env = {}, budget = budgetFrom(env), clock = () => Date.now(), now = null } = {}) {
  const t = now ?? clock();
  const allowed = jobAllowed(lib, env);
  const due = jobRows(lib).filter(j => msOf(j.next_at) <= t && allowed(j.name)).sort((a, b) => msOf(a.next_at) - msOf(b.next_at) || (a.name < b.name ? -1 : 1));
  const ran = [], started = clock();
  for (const row of due) {
    if (ran.length && clock() - started > budget.ms * 2) break;
    ran.push(await runJob(lib, row, { env, budget, now: iso(t) }));
  }
  const upcoming = jobRows(lib).filter(j => allowed(j.name)).map(j => msOf(j.next_at));
  return { ran, nextAt: upcoming.length ? Math.min(...upcoming) : null };
}

// Environments without alarms (Node tests, dev/local-edge.mjs) run the full pass in one call: every job drained to completion.
// Returns { outs (each job's output, by name), errors }. A job error is stored in its row and returned; the other jobs still run.
export async function drain(lib, user, { env = {}, names = ORDER, budget = budgetFrom(env), maxSlices = 100000 } = {}) {
  const outs = {}, errors = [];
  const now = lib.now();
  for (const name of names) {
    kick(lib, name, user, now);
    for (let i = 0; i < maxSlices; i++) {
      const row = jobRows(lib).find(j => j.name === name);
      const r = await runJob(lib, { ...row, next_at: now }, { env, budget, now });
      if (r.out) outs[name] = name === 'scan-stale' ? { invited: (outs[name]?.invited || 0) + (r.out.invited || 0) } : r.out;
      if (r.error && !(name === 'chain-verify')) { errors.push({ name, code: r.error, thrown: r.thrown }); break; }
      if (r.done) break;
    }
  }
  return { outs, errors };
}

// ---- the alarm ----
export const alarmCapable = storage => typeof storage?.getAlarm === 'function' && typeof storage?.setAlarm === 'function';
// Idempotent: sets the alarm when none is pending or the pending one is later than `at` (epoch ms, never sooner than delayMs from now).
// Calling it again with the same state changes nothing. Returns true when it set one.
export async function ensureAlarm(storage, { now = Date.now(), delayMs = DEFAULTS.gapMs, at = 0 } = {}) {
  if (!alarmCapable(storage)) return false;
  const want = Math.max(at, now + delayMs), current = await storage.getAlarm();
  if (current != null && current <= want) return false;
  await storage.setAlarm(want);
  return true;
}
// The earliest next_at of the jobs that may run now (epoch ms), or null.
export function nextDue(lib, env = {}) {
  const allowed = jobAllowed(lib, env), t = jobRows(lib).filter(j => allowed(j.name)).map(j => msOf(j.next_at));
  return t.length ? Math.min(...t) : null;
}
// The Durable Object's alarm(): one pass over the due jobs, then the alarm for the earliest next_at (never sooner than budget.gapMs away).
// It never throws: a failed Durable Object alarm is retried by the platform with no cursor change, so errors are stored in the job rows instead.
export async function alarm({ lib, storage, env = {}, clock = () => Date.now() }) {
  const budget = budgetFrom(env);
  let result = { ran: [], nextAt: null };
  try { result = await runDue(lib, { env, budget, clock }); }
  catch { await secEvent(env, 'internal_error', { reason: 'UNCAUGHT:ALARM' }); }
  const now = clock();
  if (alarmCapable(storage)) await storage.setAlarm(Math.max(result.nextAt ?? now + DAY_MS, now + budget.gapMs));
  return result;
}
