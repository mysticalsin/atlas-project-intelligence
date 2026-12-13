// Retention sweep (v2.2 G2): the LibraryStore's part of the retention schedule, run by the daily scan-stale cron. The periods come from
// atlas_voice/config/retention.json (generated into policy.generated.js as RETENTION); every period there is "PROPOSAL — DPO to confirm", so a change of the JSON changes the
// sweep. It returns COUNTS only (never an id or a word of content). Categories with `sweep: false` (security logs, private memory, the 24-hour checkpoint) are enforced by
// the platform, a per-person prune or a Durable Object alarm, and the privacy notice and the docs report them.
import { RETENTION } from './policy.generated.js';
import { eraseRefContent } from './subject-rights.js';
import { isoFrom, parseDate } from './primordials.js';
import * as privacy from './privacy.js';
import { placeholders, readChunks } from './sql-bound.js';

const parse = (s, fallback) => { try { return JSON.parse(s); } catch { return fallback; } };
const token = () => 'erased:' + [...crypto.getRandomValues(new Uint8Array(6))].map(b => b.toString(16).padStart(2, '0')).join('');
const SYSTEM_ACTORS = new Set(['atlas', 'atlas-cron', 'library', 'pm-system', 'dna-push', 'system', 'privacy']);
const tableExists = (lib, name) => lib.rows("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", name).length > 0;
const cat = (retention, id) => retention.categories.find(c => c.id === id);
// The cutoff uses the Date functions captured at load (primordials), so a later patch of Date.parse or toISOString cannot move it.
// Before this a patched clock could push the cutoff into the future and delete rows still inside their retention period.
function before(now, c) {
  const parsed = parseDate(now);
  const cut = parsed == null ? null : isoFrom(parsed - (c.hours ? c.hours * 36e5 : c.days * 864e5));
  if (cut == null) throw Object.assign(new Error('The retention clock is not a finite time.'), { status: 500 });
  return cut;
}

const TENANT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hasTenantColumn = (lib, table) => tableExists(lib, table) && lib.rows("SELECT 1 AS x FROM pragma_table_info('" + table + "') WHERE name = 'tenant'").length > 0;

// ATL-106: the sweep runs in phases, each phase in slices of at most `budget` units (a row read costs 1, an erasure 10). `cursor` is
// { p: phase index, after: where that phase stopped }. Without `budget` every phase runs to its end and the answer is the old counts object.
// With one, the answer is { counts, done, cursor, rows } and the next call continues from the cursor (the maintenance job 'retention').
// Every phase reaches its rows by an index (refs_t_upd_asc, refs_t_status_upd, audit_id_seq, the story primary key) and pages by keyset,
// so a slice reads about `budget` rows however large the tables are. The audit phase reads the trail in windows by seq and keeps a
// watermark: the seq through which every row was already older than the cutoff and handled, so the next pass starts there.
const PAGE = 500;
const PHASES = ['drafts', 'withdrawn', 'confirmations', 'gaps', 'outreach', 'invitations', 'staffing', 'audit'];
const WATERMARK = 'INSERT OR REPLACE INTO ref_index_state (name, value) VALUES (?, ?)';
const changes = lib => Number(lib.rows('SELECT changes() AS n')[0]?.n || 0);

// Deletes up to the slice's budget from one table by the bounded statement; returns { n, done }.
function boundedDelete(ctx, table, sql, ...args) {
  if (!hasTenantColumn(ctx.lib, table)) return { done: true };
  let total = 0;
  for (;;) {
    if (ctx.left <= 0) return { done: false, n: total };
    const n = Math.min(PAGE, ctx.left);
    ctx.lib.exec(sql, ...args, n);
    const gone = changes(ctx.lib);
    total += gone; ctx.left -= Math.max(gone, 1);
    ctx.add(ctx.key[table], gone);
    if (gone < n) return { done: true, n: total };
  }
}

const PHASE = {
  drafts(ctx, after) {
    const c = ctx.c('drafts'); if (!c) return { done: true };
    const { lib, tid, now } = ctx, cut = before(now, c);
    let u = after?.u ?? '', i = after?.i ?? '';
    for (;;) {
      if (ctx.left <= 0) return { done: false, after: { u, i } };
      const n = Math.min(PAGE, ctx.left);
      const rows = lib.rows("SELECT id, state, updated_at FROM refs WHERE lower(COALESCE(tenant, '')) = ? AND updated_at < ? AND (updated_at, id) > (?, ?) AND (merged_into IS NULL OR merged_into != 'erased') ORDER BY updated_at, id LIMIT ?", tid, cut, u, i, n);
      ctx.left -= rows.length;
      for (const r of rows) {
        u = r.updated_at; i = r.id;
        if (!parse(r.state, {}).draft) continue;
        try { eraseRefContent(lib, r.id, ctx.erasedToken, now); ctx.add('draftReferences', 1); ctx.left -= 9; }
        catch (error) {
          if (error.status !== 409) throw error;
          ctx.out.auditRefused = ctx.out.auditRefused || { reason: error.code || 'CHAIN_DAMAGED', brokenSeq: error.brokenSeq };
        }
      }
      if (rows.length < n) return { done: true };
    }
  },
  // Withdrawn references (counted from the withdrawal in the audit trail) that no bid uses and no erasure review still holds.
  withdrawn(ctx, after) {
    const c = ctx.c('withdrawn_refs'); if (!c) return { done: true };
    const { lib, tid, now } = ctx, cut = before(now, c), hasBids = tableExists(lib, 'bid_references');
    let u = after?.u ?? '', i = after?.i ?? '';
    for (;;) {
      if (ctx.left <= 0) return { done: false, after: { u, i } };
      const n = Math.min(PAGE, ctx.left);
      const rows = lib.rows("SELECT id, state, updated_at FROM refs WHERE lower(COALESCE(tenant, '')) = ? AND status = 'withdrawn' AND merged_into IS NULL AND (updated_at, id) > (?, ?) ORDER BY updated_at, id LIMIT ?", tid, u, i, n);
      ctx.left -= rows.length;
      const held = [];
      for (const r of rows) {
        u = r.updated_at; i = r.id;
        const s = parse(r.state, {});
        if (!s.withdrawn || s.erased || s.erasure_pending_review) continue;
        held.push(r);
      }
      // One lookup per chunk of ids instead of two per reference. Erasing one reference does not change another
      // reference's withdrawn line or its bid links, so reading them first gives the same answers.
      const ids = held.map(r => r.id), withdrawnAt = new Map(), inBids = new Set();
      // sql-bound-fixed: 0
      for (const a of readChunks(lib, ids, { fixed: 0, sql: chunk => `SELECT id, seq, at FROM audit WHERE action = 'withdrawn' AND id IN (${placeholders(chunk.length)})`, params: chunk => chunk })) {
        const seen = withdrawnAt.get(a.id);
        if (!seen || Number(a.seq) > seen.seq) withdrawnAt.set(a.id, { seq: Number(a.seq), at: a.at });
      }
      if (hasBids) for (const b of readChunks(lib, ids, { fixed: 0, sql: chunk => `SELECT DISTINCT ref_id FROM bid_references WHERE ref_id IN (${placeholders(chunk.length)})`, params: chunk => chunk })) inBids.add(b.ref_id);
      for (const r of held) {
        const w = withdrawnAt.get(r.id);
        if ((w?.at || r.updated_at) >= cut || inBids.has(r.id)) continue;
        try { eraseRefContent(lib, r.id, ctx.erasedToken, now); ctx.add('withdrawnReferences', 1); ctx.left -= 9; }
        catch (error) {
          if (error.status !== 409) throw error;
          ctx.out.auditRefused = ctx.out.auditRefused || { reason: error.code || 'CHAIN_DAMAGED', brokenSeq: error.brokenSeq };
        }
      }
      if (rows.length < n) return { done: true };
    }
  },
  // Expired confirmation and proof requests (90 days after they expired; a proof request expires 30 days after it was made).
  confirmations(ctx) {
    const c = ctx.c('expired_requests'); if (!c) return { done: true };
    const cut = before(ctx.now, c);
    return boundedDelete(ctx, 'confirmation_requests', "DELETE FROM confirmation_requests WHERE rowid IN (SELECT rowid FROM confirmation_requests WHERE expires_at < ? AND lower(COALESCE(tenant, '')) = ? LIMIT ?)", cut, ctx.tid);
  },
  gaps(ctx) {
    const c = ctx.c('expired_requests'); if (!c) return { done: true };
    const gapCut = before(before(ctx.now, c), { days: 30 });
    return boundedDelete(ctx, 'gap_requests', "DELETE FROM gap_requests WHERE rowid IN (SELECT rowid FROM gap_requests WHERE status != 'open' AND created_at < ? AND lower(COALESCE(tenant, '')) = ? LIMIT ?)", gapCut, ctx.tid);
  },
  // Outreach messages and finished interview invitations.
  outreach(ctx) {
    const c = ctx.c('outreach'); if (!c) return { done: true };
    return boundedDelete(ctx, 'outreach', "DELETE FROM outreach WHERE rowid IN (SELECT rowid FROM outreach WHERE created_at < ? AND lower(COALESCE(tenant, '')) = ? LIMIT ?)", before(ctx.now, c), ctx.tid);
  },
  invitations(ctx) {
    const c = ctx.c('outreach'); if (!c) return { done: true };
    return boundedDelete(ctx, 'invitations', "DELETE FROM invitations WHERE rowid IN (SELECT rowid FROM invitations WHERE status IN ('done', 'dismissed') AND created_at < ? AND lower(COALESCE(tenant, '')) = ? LIMIT ?)", before(ctx.now, c), ctx.tid);
  },
  // Staffing import rows: N days after the project ended (the end date), else after the last import.
  staffing(ctx) {
    const c = ctx.c('staffing_imports'); if (!c || !tableExists(ctx.lib, 'staffing')) return { done: true };
    const cut = before(ctx.now, c);
    return boundedDelete(ctx, 'staffing', "DELETE FROM staffing WHERE rowid IN (SELECT rowid FROM staffing WHERE lower(COALESCE(tenant, '')) = ? AND ((end_date != '' AND end_date < ?) OR (end_date = '' AND updated_at < ?)) LIMIT ?)", ctx.tid, cut.slice(0, 10), cut);
  },
  // Audit rows older than the period become a tombstone. The proof is stored and later hashes stay, so the head does not move.
  audit(ctx, after) {
    const c = ctx.c('audit'); if (!c) return { done: true };
    const { lib, tid } = ctx, cut = before(ctx.now, c), key = 'audit_swept|' + tid;
    const mark = Number(lib.rows('SELECT value FROM ref_index_state WHERE name = ?', key)[0]?.value || 0);
    let seq = Math.max(after?.seq ?? 0, mark), watermark = mark, contiguous = seq === mark;
    const persist = () => { if (watermark > mark) lib.exec(WATERMARK, key, String(watermark)); };
    for (;;) {
      if (ctx.left <= 0) { persist(); return { done: false, after: { seq } }; }
      const n = Math.min(PAGE, ctx.left);
      const batch = lib.rows('SELECT seq, id, actor, detail, at FROM audit WHERE seq > ? ORDER BY seq LIMIT ?', seq, n);
      ctx.left -= batch.length;
      const cand = batch.filter(row => {
        if (row.at >= cut || (String(row.actor || '').startsWith('erased:') && row.detail === '')) return false;
        const personal = row.actor && !SYSTEM_ACTORS.has(row.actor) && !String(row.actor).startsWith('erased:');
        return !(!personal && row.detail === '');
      });
      const ids = [...new Set(cand.map(r => String(r.id || '')))];
      const mine = new Set();
      // sql-bound-fixed: 1
      for (const r of readChunks(lib, ids, { fixed: 1, sql: chunk => `SELECT id FROM refs WHERE lower(COALESCE(tenant, '')) = ? AND id IN (${placeholders(chunk.length)})`, params: chunk => [tid, ...chunk] })) mine.add(r.id);
      const groups = new Map();
      for (const row of cand) {
        if (!mine.has(String(row.id || ''))) continue;
        if (!ctx.names.has(row.actor)) ctx.names.set(row.actor, token());
        const tombstone = ctx.names.get(row.actor);
        if (!groups.has(tombstone)) groups.set(tombstone, []);
        groups.get(tombstone).push(Number(row.seq));
      }
      let refused = null;
      // One audited write for every group of the window: the chain is walked before the first rewrite and after the last, not
      // once per person. Each group is still its own rewriteAudit call with its own tombstone and its own audit line.
      if (groups.size) lib.recorded(() => {
        for (const [tombstone, seqs] of groups) {
          const r = lib.rewriteAudit(tombstone, seqs);
          ctx.audit.changed += r.changed || 0;
          if (r.head) { ctx.audit.head = r.head; ctx.audit.previousHead = r.previousHead; }
          if (r.refused) refused = r;
        }
      });
      if (refused) { ctx.audit.refused = refused; persist(); return { done: true }; } // X1 (red M8): a chain that does not verify is left untouched; the cron reports it
      if (batch.length) {
        seq = Number(batch[batch.length - 1].seq);
        if (contiguous && batch.every(r => r.at < cut)) watermark = seq; else contiguous = false;
      }
      if (batch.length < n) { persist(); return { done: true }; }
    }
  },
};

export function sweep(lib, { now = lib.now(), retention = RETENTION, tenant, consent = true, budget, cursor } = {}) {
  // No tenant argument deletes nothing. A blank tenant is the local sandbox only. A real id never touches blank or other tenants.
  if (tenant === undefined) return {};
  const tid = String(tenant || '').trim().toLowerCase();
  if (tid && !TENANT_RE.test(tid)) return {};
  const sliced = Number.isFinite(budget);
  return lib.housekeeping('retention', () => {
    privacy.ensure(lib);
    const out = {}, add = (k, n) => { if (n) out[k] = (out[k] || 0) + n; };
    const ctx = { lib, tid, now, out, add, c: id => cat(retention, id), erasedToken: token(), names: new Map(), left: sliced ? Math.max(1, budget) : Infinity,
      audit: { changed: 0, head: null, previousHead: null, refused: null },
      key: { confirmation_requests: 'confirmationRequests', gap_requests: 'proofRequests', outreach: 'outreach', invitations: 'invitations', staffing: 'staffingRows' } };
    privacy.ensure(lib);
    let p = Math.max(0, Math.trunc(cursor?.p ?? 0)), after = cursor?.after ?? null;
    const start = ctx.left;
    for (; p < PHASES.length; p++) {
      const r = PHASE[PHASES[p]](ctx, after);
      if (!r.done) { after = r.after ?? null; break; }
      after = null;
    }
    const a = ctx.audit;
    if (a.refused) out.auditRefused = { reason: a.refused.reason, brokenSeq: a.refused.brokenSeq };
    else if (a.changed) { add('auditRows', a.changed); out.auditHead = a.head; out.auditPreviousHead = a.previousHead; }
    // Consent receipts are keyed by subject hash and have no tenant column. Only the blank local sandbox may sweep them.
    // A verified tenant must not delete another tenant's receipts for the same person. (ATL-105: in slices it is its own job, sweepConsent.)
    if (!sliced && consent && ctx.c('consent_receipts') && tid === '') add('consentReceipts', consentDelete(lib, before(now, ctx.c('consent_receipts'))));
    if (!sliced) return out;
    const done = p >= PHASES.length;
    return { counts: out, done, cursor: done ? {} : { p, after }, rows: Math.max(1, start - ctx.left) };
  });
}
function consentDelete(lib, cut) {
  const n = lib.rows('SELECT COUNT(*) AS n FROM consent_receipts WHERE subject IN (SELECT subject FROM consent_receipts GROUP BY subject HAVING MAX(at) < ?)', cut)[0].n;
  if (n) privacy.retentionGate(lib, () => lib.exec('DELETE FROM consent_receipts WHERE subject IN (SELECT subject FROM consent_receipts GROUP BY subject HAVING MAX(at) < ?)', cut));
  return n;
}
// The consent-receipt category on its own (the maintenance job 'consent-retention'). With `budget` it deletes at most that many subjects
// a slice (those after the cursor whose newest receipt is older than the cutoff) and answers { counts, done, cursor, rows }.
const CONSENT_SLICE = 'DELETE FROM consent_receipts WHERE subject IN (SELECT subject FROM consent_receipts WHERE subject IN (SELECT DISTINCT subject FROM consent_receipts WHERE subject > ? ORDER BY subject LIMIT ?) GROUP BY subject HAVING MAX(at) < ?)';
export function sweepConsent(lib, { now = lib.now(), retention = RETENTION, tenant, budget, cursor } = {}) {
  if (tenant === undefined || String(tenant || '').trim() !== '') return Number.isFinite(budget) ? { counts: {}, done: true, cursor: {}, rows: 1 } : {};
  privacy.ensure(lib);
  const c = cat(retention, 'consent_receipts');
  if (!Number.isFinite(budget)) { const n = c ? consentDelete(lib, before(now, c)) : 0; return n ? { consentReceipts: n } : {}; }
  if (!c) return { counts: {}, done: true, cursor: {}, rows: 1 };
  const after = String(cursor?.after ?? ''), n = Math.min(5000, Math.max(1, Math.trunc(budget)));
  const subjects = lib.rows('SELECT DISTINCT subject FROM consent_receipts WHERE subject > ? ORDER BY subject LIMIT ?', after, n).map(r => r.subject);
  if (!subjects.length) return { counts: {}, done: true, cursor: {}, rows: 1 };
  const cut = before(now, c);
  let gone = 0;
  // sql-bound-fixed: 0
  for (const r of readChunks(lib, subjects, { fixed: 0, sql: chunk => `SELECT subject, MAX(at) AS m, COUNT(*) AS n FROM consent_receipts WHERE subject IN (${placeholders(chunk.length)}) GROUP BY subject`, params: chunk => chunk })) if (r.m < cut) gone += Number(r.n);
  if (gone) privacy.retentionGate(lib, () => lib.exec(CONSENT_SLICE, after, n, cut));
  const done = subjects.length < n;
  return { counts: gone ? { consentReceipts: gone } : {}, done, cursor: done ? {} : { after: subjects[subjects.length - 1] }, rows: subjects.length };
}
