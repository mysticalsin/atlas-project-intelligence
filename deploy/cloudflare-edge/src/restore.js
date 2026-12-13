// ATL-112: point-in-time restore of ONE LibraryStore Durable Object, and the reconciliation of its audit chain with the witnesses
// that were written outside the database. Runs inside the object that is being restored; the Worker has already chosen that object
// with libraryStub(env, <verified tenant>) (ATL-107), so a tenant named in a header or body is never read here.
//
// The platform API (verified 2026-12-09 against developers.cloudflare.com, see docs/RESTORE_RUNBOOK.md):
//   storage.getBookmarkForTime(timestamp)          Promise<string>  a bookmark for approximately that time, within the last 30 days
//   storage.getCurrentBookmark()                   Promise<string>  a bookmark for now
//   storage.onNextSessionRestoreBookmark(bookmark) Promise<string>  restore at the next restart; returns the bookmark that undoes it
//   ctx.abort()                                    restarts the object (not catchable; the request in flight fails)
// There is no R2 export (Tony, 2026-12-09), so PITR is the only recovery path.
//
// Routes (all admin only; POSTs carry the CSRF token and Origin check from the Worker and spend the `restore` rate bucket):
//   GET  /api/library/admin/restore               status: switch, PITR available, chain position, recorded rewinds. restoreAllowed only.
//   POST /api/library/admin/restore/dry-run       { at }: the bookmark and what would happen. Changes nothing, needs no switch. A caller that is not
//                                                 restoreAllowed gets `allowed: false` and no bookmark and no chain position.
//   POST /api/library/admin/restore               { at, confirmBookmark, reason }: needs ATLAS_RESTORE_ENABLED=1. Logs, arms, restarts.
//   POST /api/library/admin/restore/reconcile     { reason, undo, from: { n, head } }: after the restart, records the rewind in the chain. Gated
//                                                 exactly like the restore (restoreAllowed and the switch) and accepted only for an armed restore.
//   POST /api/library/admin/restore/witnesses     { witnesses: [{ n, head, at }] }: classifies witnesses. restoreAllowed only.
//
// Audit chain after a restore. The audit table, its checkpoint and its anchor live in the same database, so they rewind together and the
// chain verifies (it is shorter, and consistent). What is now ahead is everything outside the database: the nightly witnesses {n, head}
// in the security log. A rewind must therefore never be silent: `reconcile` appends one signed chain row ('chain rewound': the position
// the object was at, the position it is at, the admin, the reason, when the restore was armed) and writes RESTORE_RECONCILED plus a fresh
// witness. `witnesses` then calls a witness REWOUND_EXPLAINED only when it was taken BEFORE the restore (its `at` is earlier than the arming
// time) and names a position the restore removed; any witness from after the restore must match the live chain. Anything else stays
// UNEXPLAINED or MISMATCH.
//
// Proof that a restore really happened. The object cannot remember its own restore (the restore rewinds its storage), and the security log
// is write-only from here. So arming writes a record into the REGISTRY object (the restore ledger, src/tenant-registry.js), which this route
// never rewinds: { n, head } of the chain before the restore, the bookmark, the undo bookmark and the arming time. `reconcile` must present
// the same { n, head } and `undo` (from the RESTORE_ARMED line), claims the record, writes the row, then marks the record 'recorded'. No record,
// a different position or a different undo bookmark is refused. The registry record, not this object's rewindable chain, makes a restore single
// use: once 'recorded', a replay is refused even if this object was rolled back out of band to before its row. A claim (not yet recorded) can be
// repeated, so a lost answer or a crash between the claim and the row never strands an armed restore; a reconcile that finds its row already
// written closes the record and answers ALREADY_RECORDED; a row whose record the ledger did not confirm answers 502 LEDGER_UNCONFIRMED (retry).
// A tenant that never armed a restore cannot write a rewind row at all.
import { deny } from './operate.js';
import { fail, obj } from './util.js';
import { secEvent } from './security-log.js';
import { sha256Hex } from './audit-chain.js';
import { libraryObjectName, registryStub } from './library-stub.js';

export const WINDOW_DAYS = 30;
const DAY_MS = 864e5;
const REWIND = 'chain rewound';
const HEAD32 = /^[0-9a-f]{32}$/;
const refuse = (status, code, message) => Object.assign(fail(status, message), { code });

// Exactly '1'. 'true', 'yes', ' 1 ' and unset are all off: a restore is destructive, so the switch has one spelling.
export const restoreEnabled = env => env?.ATLAS_RESTORE_ENABLED === '1';
// Global routing: the one object holds every tenant, so a restore rewinds all of them. Only an admin of the operator tenant
// (ATLAS_SYSTEM_TENANT) may run it; with no operator tenant set, nobody can (the no-Entra local sandbox has a single blank tenant and is allowed).
// Tenant routing: the object is the admin's own tenant's, so any verified admin of that tenant may.
export function restoreAllowed(env, user) {
  if (String(env?.LIBRARY_ROUTING ?? '').trim().toLowerCase() === 'tenant') return true;
  if (user?.tenantEnforced !== true) return true;
  const operator = String(env?.ATLAS_SYSTEM_TENANT ?? '').trim().toLowerCase();
  return !!operator && String(user?.tenant ?? '').trim().toLowerCase() === operator;
}
const pitrOf = storage => typeof storage?.getBookmarkForTime === 'function' && typeof storage?.getCurrentBookmark === 'function' && typeof storage?.onNextSessionRestoreBookmark === 'function';

function chainPos(lib) {
  let c = null;
  try { c = lib.rows('SELECT seq, n, head FROM audit_checkpoint WHERE id = 1')[0] || null; } catch { c = null; }
  return c ? { seq: Number(c.seq), n: Number(c.n), head: String(c.head).slice(0, 32) } : { seq: 0, n: 0, head: '' };
}
function rewinds(lib) {
  let rows = [];
  try { rows = lib.rows(`SELECT seq, detail FROM audit WHERE action = '${REWIND}' ORDER BY seq`); } catch { rows = []; }
  const out = [];
  for (const r of rows) {
    try { const d = JSON.parse(r.detail); if (Number.isInteger(d.fromN) && Number.isInteger(d.toN) && Number.isFinite(d.restoredAt) && HEAD32.test(String(d.fromHead))) out.push({ seq: Number(r.seq), fromN: d.fromN, toN: d.toN, fromHead: d.fromHead, restoredAt: d.restoredAt }); }
    catch { /* a row that is not ours */ }
  }
  return out;
}
const tenantHash = user => (user?.tenant ? sha256Hex('audit-witness-tenant|' + String(user.tenant).toLowerCase()).slice(0, 16) : '');

function parseAt(body) {
  const raw = obj(body).at;
  if (raw === undefined || raw === null || raw === '') throw refuse(400, 'TIME_REQUIRED', 'Say which point in time to restore to (at).');
  const ms = typeof raw === 'number' ? raw : Date.parse(String(raw));
  if (!Number.isFinite(ms)) throw refuse(400, 'TIME_INVALID', 'The time must be an ISO 8601 date or a millisecond timestamp.');
  const now = Date.now();
  if (ms > now) throw refuse(400, 'TIME_IN_FUTURE', 'The time is in the future.');
  if (ms < now - WINDOW_DAYS * DAY_MS) throw refuse(400, 'TIME_TOO_OLD', `Recovery points reach back ${WINDOW_DAYS} days.`);
  return ms;
}
const reasonOf = body => { const r = String(obj(body).reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 120); if (!r) throw refuse(400, 'REASON_REQUIRED', 'A reason is required.'); return r; };

const timeOf = v => { if (v === undefined || v === null || v === '') return null; const ms = typeof v === 'number' ? v : Date.parse(String(v)); return Number.isFinite(ms) ? ms : null; };

// The restore ledger in the registry object. `registry` is injectable for tests; production reaches the registry object through env.LIBRARY.
function ledgerClient(env, user, registry) {
  if (typeof registry === 'function') return registry;
  if (!env?.LIBRARY) return null;
  const enforced = user?.tenantEnforced === true;
  return async body => {
    const res = await registryStub(env).fetch(new Request('https://atlas.internal/api/library/registry/restore', { method: 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', 'x-atlas-user': 'atlas-restore', 'x-atlas-role': 'system', 'x-atlas-email': '', 'x-atlas-tenant': enforced ? String(user.tenant || '') : '', 'x-atlas-tenant-enforced': enforced ? '1' : '0' } }));
    if (!res.ok) throw new Error('registry ' + res.status);
    return res.json();
  };
}
async function bookmarkFor(storage, ms) {
  try { return await storage.getBookmarkForTime(ms); }
  catch { throw refuse(502, 'PITR_FAILED', 'The platform has no recovery point for that time.'); }
}

export async function restoreRoutes({ lib, method, parts, body, user, env = {} }, { storage = null, abort = null, log = line => console.log(line), registry = null } = {}) {
  deny(user);
  const sub = parts[2] || '';
  if (parts.length > 3) throw fail(404, 'Not found.');
  const event = (reason, f = {}) => secEvent(env, 'audit_restore', { reason, tenant: tenantHash(user), ...f }, log);

  if (method === 'GET' && !sub) {
    if (!restoreAllowed(env, user)) throw refuse(403, 'RESTORE_SCOPE', 'This deployment keeps every tenant in one library object. Only an admin of the operator tenant can see its restore state.');
    return { body: { enabled: restoreEnabled(env), pitr: pitrOf(storage), windowDays: WINDOW_DAYS, chain: lib.chainStatus(), position: chainPos(lib), rewinds: rewinds(lib) } };
  }
  if (method !== 'POST') throw fail(404, 'Not found.');

  if (sub === 'witnesses') {
    if (!restoreAllowed(env, user)) throw refuse(403, 'RESTORE_SCOPE', 'This deployment keeps every tenant in one library object. Only an admin of the operator tenant can classify its witnesses.');
    const list = Array.isArray(obj(body).witnesses) ? obj(body).witnesses.slice(0, 200) : null;
    if (!list) throw refuse(400, 'WITNESSES_REQUIRED', 'Send witnesses as a list of { n, head }.');
    return { body: classify(lib, list) };
  }

  if (sub === 'reconcile') {
    const now = chainPos(lib);
    if (!restoreAllowed(env, user)) { await event('RESTORE_REFUSED', { n: now.n, head: now.head }); throw refuse(403, 'RESTORE_SCOPE', 'This deployment keeps every tenant in one library object. Only an admin of the operator tenant can record a restore.'); }
    if (!restoreEnabled(env)) { await event('RESTORE_REFUSED', { n: now.n, head: now.head }); throw refuse(409, 'RESTORE_DISABLED', 'Restore is switched off on this deployment (ATLAS_RESTORE_ENABLED is not 1).'); }
    const reason = reasonOf(body), from = obj(obj(body).from), undo = String(obj(body).undo ?? '').trim();
    if (!Number.isInteger(from.n) || from.n < 1 || !HEAD32.test(String(from.head ?? '').toLowerCase()) || !undo) throw refuse(400, 'FROM_REQUIRED', 'Send undo (from the RESTORE_ARMED line) and from: { n, head } with the position and the 32 character head the object had before the restore.');
    const fromHead = String(from.head).toLowerCase();
    if (from.n <= now.n) throw refuse(409, 'NOT_A_REWIND', 'The chain is not behind that position, so this is not a rewind.');
    const ledger = ledgerClient(env, user, registry);
    if (!ledger) throw refuse(500, 'LEDGER_UNAVAILABLE', 'The restore ledger (registry object) is not reachable, so no rewind can be recorded.');
    const key = libraryObjectName(env, user.tenant), sent = { key, n: from.n, head: fromHead, undo };
    const written = () => rewinds(lib).some(r => r.fromHead === fromHead && r.fromN === from.n);
    const refused = async code => {
      await event('RESTORE_RECONCILE_REFUSED', { n: now.n, head: now.head });
      return refuse(409, code, code === 'NO_RESTORE_ARMED' ? 'No restore of this object was armed, so there is nothing to record.' : code === 'ALREADY_RECORDED' ? 'That restore is already recorded.' : 'from and undo do not match the restore that was armed for this object.');
    };
    const codeOf = c => (c === 'ALREADY_RECORDED' || c === 'RESTORE_MISMATCH' ? c : 'NO_RESTORE_ARMED');
    const unconfirmed = () => refuse(502, 'LEDGER_UNCONFIRMED', 'The rewind is in the chain, but the restore ledger did not confirm it. Run reconcile again with the same values to close it.');
    const close = async () => { try { return await ledger({ op: 'record', ...sent }); } catch { return null; } };
    // The row is already there (an earlier reconcile wrote it): close the ledger record for this restore, then refuse the replay.
    const closeWritten = async () => {
      const res = await close();
      if (!res) throw unconfirmed();
      if (!res.ok) throw await refused(codeOf(res.code));
      throw refuse(409, 'ALREADY_RECORDED', 'That rewind is already recorded.');
    };
    if (written()) await closeWritten();
    let claim;
    try { claim = await ledger({ op: 'claim', ...sent }); } catch { throw refuse(502, 'LEDGER_UNAVAILABLE', 'The restore ledger did not answer. Nothing was recorded.'); }
    if (!claim?.ok) throw await refused(codeOf(claim?.code));
    // A concurrent reconcile of the same restore may have written the row while this one waited for its claim. The check and the write below
    // are one synchronous step, so two reconciles never both write it.
    if (written()) await closeWritten();
    try { lib.log('chain', user.email, REWIND, JSON.stringify({ fromN: from.n, fromHead, toN: now.n, restoredAt: Number(claim.record.armedAt), reason })); }
    catch (e) { try { await ledger({ op: 'release', key }); } catch { /* the operator can retry once the ledger answers */ } throw e; }
    const after = chainPos(lib);
    await event('RESTORE_RECONCILED', { n: now.n, head: after.head, prev: fromHead, from: from.n });
    await secEvent(env, 'audit_chain_witness', { reason: 'WITNESS', n: after.n, head: after.head, tenant: tenantHash(user) }, log);
    // 200 only once the registry holds the record as 'recorded': from then on no replay can reuse this arm.
    if (!(await close())?.ok) throw unconfirmed();
    return { body: { reconciled: true, fromN: from.n, toN: now.n, n: after.n, head: after.head } };
  }

  if (sub !== 'dry-run' && sub !== '') throw fail(404, 'Not found.');
  const dry = sub === 'dry-run';
  if (dry && !restoreAllowed(env, user)) return { body: { dryRun: true, enabled: restoreEnabled(env), allowed: false, windowDays: WINDOW_DAYS, refusedBecause: 'RESTORE_SCOPE: this object holds every tenant; only an admin of the operator tenant (ATLAS_SYSTEM_TENANT) can restore it.' } };
  if (!pitrOf(storage)) throw refuse(501, 'PITR_UNAVAILABLE', 'Point-in-time recovery is not available on this runtime (it does not run in local development).');
  const pos = chainPos(lib);
  const scope = String(env.LIBRARY_ROUTING ?? '').trim().toLowerCase() === 'tenant' ? 'the tenant object of your own tenant' : 'the global object (every tenant of this deployment)';

  if (dry) {
    const ms = parseAt(body), bookmark = await bookmarkFor(storage, ms), currentBookmark = await storage.getCurrentBookmark();
    return { body: { dryRun: true, enabled: restoreEnabled(env), allowed: restoreAllowed(env, user), at: new Date(ms).toISOString(), bookmark, currentBookmark, windowDays: WINDOW_DAYS, scope,
      chain: { n: pos.n, seq: pos.seq, head: pos.head },
      wouldDo: [
        `Rewind ${scope} to the recovery point ${bookmark} (about ${new Date(ms).toISOString()}). Every other object is untouched.`,
        `Everything written to this object after that point is removed: stories, audit rows, profiles, consent receipts (the chain is now at n=${pos.n}).`,
        'Log RESTORE_REQUESTED and RESTORE_ARMED (with the bookmark that undoes the restore) in the security log, then restart the object. The request in flight fails; that is expected.',
        'After the restart, POST /api/library/admin/restore/reconcile records the rewind in the chain so the witnesses that are now ahead are explained.',
      ],
      needs: { env: 'ATLAS_RESTORE_ENABLED=1', fields: ['at', 'confirmBookmark (the bookmark above)', 'reason'] } } };
  }

  // The real restore. Every refusal below is logged without the free text, and nothing has been armed yet.
  if (!restoreAllowed(env, user)) { await event('RESTORE_REFUSED', { n: pos.n, head: pos.head }); throw refuse(403, 'RESTORE_SCOPE', 'This deployment keeps every tenant in one library object. Only an admin of the operator tenant can restore it.'); }
  if (!restoreEnabled(env)) { await event('RESTORE_REFUSED', { n: pos.n, head: pos.head }); throw refuse(409, 'RESTORE_DISABLED', 'Restore is switched off on this deployment (ATLAS_RESTORE_ENABLED is not 1).'); }
  const ms = parseAt(body);
  const confirm = String(obj(body).confirmBookmark ?? '').trim();
  if (!confirm) throw refuse(400, 'CONFIRMATION_REQUIRED', 'Send confirmBookmark: the bookmark a dry run returned for this time.');
  const reason = reasonOf(body);
  void reason; // the reason is kept by the caller's own record and the reconcile row; the security log never carries free text
  const bookmark = await bookmarkFor(storage, ms);
  if (confirm !== bookmark) throw refuse(409, 'CONFIRMATION_MISMATCH', 'confirmBookmark does not match the recovery point for that time. Run the dry run again.');
  // The ledger first: a restore that cannot be proved afterwards is not armed.
  const ledger = ledgerClient(env, user, registry), key = libraryObjectName(env, user.tenant), armedAt = Date.now();
  if (!ledger) throw refuse(500, 'LEDGER_UNAVAILABLE', 'The restore ledger (registry object) is not reachable, so a restore cannot be proved afterwards. Nothing was armed.');
  const record = { state: 'armed', n: pos.n, head: pos.head.slice(0, 32).toLowerCase(), bookmark, undo: '', armedAt };
  try { await ledger({ op: 'put', key, record }); } catch { throw refuse(502, 'LEDGER_UNAVAILABLE', 'The restore ledger did not answer. Nothing was armed.'); }
  await event('RESTORE_REQUESTED', { n: pos.n, head: pos.head, bookmark });
  let undo;
  try { undo = await storage.onNextSessionRestoreBookmark(bookmark); }
  catch { try { await ledger({ op: 'put', key, record: { ...record, state: 'void' } }); } catch { /* a record with no undo cannot be claimed anyway */ } await event('RESTORE_FAILED', { n: pos.n, head: pos.head, bookmark }); throw refuse(502, 'PITR_FAILED', 'The platform refused the restore. Nothing was changed.'); }
  try { await ledger({ op: 'put', key, record: { ...record, undo } }); } catch { /* armed and still restarting; with no undo in the ledger no rewind can be recorded, and the log line has the numbers */ }
  await event('RESTORE_ARMED', { n: pos.n, head: pos.head, bookmark, undo });
  if (typeof abort !== 'function') throw refuse(500, 'ABORT_UNAVAILABLE', 'The restore is armed but this runtime cannot restart the object.');
  abort(); // the restore applies when the object restarts; nothing after this line runs in production
  return { body: { restarting: true, bookmark, undo }, status: 202 };
}

// Witnesses against the chain as it is now. A witness is { n, head }: the number of keyed rows and the first 32 hex characters of the
// head hash after row n, as the nightly job logged them.
//   MATCH              the row at position n has that head
//   REWOUND_EXPLAINED  it does not, but a recorded rewind covers it: the witness (its `at`) is from before the restore, and the object was at
//                      fromN >= n and went back to toN < n
//   UNEXPLAINED        the witness is ahead of the chain (or names the pre-rewind head wrongly) and no recorded rewind covers it
//   MISMATCH           the position is inside the chain, the head differs, and nothing explains it
function classify(lib, list) {
  const pos = chainPos(lib), records = rewinds(lib);
  let start = null;
  try { start = lib.rows(`SELECT seq FROM audit WHERE action = 'chain-start' AND "commit" IS NOT NULL ORDER BY seq LIMIT 1`)[0]?.seq ?? null; } catch { start = null; }
  const results = list.map(w => {
    const n = Number(obj(w).n), head = String(obj(w).head ?? '').toLowerCase();
    if (!Number.isInteger(n) || n < 1 || !HEAD32.test(head)) return { n: Number.isFinite(n) ? n : null, status: 'INVALID' };
    if (start != null && n <= pos.n) {
      const row = lib.rows(`SELECT hash FROM audit WHERE seq = ${Number(start) + n - 1}`)[0];
      if (row && String(row.hash).slice(0, 32) === head) return { n, status: 'MATCH' };
    }
    // Explained only if the witness was taken BEFORE the restore (its own time is earlier than the arming time) and names a position the restore
    // removed, (toN, fromN]; at fromN the head must be the one logged before the restore. No time, or from after the restore: must match the chain.
    const at = timeOf(obj(w).at);
    const cover = at === null ? null : records.find(r => at < r.restoredAt && r.fromN >= n && r.toN < n && (r.fromN !== n || r.fromHead === head));
    if (cover) return { n, status: 'REWOUND_EXPLAINED', fromN: cover.fromN, toN: cover.toN };
    return { n, status: n > pos.n ? 'UNEXPLAINED' : 'MISMATCH' };
  });
  return { reconciled: results.every(r => r.status === 'MATCH' || r.status === 'REWOUND_EXPLAINED'), position: pos, rewinds: records.length, results, chain: lib.chainStatus() };
}
