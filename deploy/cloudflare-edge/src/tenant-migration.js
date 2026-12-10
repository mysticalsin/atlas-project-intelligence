// ATL-108: the global to tenant migration (handoff/decisions/ATL-107-108-tenant-stores.md). Runs only when an admin starts it (staging first; Tony decides
// for production). Nothing here runs from a deploy, and routing (LIBRARY_ROUTING) is never changed by this code.
//
// Lifecycle of one tenant (a row of migration_runs in the SOURCE object, advanced from its alarm in bounded slices, every step idempotent):
//   subjects -> copy -> finish -> verify -> verified | mismatch
//   start      freezes the source (chain-sealed audit row, read-only flag), records the run
//   subjects   the pseudonyms of the tenant's profiles (consent receipts are keyed by pseudonym)
//   copy       page by page, table by table (PLAN order), by internal fetches to the tenant object (system role, same Worker); cursor = last rowid
//   finish     target side: rebuild the derived index, reset the vector backfill, write the chain-provenance row
//   verify     per table: row count and an order-free content hash on both sides, plus both chains; the report says which tables differ
// Rollback = set LIBRARY_ROUTING back to global and lift the read-only flag (unfreeze, operator admin, audited). The source is never deleted or emptied.
// A run is valid only while the source stayed read-only: unfreeze turns running and verified runs into 'stale', restart freezes again and recopies.
// The write routes need ATLAS_MIGRATION_ENABLED=1 and an admin of the operator tenant (migration-routes.js).
import { PLAN, PLAN_BY_TABLE, NOT_COPIED, IMPORT_SQL, SQL, frozen, sealOf } from './migration-plan.js';
import { sha256Hex, hmacHex, auditKey } from './audit-chain.js';
import { TENANT_ID } from './authz.js';
import { tenantObjectStub } from './library-stub.js';
import { SQL as VX } from './vectors.js';
import { fail, obj } from './util.js';
import { ensure as ensureBids } from './bids.js';
import { ensure as ensureClaims } from './claims.js';
import { ensure as ensureGaps } from './gaps.js';
import { ensureJourney } from './journey.js';
import { ensure as ensureOutreach } from './outreach.js';
import { ensure as ensurePrivacy } from './privacy.js';
import { ensure as ensureProfile } from './profile.js';
import { ensure as ensureStudio } from './studio.js';
import { ensureTelemetry } from './telemetry.js';
import { ensure as ensureVoiceRuns } from './voice-runs.js';

export { PLAN, NOT_COPIED, frozen, sealOf };
const MASK = (1n << 256n) - 1n;
const parse = (s, fallback) => { try { const v = JSON.parse(s); return v ?? fallback; } catch { return fallback; } };
const lc = v => String(v ?? '').trim().toLowerCase();
const tableExists = (lib, name) => lib.rows("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", name).length > 0;
const codeError = (status, code, message) => Object.assign(fail(status, message), { code });

// Creates every feature table the plan copies into (each ensure is idempotent and is what the feature routes call lazily).
export function ensureTables(lib) {
  for (const ensure of [ensureProfile, ensureBids, ensureClaims, ensureGaps, ensureJourney, ensureOutreach, ensurePrivacy, ensureStudio, ensureTelemetry, ensureVoiceRuns]) ensure(lib);
}

// ---- reading a page, and the order-free table hash ----
function readPage(lib, entry, tid, after, limit, scoped = true) {
  if (!tableExists(lib, entry.table)) return { rows: [], last: after };
  const where = scoped ? ' AND (' + entry.scope + ')' : '';
  const params = scoped ? [after, tid, limit] : [after, limit];
  let rows = lib.rows('SELECT rowid AS _rid, ' + entry.cols.join(', ') + ' FROM ' + entry.table + ' WHERE rowid > ?' + where + ' ORDER BY rowid LIMIT ?', ...params);
  if (entry.redact) rows = rows.map(r => ({ ...r, ...entry.redact })); // copied and hashed in the redacted form, on both sides
  return { rows, last: rows.length ? Number(rows[rows.length - 1]._rid) : after };
}
const stripRid = (entry, r) => Object.fromEntries(entry.cols.map(c => [c, r[c] ?? null]));
const rowDigest = (entry, r) => BigInt('0x' + sha256Hex(JSON.stringify(entry.cols.map(c => r[c] ?? null))));
// One page of the table digest: { n, sum (hex, sum of row digests mod 2^256: independent of row order and rowids), last, done }.
export function digestPage(lib, entry, tid, { after = 0, limit = 100, scoped = true } = {}) {
  const page = readPage(lib, entry, tid, after, limit, scoped);
  let sum = 0n;
  for (const r of page.rows) sum = (sum + rowDigest(entry, r)) & MASK;
  return { n: page.rows.length, sum: sum.toString(16), last: page.last, done: page.rows.length < limit };
}
const addHex = (a, b) => ((BigInt('0x' + (a || '0')) + BigInt('0x' + (b || '0'))) & MASK).toString(16);

// ---- the target side (system role, inside the tenant object) ----
const markerOf = lib => lib.rows("SELECT value FROM migration_state WHERE name = 'source'")[0]?.value ?? null;
const refsCount = lib => Number(lib.rows('SELECT COUNT(*) AS n FROM refs')[0].n);
const stateOf = (lib, name) => lib.rows('SELECT value FROM migration_state WHERE name = ?', name)[0]?.value ?? null;
const auditCount = lib => Number(lib.rows('SELECT COUNT(*) AS n FROM audit')[0].n);
// The first copied table (PLAN order) that holds any row, or null: one LIMIT 1 probe per table, so the check is bounded by the table count (30), never by data.
const firstFilled = lib => { for (const e of PLAN) if (tableExists(lib, e.table) && lib.rows('SELECT 1 AS x FROM ' + e.table + ' LIMIT 1').length) return e.table; return null; };

// body: { table, rows, sourceDb }. Refuses the whole page when any row does not belong to the tenant (the forwarded, verified tenant of this call).
export function importRows(lib, user, body) {
  const tid = lc(user.tenant), b = obj(body), entry = Object.hasOwn(PLAN_BY_TABLE, b.table) ? PLAN_BY_TABLE[b.table] : null;
  if (!TENANT_ID.test(tid)) throw fail(403, 'A verified tenant is required.');
  if (!entry) throw fail(400, 'That table is not part of the migration.');
  if (!Array.isArray(b.rows) || b.rows.length > 500) throw fail(400, 'A page is at most 500 rows.');
  ensureTables(lib);
  const marker = markerOf(lib), source = String(b.sourceDb || 'global');
  if (marker == null) {
    // Empty means every copied table is empty: INSERT OR REPLACE would otherwise overwrite same-key rows of a live tenant (profiles, bids, journey...) with older global ones.
    const filled = firstFilled(lib);
    if (filled) throw codeError(409, 'TARGET_NOT_EMPTY', `The tenant object already holds ${filled === 'refs' ? 'stories' : 'rows in ' + filled} that are not from this migration. Nothing was written.`);
  }
  if (marker != null && marker !== source) throw codeError(409, 'TARGET_OTHER_SOURCE', 'The tenant object was filled from another source. Nothing was written.');
  // A finished copy that has since served writes (any audit row after the finish) must not be overwritten by a re-copy of older global rows (rollback, then migrate again).
  if (marker != null && stateOf(lib, 'finished') === '1' && auditCount(lib) > (Number(stateOf(lib, 'finished_n')) || 0)) throw codeError(409, 'TARGET_WRITTEN', 'The tenant object has been written to since its copy finished. Nothing was written; empty the tenant object first.');
  if (entry.redact && b.rows.some(r => Object.entries(entry.redact).some(([c, v]) => obj(r)[c] !== v))) throw codeError(400, 'MIGRATION_REDACT', 'A row carries an author, note or reason that must be redacted. Nothing was written.');
  const rows = b.rows.map(r => obj(r));
  for (const r of rows) {
    const keys = Object.keys(r);
    if (keys.length !== entry.cols.length || !entry.cols.every(c => Object.hasOwn(r, c))) throw codeError(400, 'MIGRATION_SHAPE', 'A row does not match the table columns.');
  }
  if (entry.kind === 'col' && rows.some(r => lc(r[entry.by]) !== tid)) throw codeError(400, 'MIGRATION_TENANT', 'A row of another tenant was refused. Nothing was written.');
  if (entry.kind === 'subject' && entry.table === 'privacy_flags' && rows.some(r => !lc(r.subject).startsWith(tid + ':'))) throw codeError(400, 'MIGRATION_TENANT', 'A row of another tenant was refused. Nothing was written.');
  if (entry.kind === 'subject' && entry.table === 'consent_receipts') {
    const subjects = [...new Set(rows.map(r => String(r.subject)))];
    const known = Number(lib.rows('SELECT COUNT(*) AS n FROM migration_subjects WHERE tenant = ? AND subject_hash IN (SELECT value FROM json_each(?))', tid, JSON.stringify(subjects))[0].n);
    if (known !== subjects.length) throw codeError(400, 'MIGRATION_TENANT', 'A receipt of another tenant was refused. Nothing was written.');
  }
  if (entry.kind === 'parent') {
    const ids = [...new Set(rows.map(r => String(r[entry.by])))], [pt, pc] = entry.parent;
    const have = Number(lib.rows('SELECT COUNT(*) AS n FROM ' + pt + ' WHERE ' + pc + ' IN (SELECT value FROM json_each(?))', JSON.stringify(ids))[0].n);
    if (have !== ids.length) throw codeError(400, 'MIGRATION_PARENT', 'A row refers to a parent that is not in the tenant object. Nothing was written.');
  }
  let todo = rows, skipped = 0;
  if (entry.appendOnly) {
    const have = new Set(lib.rows('SELECT ' + entry.appendOnly + ' AS k FROM ' + entry.table + ' WHERE ' + entry.appendOnly + ' IN (SELECT value FROM json_each(?))', JSON.stringify(rows.map(r => r[entry.appendOnly]))).map(r => String(r.k)));
    todo = rows.filter(r => !have.has(String(r[entry.appendOnly])));
    skipped = rows.length - todo.length;
  }
  lib.housekeeping('migration', () => {
    if (marker == null) lib.exec(SQL.statePut, 'source', source);
    for (const r of todo) lib.exec(IMPORT_SQL[entry.table], ...entry.cols.map(c => r[c]));
  });
  return { imported: todo.length, skipped };
}

export function digestRoute(lib, user, body) {
  const b = obj(body), tid = lc(user.tenant), entry = Object.hasOwn(PLAN_BY_TABLE, b.table) ? PLAN_BY_TABLE[b.table] : null;
  if (!entry || !TENANT_ID.test(tid)) throw fail(400, 'That table is not part of the migration.');
  ensureTables(lib);
  return digestPage(lib, entry, tid, { after: Math.max(0, Math.trunc(Number(b.after)) || 0), limit: Math.max(1, Math.min(2000, Math.trunc(Number(b.limit)) || entry.page)), scoped: false });
}

export function targetStatus(lib) {
  ensureTables(lib);
  const idx = tableExists(lib, 'ref_index') ? Number(lib.rows('SELECT COUNT(*) AS n FROM ref_index')[0].n) : 0;
  let chainOk = false; try { chainOk = lib.chainVerdict().ok === true; } catch { chainOk = false; }
  return { source: markerOf(lib), empty: firstFilled(lib) == null && markerOf(lib) == null, refs: refsCount(lib), refIndex: idx,
    finished: lib.rows("SELECT value FROM migration_state WHERE name = 'finished'")[0]?.value === '1', chainOk };
}

// Target side, repeatable: rebuild the derived index in slices, reset the vector backfill, write the provenance row once. { complete }.
export function finishTarget(lib, user, body) {
  const tid = lc(user.tenant), b = obj(body), seal = obj(b.sealed);
  if (!TENANT_ID.test(tid)) throw fail(403, 'A verified tenant is required.');
  ensureTables(lib);
  const done = key => lib.rows('SELECT value FROM migration_state WHERE name = ?', key)[0]?.value === '1';
  if (!done('reindexed')) {
    if (!done('reindex_started')) { // the empty object marked its index complete when it was made: start the rebuild over the copied stories
      lib.housekeeping('ref-index', () => { for (const [k, v] of [['complete', '0'], ['cursor', ''], ['people', '0'], ['names_complete', '0'], ['names_cursor', '']]) lib.exec('INSERT OR REPLACE INTO ref_index_state (name, value) VALUES (?, ?)', k, v); });
      lib.housekeeping('migration', () => lib.exec(SQL.statePut, 'reindex_started', '1'));
    }
    for (let i = 0; i < 5; i++) {
      const r = lib.backfillIndex(200);
      if (r.complete) { lib.housekeeping('migration', () => lib.exec(SQL.statePut, 'reindexed', '1')); break; }
    }
    if (!done('reindexed')) return { complete: false, step: 'reindex' };
  }
  lib.housekeeping('vector-outbox', () => lib.exec(VX.tenant, tid)); // a not-ready backfill row: every story is queued again, idempotent in Vectorize
  if (Number(lib.rows("SELECT COUNT(*) AS n FROM audit WHERE action = 'chain-provenance'")[0].n) === 0) {
    const detail = JSON.stringify({ sourceDb: String(seal.sourceDb || 'global').slice(0, 64), sealedN: Number(seal.sealedN) || 0, sealedHead: String(seal.sealedHead || '').slice(0, 64), tenant: tid });
    lib.recorded(() => lib.log('library', 'atlas-migration', 'chain-provenance', detail));
  }
  lib.housekeeping('migration', () => { lib.exec(SQL.statePut, 'finished', '1'); if (stateOf(lib, 'finished_n') == null) lib.exec(SQL.statePut, 'finished_n', String(auditCount(lib))); });
  return { complete: true };
}

// ---- the source side ----
export function freeze(lib, user) {
  const have = sealOf(lib);
  if (frozen(lib) && have) return have;
  const head = lib.rows('SELECT seq, hash FROM audit ORDER BY seq DESC LIMIT 1')[0];
  const n = Number(lib.rows('SELECT COUNT(*) AS n FROM audit')[0].n);
  const sealed = { sourceDb: lib.dbId || 'global', sealedSeq: head ? Number(head.seq) : 0, sealedN: n, sealedHead: head?.hash || '', at: lib.now() };
  lib.recorded(() => lib.log('library', user.email, 'chain-sealed', JSON.stringify({ sealedN: sealed.sealedN, sealedHead: sealed.sealedHead, sourceDb: sealed.sourceDb })));
  lib.housekeeping('migration', () => { lib.exec(SQL.statePut, 'seal', JSON.stringify(sealed)); lib.exec(SQL.statePut, 'read_only', '1'); });
  return sealed;
}
// Rollback of the read-only flag. The seal record stays (history); a second freeze seals again.
export function unfreeze(lib, user, reason) {
  if (user?.role !== 'admin' && user?.role !== 'system') throw fail(403, 'Only a verified admin can lift the read-only flag.');
  const text = String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!text) throw fail(400, 'A reason is required.');
  if (!frozen(lib)) throw fail(409, 'The library is not read-only.');
  lib.recorded(() => lib.log('library', user.email, 'chain-unsealed', text));
  lib.housekeeping('migration', () => lib.exec(SQL.stateDel, 'read_only'));
  // Once the source can be written, no copy or verification of it holds any more: running and verified runs become 'stale' (a new freeze, copy and verify are needed).
  for (const r of lib.rows('SELECT tenant FROM migration_runs WHERE phase IN (' + [...ACTIVE, 'verified'].map(p => `'${p}'`).join(', ') + ')')) save(lib, r.tenant, 'stale', {}, '', STALE_NOTE);
  return { readOnly: false };
}

const runRow = (lib, tid) => lib.rows('SELECT * FROM migration_runs WHERE tenant = ?', tid)[0] || null;
const view = r => r && ({ tenant: r.tenant, phase: r.phase, startedAt: r.started_at, updatedAt: r.updated_at, error: r.error || '', equal: parse(r.report, {}).equal ?? null });
const save = (lib, tid, phase, cursor, report = '', error = '') => lib.housekeeping('migration', () => lib.exec(SQL.runSet, phase, JSON.stringify(cursor), lib.now(), report, error, tid));
const ACTIVE = ['subjects', 'copy', 'finish', 'verify'];
const STALE_NOTE ='The source was made writable after this run began; restart it (it freezes again and copies and verifies afresh).';

export function listRuns(lib) {
  return { readOnly: frozen(lib), sealed: sealOf(lib), runs: lib.rows('SELECT * FROM migration_runs ORDER BY started_at, tenant').map(view) };
}
export function reportOf(lib, tenant) {
  const r = runRow(lib, lc(tenant));
  return r ? { ...view(r), report: parse(r.report, null) } : null;
}

// Starts (or resumes) the move of one tenant: freezes the source, records the run. The caller kicks the job. Returns { run, sealed }.
export function startRun(lib, user, tenant) {
  const tid = lc(tenant);
  if (!TENANT_ID.test(tid)) throw fail(400, 'A tenant id is required.');
  ensureTables(lib); // the scope queries read these tables, so they must exist in the source
  const sealed = freeze(lib, user), have = runRow(lib, tid);
  if (have && (ACTIVE.includes(have.phase) || have.phase === 'verified')) return { run: view(have), sealed, started: false };
  lib.housekeeping('migration', () => { lib.exec(SQL.subjectsClear, tid); lib.exec(SQL.runPut, tid, 'subjects', JSON.stringify({ after: 0 }), lib.now(), lib.now(), '', ''); });
  lib.recorded(() => lib.log('library', user.email, 'migration start', tid));
  return { run: view(runRow(lib, tid)), sealed, started: true };
}
// Puts a finished or failed run back to the start of the copy (idempotent: REPLACE by key). Used after a mismatch.
// from 'verify': only the comparison runs again (after a repair); anything else starts over at the copy.
// A restart always freezes the source again (a no-op while it still is frozen), so the flag the caller reports is true; a 'stale' run (the source was
// unfrozen) always recopies, because a comparison alone does not cover what the writable source did meanwhile.
export function restartRun(lib, tenant, from = 'subjects', user = null) {
  const tid = lc(tenant), have = runRow(lib, tid);
  if (!have) throw fail(404, 'No migration for that tenant.');
  if (ACTIVE.includes(have.phase)) throw fail(409, 'That migration is still running.');
  freeze(lib, user || { email: 'atlas-migration' });
  if (from === 'verify' && have.phase !== 'stale') save(lib, tid, 'verify', { i: 0, side: 's', after: 0, n: 0, sum: '0', tables: {} });
  else lib.housekeeping('migration', () => { lib.exec(SQL.subjectsClear, tid); save(lib, tid, 'subjects', { after: 0 }); });
  return view(runRow(lib, tid));
}

async function call(env, tid, path, body) {
  const enforced = env?.ATLAS_TENANT_ISOLATION !== 'local-synthetic';
  let res;
  try {
    res = await tenantObjectStub(env, tid).fetch(new Request('https://atlas.internal/api/library/migration/' + path, { method: 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', 'x-atlas-user': 'atlas-migration', 'x-atlas-role': 'system', 'x-atlas-email': '', 'x-atlas-tenant': tid, 'x-atlas-tenant-enforced': enforced ? '1' : '0' } }));
  } catch { throw Object.assign(new Error('migration target unreachable'), { code: 'MIGRATION_TARGET' }); }
  if (!res.ok) throw Object.assign(new Error('migration target refused'), { code: 'MIGRATION_TARGET' });
  return res.json();
}

// One slice of the 'tenant-migration' job (maintenance.js): advances the oldest active run within the row and time budget.
export async function migrationStep({ lib, env, budget }) {
  const run = lib.rows(`SELECT * FROM migration_runs WHERE phase IN ('subjects', 'copy', 'finish', 'verify') ORDER BY started_at, tenant LIMIT 1`)[0];
  if (!run) return { done: true, rows: 1, cursor: {}, out: { idle: true } };
  const tid = run.tenant, started = Date.now(), cur = parse(run.cursor, {}), seal = sealOf(lib) || {};
  if (!frozen(lib)) { save(lib, tid, 'stale', {}, '', STALE_NOTE); return { done: lib.rows(`SELECT COUNT(*) AS n FROM migration_runs WHERE phase IN ('subjects', 'copy', 'finish', 'verify')`)[0].n === 0, rows: 1, cursor: {}, out: { tenant: tid, phase: 'stale' } }; } // never copy or verify a writable source
  let spent = 0;
  const room = () => spent < budget.rows && Date.now() - started < 8000;
  let phase = run.phase;

  if (phase === 'subjects') {
    const key = auditKey(env);
    if (key == null) throw Object.assign(new Error('no key'), { code: 'LOG_SALT' });
    let after = Number(cur.after) || 0;
    while (room()) {
      const rows = tableExists(lib, 'profiles') ? lib.rows("SELECT rowid AS _rid, subject FROM profiles WHERE rowid > ? AND lower(COALESCE(tenant, '')) = ? ORDER BY rowid LIMIT 500", after, tid) : [];
      lib.housekeeping('migration', () => { for (const r of rows) lib.exec(IMPORT_SQL.migration_subjects, tid, hmacHex(key, String(r.subject).toLowerCase()).slice(0, 32)); });
      spent += Math.max(1, rows.length);
      if (rows.length < 500) { phase = 'copy'; save(lib, tid, 'copy', { i: 0, after: 0 }); break; }
      after = Number(rows[rows.length - 1]._rid); save(lib, tid, 'subjects', { after });
    }
  }
  if (phase === 'copy') {
    const c = parse(lib.rows('SELECT cursor FROM migration_runs WHERE tenant = ?', tid)[0].cursor, {}); let i = Number(c.i) || 0, after = Number(c.after) || 0;
    while (i < PLAN.length && room()) {
      const e = PLAN[i], page = readPage(lib, e, tid, after, e.page);
      if (page.rows.length) await call(env, tid, 'import', { table: e.table, sourceDb: seal.sourceDb || 'global', rows: page.rows.map(r => stripRid(e, r)) });
      spent += Math.max(1, page.rows.length);
      if (page.rows.length < e.page) { i += 1; after = 0; } else after = page.last;
      save(lib, tid, 'copy', { i, after });
    }
    if (i >= PLAN.length) { phase = 'finish'; save(lib, tid, 'finish', {}); }
  }
  if (phase === 'finish') {
    while (room()) {
      const r = await call(env, tid, 'finish', { sealed: seal });
      spent += 10;
      if (r.complete) { phase = 'verify'; save(lib, tid, 'verify', { i: 0, side: 's', after: 0, n: 0, sum: '0', tables: {} }); break; }
    }
  }
  if (phase === 'verify') {
    const c = parse(lib.rows('SELECT cursor FROM migration_runs WHERE tenant = ?', tid)[0].cursor, {});
    let { i, side, after, n, sum } = { i: Number(c.i) || 0, side: c.side || 's', after: Number(c.after) || 0, n: Number(c.n) || 0, sum: c.sum || '0' };
    const tables = c.tables || {};
    while (i < PLAN.length && room()) {
      const e = PLAN[i], limit = Math.min(500, e.page * 5);
      const p = side === 's' ? digestPage(lib, e, tid, { after, limit }) : await call(env, tid, 'digest', { table: e.table, after, limit });
      spent += Math.max(1, p.n); n += p.n; sum = addHex(sum, p.sum);
      if (p.done) {
        tables[e.table] = { ...(tables[e.table] || {}), [side === 's' ? 'source' : 'target']: { n, hash: sum } };
        if (side === 's') { side = 't'; } else { side = 's'; i += 1; }
        after = 0; n = 0; sum = '0';
      } else after = p.last;
      save(lib, tid, 'verify', { i, side, after, n, sum, tables });
    }
    if (i >= PLAN.length) {
      const status = await call(env, tid, 'status', {});
      const differing = PLAN.filter(e => { const t = tables[e.table]; return !t || t.source.n !== t.target.n || t.source.hash !== t.target.hash; }).map(e => e.table);
      const blank = {};
      for (const e of PLAN) if (e.kind === 'col' && e.by !== 'tenant_id' && tableExists(lib, e.table)) { const k = Number(lib.rows(`SELECT COUNT(*) AS n FROM ${e.table} WHERE COALESCE(${e.by}, '') = ''`)[0].n); if (k) blank[e.table] = k; }
      let unattributed = 0;
      if (tableExists(lib, 'consent_receipts')) unattributed = Number(lib.rows('SELECT COUNT(*) AS n FROM consent_receipts WHERE subject NOT IN (SELECT subject_hash FROM migration_subjects)')[0].n);
      let globalOk = false; try { globalOk = lib.chainVerdict().ok === true; } catch { globalOk = false; }
      const derived = { refs: status.refs, refIndex: status.refIndex, equal: status.refs === status.refIndex };
      const equal = differing.length === 0 && derived.equal && status.chainOk && globalOk && status.source === (seal.sourceDb || 'global');
      const report = { tenant: tid, sealed: seal, tables, differing, derived, chains: { source: globalOk, target: status.chainOk }, equal,
        notMigrated: { blankTenantRows: blank, consentReceiptsNotAttributedToMigratedTenants: unattributed, tables: NOT_COPIED && Object.keys(NOT_COPIED) } };
      save(lib, tid, equal ? 'verified' : 'mismatch', {}, JSON.stringify(report));
      lib.recorded(() => lib.log('library', 'atlas-migration', equal ? 'migration verified' : 'migration mismatch', JSON.stringify({ tenant: tid, differing: differing.slice(0, 8) }).slice(0, 280)));
      phase = equal ? 'verified' : 'mismatch';
    }
  }
  const more = lib.rows(`SELECT COUNT(*) AS n FROM migration_runs WHERE phase IN ('subjects', 'copy', 'finish', 'verify')`)[0].n > 0;
  return { done: !more, rows: Math.max(1, spent), cursor: {}, out: { tenant: tid, phase } };
}
