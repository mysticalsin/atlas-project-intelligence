// Tamper-evident library audit trail. Every row stores prev_hash, hash and commit.
// commit = HMAC(key, canonical(seq, id, action, at, actor, detail, prev_hash, and tenant when the row has one)).
// hash = SHA-256(prev, id, action, at, commit). The public hash can be recomputed without the key.
// The commit cannot: a relink or a reorder changes prev_hash and fails the MAC.
// A privacy rewrite may replace actor and detail only by writing an exact tombstone
// (actor is erased: plus 12 lowercase hex digits, detail is empty) plus
// proof = HMAC(key, JSON.stringify(['tombstone', seq, commit, actor, id, action, at, prev_hash, and tenant when the column exists])).
// It does not recompute hash or prev_hash, so a later row, including another tenant's, is never resealed.
// verify accepts a row when the HMAC of the current actor and detail equals commit, or when
// the tombstone and its proof both match. A direct edit of either field fails.
// The daily check stores n and head. A shorter chain is TRUNCATED. The stored head must still
// be the hash at that same position, so a prefix truncate padded with new rows is ANCHOR_MOVED.
// The server key signs a row only when this process writes it. A database from main has no
// hashes, no commits and no anchor row. Opening it appends one keyed chain-start row, including
// when the table is empty. The detail records how many legacy rows there were and their max seq.
// Those older rows stay legacy and unverified: counted, never signed, never a chain break.
// The first keyed row is that chain-start: action chain-start, prev_hash genesis, commit verified.
// A chain of later events relinked to genesis is not a chain. A second chain-start is refused.
// A null or empty commit is not a chain-start.
// The column adds, the chain-start index, the chain-start insert and the anchor table write
// of that first migration run in one storage.transactionSync. The callback is synchronous.
// A store with no transactionSync is not migrated. A null key is not migrated either, and
// verifyChain and verifyDaily return LOG_SALT before they call ensureChain. Production
// without LOG_SALT leaves the table main-shaped, writes nothing, and does not seal the
// store, so a later open with a key migrates in that one transaction.
// The chain-start MAC also binds the Durable Object id passed in by the caller. Later rows
// chain from that row and do not repeat the id. A chain signed under 9d47ae2, which omitted
// the id, is COMMIT_MISMATCH. Nothing was shipped, so there is no upgrade.
// A throw rolls the schema back to the main-shaped table. Once an anchor row exists, or the
// commit column exists, the chain is not migrated again.
// A missing signed chain-start, keyed values that are all null, or a chain of only unsigned
// rows is TAMPERED. That state does not gain a chain-start and does not delete the anchor.
// A hash or previous-link column with no commit column is TAMPERED even when every stored
// value is null. Rows signed by an older commit formula fail COMMIT_MISMATCH. There is no
// reseal and no upgrade.
// SHA-256 and HMAC-SHA256 are synchronous because Library.log is synchronous.
// Limits, honestly: pre-chain rows cannot be proved untampered, because nothing signed them.
// Whoever can rewrite the keyed rows and recompute every hash and commit is not stopped by
// an in-table chain. The daily anchor is what notices a missing keyed prefix.
import { createHash, createHmac } from 'node:crypto';
import { timingSafe } from './timing-safe.js';
import { charCodeAt, lower, slice, some } from './primordials.js';
export const GENESIS = '0'.repeat(64);
// erased: and twelve lowercase hex digits. Anything else, including a null from
// a snapshotted method, is not a tombstone.
export function isTombstoneActor(actor) {
  if (typeof actor !== 'string' || actor.length !== 19) return false;
  const prefix = slice(actor, 0, 7);
  if (prefix !== 'erased:') return false;
  for (let i = 7; i < 19; i++) {
    const n = charCodeAt(actor, i);
    if (typeof n !== 'number') return false;
    if (!((n >= 48 && n <= 57) || (n >= 97 && n <= 102))) return false;
  }
  return true;
}

// ATL-102: SHA-256 and HMAC-SHA256 come from node:crypto (needs the nodejs_compat flag in wrangler.jsonc).
// Output is byte-identical to the pure-JS implementation this file used before; that code now lives only in
// test/sha256-oracle.js and test/hash-golden.test.js compares the two. Both functions stay synchronous.
// Text is hashed as UTF-8 (a lone surrogate becomes U+FFFD, the same as TextEncoder). HMAC keys longer than the
// block are hashed first by OpenSSL, the same rule as RFC 2104.
export function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}
export function hmacHex(key, message) {
  return createHmac('sha256', String(key ?? '')).update(String(message ?? ''), 'utf8').digest('hex');
}

// Same key material as the subject pseudonym. Production without LOG_SALT fails closed (null).
// A missing env is the unit-test key, the empty string, shared by append and verify.
export function auditKey(env) {
  if (!env) return '';
  if (env.LOG_SALT) return String(env.LOG_SALT);
  if (String(env.DATA_MODE || '').toLowerCase() === 'production') return null;
  if (env.CSRF_SECRET) return 'subject-v1:' + env.CSRF_SECRET;
  return '';
}
// seq, id, action, at and prev_hash are inside the MAC, so a copied commit fails on any other
// event and a recomputed public hash cannot relink or reorder the row.
// tenant is included only when the table has that column, and then it is always included.
// A chain-start also binds the database id. That id comes from the caller, not from the row,
// so copying the row into another database does not bring the identity with it.
export function contentCommit(key, row, withTenant = false, dbId = '') {
  const parts = [Number(row.seq), String(row.id ?? ''), String(row.action ?? ''), String(row.at ?? ''), String(row.actor ?? ''), String(row.detail ?? ''), String(row.prev_hash ?? '')];
  if (String(row.action) === 'chain-start') parts.push(String(dbId ?? ''));
  if (withTenant) parts.push(String(row.tenant ?? ''));
  return hmacHex(key, JSON.stringify(parts));
}
// One JSON array, so seq 1 cannot borrow seq 10's proof by shifting a character.
// id, action, at and the tenant (when that column exists) are inside the MAC.
// The previous actor-only proof is not accepted.
export function tombstoneProof(key, row, withTenant = false) {
  const parts = ['tombstone', Number(row.seq), String(row.commit ?? ''), String(row.actor ?? ''), String(row.id ?? ''), String(row.action ?? ''), String(row.at ?? ''), String(row.prev_hash ?? '')];
  if (withTenant) parts.push(String(row.tenant ?? ''));
  return hmacHex(key, JSON.stringify(parts));
}
function sameText(a, b) {
  const x = String(a ?? ''), y = String(b ?? '');
  if (x.length !== y.length) return false;
  return timingSafe(x, y);
}

// JSON array, not a delimiter-joined string: no field value can shift a boundary. seq is excluded.
// commit is included, so actor and detail are bound without putting their text in the hash.
export const rowHash = (prev, r) => sha256Hex(JSON.stringify([prev, String(r.id ?? ''), String(r.action ?? ''), String(r.at ?? ''), String(r.commit ?? '')]));

const sealed = new WeakSet();
const CHAIN_START = 'chain-start';
function hasText(error, needle) {
  const text = lower(String(error?.message || error));
  const folded = lower(needle);
  if (typeof text !== 'string' || typeof folded !== 'string' || folded.length === 0 || text.length < folded.length) return false;
  for (let i = 0; i <= text.length - folded.length; i++) {
    let same = true;
    for (let j = 0; j < folded.length; j++) if (text[i + j] !== folded[j]) { same = false; break; }
    if (same) return true;
  }
  return false;
}
function textHas(text, needle) {
  if (typeof text !== 'string' || typeof needle !== 'string' || needle.length === 0 || text.length < needle.length) return false;
  for (let i = 0; i + needle.length <= text.length; i++) {
    if (slice(text, i, i + needle.length) === needle) return true;
  }
  return false;
}
const absentSchema = e => hasText(e, 'no such column') || hasText(e, 'no such table');
// A lock is not a missing column. Treating SQLITE_BUSY as "absent" classified a live chain as tampered.
// pragma_table_info, not SELECT "name" FROM audit: Durable Object SQLite reads an unknown "name" as a string literal,
// so that probe answered true for every column on a real object and the chain was never sealed (found in workerd).
// A missing table or column is no row, never an error, so any error (a lock) propagates.
const hasColumn = (sql, name) => sql.exec("SELECT name FROM pragma_table_info('audit') WHERE name = ?", name).toArray().length > 0;
const duplicateColumn = e => hasText(e, 'duplicate column');
const uniqueRow = e => hasText(e, 'unique');
function addColumn(sql, name, ddl) {
  if (hasColumn(sql, name)) return;
  try { sql.exec(ddl); } catch (e) { if (!duplicateColumn(e) && !hasColumn(sql, name)) throw e; }
}
// A hash or previous-link column without a commit column is not a main-shaped table.
// Null values do not make it one: clearing the hashes and dropping commit must not migrate again.
function hashesWithoutCommit(sql) {
  if (hasColumn(sql, 'commit')) return false;
  return hasColumn(sql, 'hash') || hasColumn(sql, 'prev_hash');
}
function tamperedResult(sql) {
  let n = 0, seq = null;
  try {
    const rows = sql.exec('SELECT seq FROM audit ORDER BY seq').toArray();
    n = rows.length; seq = rows[0]?.seq ?? null;
  } catch { /* the table cannot be counted */ }
  return { ok: false, checked: 0, brokenSeq: seq, reason: 'TAMPERED', head: GENESIS, legacyUnverified: n };
}
function chainStartSeqs(sql) {
  if (!hasColumn(sql, 'commit')) return [];
  try {
    // The literal must match the partial index audit_one_chain_start. A bound parameter would not use it.
    const rows = sql.exec('SELECT seq FROM audit WHERE action = \'chain-start\' AND "commit" IS NOT NULL ORDER BY seq').toArray();
    const seqs = [];
    for (let i = 0; i < rows.length; i++) seqs[i] = Number(rows[i].seq);
    return seqs;
  }
  catch (e) { if (absentSchema(e)) return []; throw e; }
}
const ANCHOR = 'CREATE TABLE IF NOT EXISTS audit_anchor (id INTEGER PRIMARY KEY CHECK (id = 1), n INTEGER NOT NULL, head TEXT NOT NULL)';
function nextSeq(sql) {
  return Number(sql.exec('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM audit').toArray()[0].n);
}
// The first migration creates the anchor table and removes an empty leftover. It is not called
// when an anchor row already exists. Do not drop the table: another caller may be reading it.
function clearAnchor(sql) {
  sql.exec(ANCHOR);
  sql.exec('DELETE FROM audit_anchor');
}
function anchorRow(sql) {
  try { return sql.exec('SELECT n, head FROM audit_anchor WHERE id = 1').toArray()[0] || null; }
  catch (e) { if (hasText(e, 'no such table')) return null; throw e; }
}
// The start row and any signed row before it, read by key. classify no longer loads the whole table.
// A signed row is one whose commit is not null, not empty and not zero, the same truthiness the old row scan used.
function startRow(sql, seq) {
  return sql.exec('SELECT prev_hash FROM audit WHERE seq = ?', seq).toArray()[0] || null;
}
function signedBefore(sql, seq) {
  return sql.exec('SELECT 1 AS ok FROM audit WHERE seq < ? AND "commit" IS NOT NULL AND "commit" != \'\' AND "commit" != 0 LIMIT 1', seq).toArray().length > 0;
}
// migrate: no anchor row and no commit column. One chain-start may be written.
// open: one signed chain-start whose prev is genesis, and no signed row before it.
// tampered: anything else once the commit column or an anchor row exists. No wait.
function classifyChain(sql) {
  if (hashesWithoutCommit(sql)) return 'tampered';
  const commit = hasColumn(sql, 'commit');
  const anchored = !!anchorRow(sql);
  if (!commit && !anchored) return 'migrate';
  if (!commit) return 'tampered';
  if (!hasColumn(sql, 'hash') || !hasColumn(sql, 'prev_hash')) return 'tampered';
  const starts = chainStartSeqs(sql);
  if (starts.length !== 1) return 'tampered';
  const start = startRow(sql, starts[0]);
  if (start === null) return 'tampered';
  if (signedBefore(sql, starts[0])) return 'tampered';
  if (start && sameText(start.prev_hash, GENESIS)) return 'open';
  return 'tampered';
}
// One keyed row naming the legacy prefix. A null commit is not this row.
// An anchor row means this database already had a chain. Do not delete it and do not seed again.
function appendChainStart(sql, key, dbId = '') {
  if (chainStartSeqs(sql).length || anchorRow(sql)) return;
  const stats = sql.exec('SELECT COUNT(*) AS n, MAX(seq) AS maxSeq FROM audit').toArray()[0] || {};
  const legacy = Number(stats.n) || 0;
  const detail = JSON.stringify({ legacy, maxSeq: Number(stats.maxSeq) || 0 });
  const at = new Date().toISOString();
  const seq = nextSeq(sql);
  const withTenant = hasColumn(sql, 'tenant');
  const row = { seq, id: 'audit', actor: 'atlas', action: CHAIN_START, at, detail, tenant: '', prev_hash: GENESIS };
  const commit = contentCommit(key, row, withTenant, dbId);
  const prev = GENESIS;
  const hash = rowHash(prev, { id: row.id, action: row.action, at, commit });
  clearAnchor(sql);
  try {
    if (withTenant) sql.exec('INSERT INTO audit (seq, id, actor, action, at, detail, tenant, prev_hash, hash, "commit", tombstone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      seq, row.id, row.actor, row.action, at, detail, '', prev, hash, commit, '');
    else sql.exec('INSERT INTO audit (seq, id, actor, action, at, detail, prev_hash, hash, "commit", tombstone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      seq, row.id, row.actor, row.action, at, detail, prev, hash, commit, '');
  } catch (e) { if (!uniqueRow(e)) throw e; }
}
// Reads of one story's audit lines and the retention lookups are by id, newest first.
// schemaAllowed refuses an index on audit, so this module creates it, next to the chain-start index.
function indexAuditId(sql) {
  try { sql.exec('CREATE INDEX IF NOT EXISTS audit_id_seq ON audit(id, seq)'); }
  catch { /* a racer is creating it; reads work without it */ }
}
// ATL-106: erasure of one person finds the rows they wrote by this index (the actor compare is lower case).
function indexAuditActor(sql) {
  try { sql.exec('CREATE INDEX IF NOT EXISTS audit_actor_lc ON audit(lower(actor))'); }
  catch { /* a racer is creating it; reads work without it */ }
}
function indexChainStart(sql) {
  const partial = 'CREATE UNIQUE INDEX IF NOT EXISTS audit_one_chain_start ON audit(action) WHERE action = \'chain-start\' AND "commit" IS NOT NULL';
  let current = '';
  try { current = sql.exec("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'audit_one_chain_start'").toArray()[0]?.sql || ''; }
  catch { current = ''; }
  // IF NOT EXISTS would keep an older index that treats an unsigned chain-start as the one start.
  if (current && !textHas(current, '"commit" IS NOT NULL')) {
    try { sql.exec('DROP INDEX IF EXISTS audit_one_chain_start'); }
    catch { /* a racer is dropping it */ }
  }
  try { sql.exec(partial); }
  catch { /* a racer is creating it, or two starts already exist and verify will say so */ }
}
// Adds the chain columns only for a database that has never had a commit column or an anchor row.
// Signs nothing that was already stored. A main-shaped table gets one chain-start.
// Anything already claimed is left as stored: no new chain-start and no anchor delete.
// transactionSync is storage.transactionSync from library-store.js. It is synchronous.
// The first migration is one callback, so a crash rolls back to the main-shaped table.
// A null key writes nothing and does not seal, so the next keyed open can still migrate.
export function ensureChain(sql, key = '', transactionSync = null, dbId = '') {
  if (sealed.has(sql)) return;
  const atomic = typeof transactionSync === 'function' ? transactionSync
    : (typeof sql?.transactionSync === 'function' ? sql.transactionSync.bind(sql) : null);
  const kind = classifyChain(sql);
  if (kind !== 'migrate') { if (kind === 'open') { indexChainStart(sql); indexAuditId(sql); indexAuditActor(sql); } sealed.add(sql); return; }
  if (key == null) return;
  if (typeof atomic !== 'function') {
    const err = new Error('Audit migration cannot be made atomic on this store, so nothing was migrated.');
    err.status = 500;
    throw err;
  }
  atomic(() => {
    // The peer that held the write lock may have committed the whole migration.
    if (classifyChain(sql) !== 'migrate') return;
    addColumn(sql, 'commit', 'ALTER TABLE audit ADD COLUMN "commit" TEXT');
    addColumn(sql, 'prev_hash', 'ALTER TABLE audit ADD COLUMN prev_hash TEXT');
    addColumn(sql, 'hash', 'ALTER TABLE audit ADD COLUMN hash TEXT');
    addColumn(sql, 'tombstone', 'ALTER TABLE audit ADD COLUMN tombstone TEXT');
    indexChainStart(sql);
    indexAuditId(sql);
    indexAuditActor(sql);
    if (key != null && !chainStartSeqs(sql).length) {
      const rows = sql.exec('SELECT hash, prev_hash, "commit" FROM audit').toArray();
      const marked = some(rows, (r) => r.hash || r.prev_hash || r.commit);
      if (marked === false) appendChainStart(sql, key, dbId);
    }
  });
  sealed.add(sql);
}

// The single write path for audit rows (called from Library.log).
// `tip` is { seq, hash }: the last keyed row of a chain that was fully verified earlier in this same transaction.
// When the table still ends at that row, the append does not walk the chain again, and it moves the tip to the
// row it wrote. The caller checks the appended rows with extendVerified. Any other state walks the chain in full.
export function appendAudit(sql, { id, actor, action, at, detail, tenant }, key = '', dbId = '', tip = null) {
  if (key == null) { const err = new Error('LOG_SALT is not set.'); err.status = 503; throw err; }
  if (String(action) === CHAIN_START) { const err = new Error('A second chain-start is refused.'); err.status = 409; throw err; }
  ensureChain(sql, key, null, dbId);
  const end = tip ? sql.exec('SELECT seq, hash FROM audit WHERE hash IS NOT NULL ORDER BY seq DESC LIMIT 1').toArray()[0] : null;
  const trusted = !!end && Number(end.seq) === Number(tip.seq) && sameText(end.hash, tip.hash);
  if (!trusted) {
    // Refuse every non-verified result, including a chain that is only shorter than its anchor.
    const verdict = anchoredVerdict(sql, verifyChain(sql, key, dbId));
    if (!verdict.ok) { const err = new Error('The audit chain is tampered.'); err.status = 409; err.code = verdict.reason; throw err; }
  }
  const last = trusted ? end : sql.exec('SELECT hash FROM audit WHERE hash IS NOT NULL ORDER BY seq DESC LIMIT 1').toArray()[0];
  const prev = last?.hash || GENESIS;
  const seq = nextSeq(sql);
  const withTenant = hasColumn(sql, 'tenant');
  const commit = contentCommit(key, { seq, id, actor, action, at, detail, tenant, prev_hash: prev }, withTenant);
  const hash = rowHash(prev, { id, action, at, commit });
  if (withTenant) sql.exec('INSERT INTO audit (seq, id, actor, action, at, detail, tenant, prev_hash, hash, "commit", tombstone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    seq, id, actor, action, at, detail, tenant ?? '', prev, hash, commit, '');
  else sql.exec('INSERT INTO audit (seq, id, actor, action, at, detail, prev_hash, hash, "commit", tombstone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    seq, id, actor, action, at, detail, prev, hash, commit, '');
  if (tip) { tip.seq = seq; tip.hash = hash; }
}

const ROW = 'seq, id, actor, action, at, detail, prev_hash, hash, "commit", tombstone';
function bound(key, r, withTenant, dbId) {
  const commit = String(r.commit ?? '');
  if (sameText(contentCommit(key, r, withTenant, dbId), commit)) return true;
  return isTombstoneActor(String(r.actor || '')) === true && String(r.detail ?? '') === '' && !!r.tombstone && sameText(r.tombstone, tombstoneProof(key, r, withTenant));
}
function finish(ok, fields, legacyUnverified) {
  return legacyUnverified ? { ...fields, ok, legacyUnverified } : { ...fields, ok };
}
// Walks the keyed rows in order (500 at a time). Legacy rows before chain-start are counted and not checked.
// { ok, checked, head } or { ok: false, brokenSeq, reason, head }. legacyUnverified is set when it is not zero.
// reasons: UNSEALED, HASH_MISMATCH, LINK_BROKEN, COMMIT_MISMATCH, TAMPERED, LOG_SALT.
export function verifyChain(sql, key = '', dbId = '', resume = null, { limit = 0, noSeqs = false } = {}) {
  if (key == null) return { ok: false, checked: 0, brokenSeq: null, reason: 'LOG_SALT', head: GENESIS };
  let startSeq = null, legacyUnverified = 0, after = null, prevHash = null, checked = 0, head = GENESIS, verifiedSeqs = [], seen = 0;
  if (resume) {
    // Only extendVerified passes this: the prefix up to `after` was verified earlier in the same transaction.
    ({ startSeq, legacyUnverified, after, prevHash, checked, head, verifiedSeqs } = resume);
  } else {
    if (hashesWithoutCommit(sql)) return tamperedResult(sql);
    ensureChain(sql, key, null, dbId);
    const kind = classifyChain(sql);
    if (hashesWithoutCommit(sql) || kind === 'tampered') return tamperedResult(sql);
    const starts = chainStartSeqs(sql);
    if (starts.length > 1) return { ok: false, checked: 0, brokenSeq: starts[1], reason: 'TAMPERED', head: GENESIS };
    startSeq = starts.length ? starts[0] : null;
    legacyUnverified = startSeq == null ? 0 : Number(sql.exec('SELECT COUNT(*) AS n FROM audit WHERE seq < ?', startSeq).toArray()[0].n) || 0;
  }
  const withTenant = hasColumn(sql, 'tenant');
  const columns = withTenant ? ROW + ', tenant' : ROW;
  // No floor of 0. A row at seq <= 0 is in this set when there is no chain-start, and
  // keyedAt reads that same set. Rows before a chain-start stay outside it.
  for (;;) {
    // ATL-105: a slice reads no more rows than it will check (a literal integer, so the statement text is the old one when there is no limit).
    const page = limit > 0 ? Math.max(1, Math.min(500, limit - seen)) : 500;
    const rows = after == null
      ? (startSeq == null
        ? sql.exec(`SELECT ${columns} FROM audit ORDER BY seq LIMIT ${page}`).toArray()
        : sql.exec(`SELECT ${columns} FROM audit WHERE seq >= ? ORDER BY seq LIMIT ${page}`, startSeq).toArray())
      : sql.exec(`SELECT ${columns} FROM audit WHERE seq > ? ORDER BY seq LIMIT ${page}`, after).toArray();
    if (!rows.length) return finish(true, { checked, head, verifiedSeqs }, legacyUnverified);
    for (const r of rows) {
      const bad = reason => finish(false, { checked, brokenSeq: r.seq, reason, head, verifiedSeqs }, legacyUnverified);
      if (!r.hash || !r.prev_hash) return bad('UNSEALED');
      if (prevHash === null) {
        if (String(r.action) !== CHAIN_START) return bad('TAMPERED');
        if (!sameText(r.prev_hash, GENESIS)) return bad('TRUNCATED');
      } else if (!sameText(r.prev_hash, prevHash)) return bad('LINK_BROKEN');
      else if (resume && String(r.action) === CHAIN_START) return bad('TAMPERED');
      if (!sameText(rowHash(r.prev_hash, r), r.hash)) return bad('HASH_MISMATCH');
      if (!bound(key, r, withTenant, dbId)) return bad('COMMIT_MISMATCH');
      if (!noSeqs) verifiedSeqs[checked] = Number(r.seq);
      prevHash = head = r.hash; after = r.seq; checked++;
      // ATL-101: the nightly job asks for a slice. It stops after `limit` rows and returns where to resume.
      if (limit > 0 && ++seen >= limit) return finish(true, { checked, head, verifiedSeqs, partial: true, after: Number(after), startSeq }, legacyUnverified);
    }
  }
}
// Continue a verifyChain result that was ok earlier in this same transaction. The rows already verified are not
// walked again: the last verified row must still be there with the same hash, and the rows from the first keyed
// row to it must still be as many as were verified, so a delete or an edited tail inside the transaction is not
// missed. Every row after that point, including each row this transaction appended, goes through the same
// link, hash and commit checks as a full walk. The caller still pays one full verifyChain per write, before its
// first append. A base that is not ok, or has no keyed row, is walked in full instead.
export function extendVerified(sql, key, base, dbId = '') {
  if (key == null) return { ok: false, checked: 0, brokenSeq: null, reason: 'LOG_SALT', head: GENESIS };
  const seqs = base?.verifiedSeqs;
  if (!base || base.ok !== true || !Array.isArray(seqs) || !base.checked || seqs.length !== base.checked) return verifyChain(sql, key, dbId);
  const first = seqs[0], last = seqs[base.checked - 1];
  const tail = sql.exec('SELECT hash FROM audit WHERE seq = ?', last).toArray()[0];
  const held = Number(sql.exec('SELECT COUNT(*) AS n FROM audit WHERE seq >= ? AND seq <= ?', first, last).toArray()[0].n);
  const legacyUnverified = base.legacyUnverified || 0;
  if (!tail || !sameText(tail.hash, base.head) || held !== base.checked) {
    return finish(false, { checked: 0, brokenSeq: last, reason: 'TAMPERED', head: base.head, verifiedSeqs: [] }, legacyUnverified);
  }
  const copy = [];
  for (let i = 0; i < seqs.length; i++) copy[i] = seqs[i];
  return verifyChain(sql, key, dbId, { startSeq: first, legacyUnverified, after: last, prevHash: base.head, checked: base.checked, head: base.head, verifiedSeqs: copy });
}

// A privacy rewrite. edit(row) returns { actor, detail } or null. The only accepted write is a tombstone.
// A keyed row keeps prev_hash, hash and commit, and stores the proof, so later rows are not resealed.
// A legacy row is only overwritten with the tombstone text. It was never signed, so erasure does not sign it
// and does not refuse because of it. A broken keyed chain still refuses keyed rows.
// `known` is a verifyChain-shaped result for the chain as it stands now, computed earlier in the same transaction.
// ATL-106: `only` (row numbers) reads just those rows, by primary key, instead of the whole table.
export function rewriteRows(sql, edit, key = '', dbId = '', known = null, only = null) {
  if (key == null) return { refused: true, reason: 'LOG_SALT', brokenSeq: null, changed: 0, head: null, previousHead: null };
  const before = known || verifyChain(sql, key, dbId);
  const starts = chainStartSeqs(sql);
  const startSeq = starts.length === 1 ? starts[0] : null;
  const withTenant = hasColumn(sql, 'tenant');
  let changed = 0, keyedSkipped = false, rows = [];
  const cols = withTenant ? ROW + ', tenant' : ROW;
  try {
    if (Array.isArray(only)) for (const seq of [...new Set(only)].sort((a, b) => a - b)) rows.push(...sql.exec(`SELECT ${cols} FROM audit WHERE seq = ?`, seq).toArray());
    else rows = sql.exec(`SELECT ${cols} FROM audit ORDER BY seq`).toArray();
  } catch { rows = []; }
  for (const r of rows) {
    const patch = edit(r);
    if (!patch) continue;
    const actor = String(patch.actor ?? r.actor ?? ''), detail = String(patch.detail ?? r.detail ?? '');
    if (actor === String(r.actor ?? '') && detail === String(r.detail ?? '')) continue;
    if (isTombstoneActor(actor) !== true || detail !== '') continue;
    if (startSeq != null && Number(r.seq) < startSeq) {
      sql.exec('UPDATE audit SET actor = ?, detail = ? WHERE seq = ?', actor, '', r.seq);
      changed++;
      continue;
    }
    if (!before.ok) { keyedSkipped = true; continue; }
    sql.exec('UPDATE audit SET actor = ?, detail = ?, tombstone = ? WHERE seq = ?', actor, '', tombstoneProof(key, { ...r, actor }, withTenant), r.seq);
    changed++;
  }
  if (keyedSkipped || (!before.ok && changed === 0)) return { refused: true, reason: before.reason, brokenSeq: before.brokenSeq, changed: keyedSkipped ? changed : 0, head: before.head, previousHead: before.head };
  return { changed, head: before.head, previousHead: before.head };
}

// The in-table walk plus the stored anchor. Does not write the anchor.
export function anchoredVerdict(sql, result) {
  if (!result.ok) return result;
  const prev = anchorRow(sql);
  if (prev && result.checked < Number(prev.n)) return { ...result, ok: false, reason: 'TRUNCATED', previousN: Number(prev.n), previousHead: prev.head };
  if (prev && Number(prev.n) > 0) {
    const at = keyedAt(sql, Number(prev.n), result.verifiedSeqs);
    if (!at || !sameText(at.hash, prev.head)) return { ...result, ok: false, reason: 'ANCHOR_MOVED', previousN: Number(prev.n), previousHead: prev.head };
  }
  return result;
}
// The n-th keyed row. A walk that just passed already knows its seq, so that is a primary-key read.
// Without that list this is the original offset scan.
function keyedAt(sql, n, verifiedSeqs) {
  if (Array.isArray(verifiedSeqs) && n >= 1 && n <= verifiedSeqs.length) {
    return sql.exec('SELECT hash FROM audit WHERE seq = ?', verifiedSeqs[n - 1]).toArray()[0];
  }
  const starts = chainStartSeqs(sql);
  if (!starts.length) return sql.exec('SELECT hash FROM audit ORDER BY seq LIMIT 1 OFFSET ?', n - 1).toArray()[0];
  return sql.exec('SELECT hash FROM audit WHERE seq >= ? ORDER BY seq LIMIT 1 OFFSET ?', starts[0], n - 1).toArray()[0];
}
// Daily check of the keyed chain. Legacy rows are a separate count and are not a break.
// Stores n and the head when the keyed chain verifies, is not shorter than the last anchor,
// and the stored head is still the hash of that keyed row. Otherwise the anchor stays.
export function verifyDaily(sql, key = '', dbId = '') {
  if (key == null) return { ok: false, reason: 'LOG_SALT', checked: 0, head: GENESIS, legacyUnverified: 0 };
  if (hashesWithoutCommit(sql)) return verifyChain(sql, key, dbId);
  ensureChain(sql, key, null, dbId);
  const kind = classifyChain(sql);
  if (hashesWithoutCommit(sql) || kind === 'tampered') return verifyChain(sql, key, dbId);
  sql.exec(ANCHOR);
  const result = anchoredVerdict(sql, verifyChain(sql, key, dbId));
  const legacyUnverified = result.legacyUnverified || 0;
  if (!result.ok) return { ...result, legacyUnverified };
  sql.exec('INSERT INTO audit_anchor (id, n, head) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET n = excluded.n, head = excluded.head', result.checked, result.head);
  return { ok: true, checked: result.checked, head: result.head, reason: 'CHAIN_VERIFIED', legacyUnverified };
}

// The anchor moves in the same transaction as a successful audit append. A tail delete then fails
// the next verdict. A receipt-only write on an already damaged chain does not call this.
// `verdict` is an anchored result for the chain as it stands now, computed earlier in the same transaction.
// Without it the chain is walked again.
export function checkpointHead(sql, key, dbId = '', verdict = null) {
  const result = verdict && verdict.ok === true ? verdict : anchoredVerdict(sql, verifyChain(sql, key, dbId));
  if (!result.ok) return result;
  sql.exec(ANCHOR);
  sql.exec('INSERT INTO audit_anchor (id, n, head) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET n = excluded.n, head = excluded.head', result.checked, result.head);
  return result;
}

// ---- ATL-101: checkpointed verification (policy approved by Tony, 2026-12-09; handoff/decisions/ATL-101-audit-checkpoint.md) ----
// Every write verifies the checkpoint row and the rows after it, appends, and moves the checkpoint in the same transaction.
// The whole chain is verified by the nightly job (verifyNightly, 50,000 rows a slice with a stored cursor), whose
// {n, head} the caller writes to the security log, outside the database. Once any check fails the nightly job stores a
// damaged state and every later audited write is refused (409 CHAIN_DAMAGED) until a clean full pass clears it.
// The checkpoint row (audit_checkpoint) is created and written only by this module, like audit_anchor, and Library
// refuses any write to it. mac = HMAC(key, every column and dbId): an edit, a rollback to an old copy, or a forged row
// fails the mac, and an old copy that still has a valid mac is behind the tail, which a write refuses (ANCHOR_MOVED).
// seq is the last keyed row at the checkpoint, n the number of keyed rows through it, so n = seq - chain-start seq + 1
// while no keyed row has been deleted (a delete inside the verified prefix is found by the nightly walk).
// verified_through is the highest seq a full nightly pass covered; a line above it is "pending verification".
const CHECKPOINT = 'CREATE TABLE IF NOT EXISTS audit_checkpoint (id INTEGER PRIMARY KEY CHECK (id = 1), seq INTEGER NOT NULL, n INTEGER NOT NULL, head TEXT NOT NULL, verified_through INTEGER NOT NULL, at TEXT NOT NULL, state TEXT NOT NULL DEFAULT \'\', reason TEXT NOT NULL DEFAULT \'\', damaged_seq INTEGER, scan_start INTEGER, scan_after INTEGER, scan_prev TEXT, scan_n INTEGER, scan_legacy INTEGER, mac TEXT NOT NULL)';
export const NIGHTLY_SLICE = 50000;
// ATL-105: damage is sticky. 'damaged' = detected, the last full pass did not verify. 'clean_pending_ack' = a later full pass verified
// the whole chain, but writes stay refused until an admin acknowledges (acknowledgeDamage). Only that call clears either state.
const STICKY = ['damaged', 'clean_pending_ack'];
const CP_FIELDS = ['seq', 'n', 'head', 'verified_through', 'at', 'state', 'reason', 'damaged_seq', 'scan_start', 'scan_after', 'scan_prev', 'scan_n', 'scan_legacy'];
const cpMac = (key, dbId, c) => hmacHex(key, JSON.stringify(['checkpoint', String(dbId ?? ''), ...CP_FIELDS.map(f => c[f] ?? null)]));
export function readCheckpoint(sql) {
  try { return sql.exec('SELECT * FROM audit_checkpoint WHERE id = 1').toArray()[0] || null; }
  catch (e) { if (hasText(e, 'no such table')) return null; throw e; }
}
function writeCheckpoint(sql, key, dbId, fields) {
  sql.exec(CHECKPOINT);
  const c = { seq: 0, n: 0, head: GENESIS, verified_through: 0, at: new Date().toISOString(), state: '', reason: '', damaged_seq: null, scan_start: null, scan_after: null, scan_prev: null, scan_n: null, scan_legacy: null, ...fields };
  const values = CP_FIELDS.map(f => c[f] ?? null);
  // Static text on purpose: no dynamic placeholder list (test/write-door.test.js census).
  sql.exec('INSERT INTO audit_checkpoint (id, seq, n, head, verified_through, at, state, reason, damaged_seq, scan_start, scan_after, scan_prev, scan_n, scan_legacy, mac) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) '
    + 'ON CONFLICT(id) DO UPDATE SET seq = excluded.seq, n = excluded.n, head = excluded.head, verified_through = excluded.verified_through, at = excluded.at, state = excluded.state, reason = excluded.reason, '
    + 'damaged_seq = excluded.damaged_seq, scan_start = excluded.scan_start, scan_after = excluded.scan_after, scan_prev = excluded.scan_prev, scan_n = excluded.scan_n, scan_legacy = excluded.scan_legacy, mac = excluded.mac', ...values, cpMac(key, dbId, c));
  return c;
}
// One row against the one before it. The checkpoint row itself has no known predecessor (link = false).
function rowFault(r, prevHash, key, withTenant, dbId, link = true) {
  if (!r.hash || !r.prev_hash) return 'UNSEALED';
  if (link && !sameText(r.prev_hash, prevHash)) return 'LINK_BROKEN';
  if (link && String(r.action) === CHAIN_START) return 'TAMPERED';
  if (!sameText(rowHash(r.prev_hash, r), r.hash)) return 'HASH_MISMATCH';
  if (!bound(key, r, withTenant, dbId)) return 'COMMIT_MISMATCH';
  return null;
}
// The write-time check: the mac, the checkpoint row, n against seq, the audit_anchor row (it moves with the checkpoint),
// then every row after the checkpoint. strict (default) also refuses rows after the checkpoint: a write starts with none,
// so a checkpoint behind the tail is a rollback. Inside a write, after the appends, strict is false.
// { noCheckpoint: true } when there is no usable row: the caller builds one from a full walk (bootstrapCheckpoint).
export function verifyTail(sql, key = '', dbId = '', { strict = true } = {}) {
  if (key == null) return { ok: false, checked: 0, brokenSeq: null, reason: 'LOG_SALT', head: GENESIS };
  const c = readCheckpoint(sql);
  if (!c) return { ok: false, noCheckpoint: true, checked: 0, brokenSeq: null, reason: 'NO_CHECKPOINT', head: GENESIS };
  const bad = (reason, brokenSeq = c.seq) => ({ ok: false, checked: 0, brokenSeq, reason, head: String(c.head), checkpoint: c });
  if (!sameText(c.mac, cpMac(key, dbId, c))) return bad('ANCHOR_MOVED');
  if (STICKY.includes(c.state)) return { ...bad('CHAIN_DAMAGED', c.damaged_seq), damagedReason: c.reason };
  if (Number(c.seq) <= 0) return { ok: false, noCheckpoint: true, checked: 0, brokenSeq: null, reason: 'NO_CHECKPOINT', head: GENESIS };
  const withTenant = hasColumn(sql, 'tenant');
  const columns = withTenant ? ROW + ', tenant' : ROW;
  // "commit" is double-quoted in ROW: on Durable Object SQLite a dropped commit column reads as the text 'commit', not an error.
  if (!hasColumn(sql, 'commit')) return bad('TAMPERED');
  let at;
  try { at = sql.exec(`SELECT ${columns} FROM audit WHERE seq = ?`, c.seq).toArray()[0]; }
  catch (e) { if (absentSchema(e)) return bad('TAMPERED'); throw e; } // a chain column was dropped
  if (!at) return bad('TRUNCATED');
  if (!sameText(at.hash, c.head)) return bad('ANCHOR_MOVED');
  const fault = rowFault(at, null, key, withTenant, dbId, false);
  if (fault) return bad(fault);
  // The chain-start checks a full walk makes, all by key: one start row whose prev is genesis, no signed row before it.
  // One keyed read gives both the start seq and its prev (the same verdicts as classifyChain, one row instead of three).
  const starts = sql.exec('SELECT seq, prev_hash FROM audit WHERE action = \'chain-start\' AND "commit" IS NOT NULL ORDER BY seq').toArray();
  if (starts.length !== 1 || !sameText(starts[0].prev_hash, GENESIS) || signedBefore(sql, starts[0].seq)) return bad('TAMPERED');
  if (Number(c.n) !== Number(c.seq) - Number(starts[0].seq) + 1) return bad('ANCHOR_MOVED');
  if (Number(c.verified_through) > Number(c.seq)) return bad('ANCHOR_MOVED');
  const anchor = anchorRow(sql);
  if (anchor && (Number(anchor.n) !== Number(c.n) || !sameText(anchor.head, c.head))) return bad('ANCHOR_MOVED');
  let prev = String(c.head), after = Number(c.seq), checked = Number(c.n), tail = 0;
  for (;;) {
    const rows = sql.exec(`SELECT ${columns} FROM audit WHERE seq > ? ORDER BY seq LIMIT 500`, after).toArray();
    if (!rows.length) break;
    for (const r of rows) {
      const why = rowFault(r, prev, key, withTenant, dbId);
      if (why) return { ...bad(why, r.seq), checked };
      prev = r.hash; after = Number(r.seq); checked++; tail++;
    }
  }
  if (strict && tail > 0) return bad('ANCHOR_MOVED', Number(c.seq) + 1);
  return { ok: true, checked, head: prev, seq: after, tail, checkpoint: c, legacyUnverified: 0 };
}
// No checkpoint yet (a database from before this change, or the row was deleted): one full walk with the old anchor
// check builds it, and that walk is the first verified_through. A deleted checkpoint therefore never skips a check.
export function bootstrapCheckpoint(sql, key, dbId = '') {
  const full = anchoredVerdict(sql, verifyChain(sql, key, dbId));
  if (!full.ok || !full.checked) return full;
  const seq = Number(full.verifiedSeqs[full.checked - 1]);
  const checkpoint = writeCheckpoint(sql, key, dbId, { seq, n: full.checked, head: full.head, verified_through: seq });
  checkpointHead(sql, key, dbId, full);
  return { ok: true, checked: full.checked, head: full.head, seq, tail: 0, checkpoint, legacyUnverified: full.legacyUnverified || 0, bootstrapped: true };
}
export function beginAudit(sql, key, dbId = '') {
  const t = verifyTail(sql, key, dbId, { strict: true });
  return t.noCheckpoint ? bootstrapCheckpoint(sql, key, dbId) : t;
}
// `verdict` is an ok verifyTail result for the chain as it stands now. The checkpoint and the anchor move to its end.
export function moveCheckpoint(sql, key, dbId, verdict) {
  const c = verdict.checkpoint || {};
  writeCheckpoint(sql, key, dbId, { ...c, seq: verdict.seq, n: verdict.checked, head: verdict.head, at: new Date().toISOString() });
  checkpointHead(sql, key, dbId, { ok: true, checked: verdict.checked, head: verdict.head });
}
function markDamaged(sql, key, dbId, reason, seq) {
  const c = readCheckpoint(sql) || {};
  writeCheckpoint(sql, key, dbId, { ...c, state: 'damaged', reason: String(reason || 'TAMPERED'), damaged_seq: seq == null ? null : Number(seq),
    scan_start: null, scan_after: null, scan_prev: null, scan_n: null, scan_legacy: null, at: new Date().toISOString() });
}
export function checkpointStatus(sql, key = '', dbId = '') {
  const c = readCheckpoint(sql);
  if (!c) return { state: 'none' };
  if (key != null && !sameText(c.mac, cpMac(key, dbId, c))) return { state: 'tampered' };
  const sticky = STICKY.includes(c.state);
  return { state: sticky ? 'damaged' : 'ok', ack: sticky ? (c.state === 'clean_pending_ack' ? 'required' : 'not_verified') : null, seq: Number(c.seq), n: Number(c.n), verifiedThrough: Number(c.verified_through), at: c.at,
    scanAfter: c.scan_after == null ? null : Number(c.scan_after), damaged: sticky ? { reason: c.reason, seq: c.damaged_seq == null ? null : Number(c.damaged_seq) } : null };
}
// One slice of the nightly full verification. Same prelude and same verdicts as verifyDaily, resumable: a slice stops
// after `slice` rows and stores the cursor (scan_*) in the checkpoint row. The slice that reaches the end applies the
// anchor check, compares with the checkpoint, writes verified_through and re-anchors. Any failure stores a damaged state.
// { ok, done, checked, head, reason, brokenSeq, legacyUnverified, recovered }. done is false after a partial slice.
export function verifyNightly(sql, key = '', dbId = '', { slice = NIGHTLY_SLICE } = {}) {
  if (key == null) return { ok: false, done: true, reason: 'LOG_SALT', checked: 0, head: GENESIS, legacyUnverified: 0 };
  const fail = (result) => {
    markDamaged(sql, key, dbId, result.reason, result.brokenSeq);
    return { ...result, ok: false, done: true, legacyUnverified: result.legacyUnverified || 0 };
  };
  if (hashesWithoutCommit(sql)) return fail(verifyChain(sql, key, dbId));
  ensureChain(sql, key, null, dbId);
  if (hashesWithoutCommit(sql) || classifyChain(sql) === 'tampered') return fail(verifyChain(sql, key, dbId));
  const c = readCheckpoint(sql);
  const wasDamaged = !!c && STICKY.includes(c.state);
  if (c && !sameText(c.mac, cpMac(key, dbId, c))) return fail({ ok: false, reason: 'ANCHOR_MOVED', brokenSeq: c.seq, checked: 0, head: GENESIS });
  let resume = null;
  if (c && c.scan_after != null && c.scan_prev != null && c.scan_start != null) {
    const back = sql.exec('SELECT hash FROM audit WHERE seq = ?', c.scan_after).toArray()[0];
    if (!back || !sameText(back.hash, c.scan_prev)) return fail({ ok: false, reason: 'TAMPERED', brokenSeq: c.scan_after, checked: 0, head: GENESIS });
    resume = { startSeq: Number(c.scan_start), legacyUnverified: Number(c.scan_legacy) || 0, after: Number(c.scan_after), prevHash: String(c.scan_prev), checked: Number(c.scan_n) || 0, head: String(c.scan_prev), verifiedSeqs: [] };
  }
  const r = verifyChain(sql, key, dbId, resume, { limit: slice, noSeqs: true });
  if (!r.ok) return fail(r);
  if (r.partial) {
    writeCheckpoint(sql, key, dbId, { ...(c || {}), scan_start: r.startSeq, scan_after: r.after, scan_prev: r.head, scan_n: r.checked, scan_legacy: r.legacyUnverified || 0 });
    return { ok: true, done: false, partial: true, checked: r.checked, head: r.head, legacyUnverified: r.legacyUnverified || 0, reason: 'CHAIN_PARTIAL' };
  }
  const verdict = anchoredVerdict(sql, { ok: true, checked: r.checked, head: r.head });
  if (!verdict.ok) return fail(verdict);
  const last = sql.exec('SELECT seq FROM audit WHERE hash IS NOT NULL ORDER BY seq DESC LIMIT 1').toArray()[0];
  const end = last ? Number(last.seq) : 0;
  // The checkpoint is ours (mac valid) and not damaged: it must be exactly where the full walk ended.
  if (c && !wasDamaged && Number(c.seq) > 0 && (Number(c.seq) !== end || Number(c.n) !== r.checked || !sameText(c.head, r.head))) {
    return fail({ ok: false, reason: Number(c.seq) > end || Number(c.n) > r.checked ? 'TRUNCATED' : 'ANCHOR_MOVED', brokenSeq: c.seq, checked: r.checked, head: r.head });
  }
  // A damaged chain that now verifies clean stays refused: the state moves to clean_pending_ack and keeps its reason and row.
  const keep = wasDamaged ? { state: 'clean_pending_ack', reason: c.reason, damaged_seq: c.damaged_seq } : {};
  writeCheckpoint(sql, key, dbId, { seq: end, n: r.checked, head: r.head, verified_through: end, ...keep });
  checkpointHead(sql, key, dbId, { ok: true, checked: r.checked, head: r.head });
  return { ok: true, done: true, checked: r.checked, head: r.head, reason: wasDamaged ? 'CHAIN_CLEAN_ACK_REQUIRED' : 'CHAIN_VERIFIED', legacyUnverified: r.legacyUnverified || 0, ackRequired: wasDamaged };
}
// The only way out of a sticky damaged state (ATL-105). Requires that a complete pass verified the chain since the damage
// (clean_pending_ack); anything else is refused with the state it found. Moves nothing but the flag.
export function acknowledgeDamage(sql, key = '', dbId = '') {
  if (key == null) return { ok: false, reason: 'LOG_SALT' };
  const c = readCheckpoint(sql);
  if (!c || !sameText(c.mac, cpMac(key, dbId, c))) return { ok: false, reason: 'ANCHOR_MOVED' };
  if (c.state === 'damaged') return { ok: false, reason: 'ACK_NOT_VERIFIED', was: { reason: c.reason, seq: c.damaged_seq == null ? null : Number(c.damaged_seq) } };
  if (c.state !== 'clean_pending_ack') return { ok: false, reason: 'ACK_NOT_DAMAGED' };
  writeCheckpoint(sql, key, dbId, { ...c, state: '', reason: '', damaged_seq: null, at: new Date().toISOString() });
  return { ok: true, was: { reason: c.reason, seq: c.damaged_seq == null ? null : Number(c.damaged_seq) }, seq: Number(c.seq), head: String(c.head) };
}
