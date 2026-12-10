// ATL-112: a local stand-in for one SQLite-backed Durable Object's storage with the point-in-time-recovery API, for tests and
// dev/restore-drill.mjs. It follows the documented contract (https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api,
// read 2026-12-09):
//   getCurrentBookmark()                   Promise<string>   a bookmark for now
//   getBookmarkForTime(timestamp)          Promise<string>   approximately that time; must be within the last 30 days
//   onNextSessionRestoreBookmark(bookmark) Promise<string>   restore at the next restart; returns the bookmark of the moment just before
//                                                            the restore, which undoes it
//   abort()                                the object restarts (ctx.abort() in production); a pending restore is applied on that restart
// What it is not: Cloudflare's log. A real object records every change continuously; here a test (or the drill) calls mark(atMs) to
// keep a snapshot labelled with a time, and getBookmarkForTime picks the newest snapshot at or before the requested time.
import { Library } from '../src/library.js';
import { libraryFromStorage } from '../src/library-store.js';
import { memorySql } from './sqlite.js';

const DAY_MS = 864e5;
export class FakeAbort extends Error { constructor() { super('Durable Object reset (fake abort)'); this.name = 'FakeAbort'; } }

// Every table and index, then trigger, as text plus rows (rowid kept, so primary keys and ordering survive).
function snapshotOf(sql) {
  const master = sql.exec("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'").toArray();
  const read = t => {
    try { return sql.exec(`SELECT rowid AS __rid, * FROM "${t.name}"`).toArray(); }
    catch { return sql.exec(`SELECT * FROM "${t.name}"`).toArray(); } // WITHOUT ROWID table
  };
  const tables = master.filter(m => m.type === 'table').map(t => ({ ...t, rows: read(t) }));
  return { tables, later: master.filter(m => m.type !== 'table') };
}
function replay(snap) {
  const sql = memorySql();
  for (const t of snap.tables) sql.exec(t.sql);
  for (const t of snap.tables) for (const r of t.rows) {
    const cols = Object.keys(r).filter(c => c !== '__rid');
    const withRid = '__rid' in r;
    sql.exec(`INSERT INTO "${t.name}" (${withRid ? 'rowid, ' : ''}${cols.map(c => `"${c}"`).join(', ')}) VALUES (${withRid ? '?, ' : ''}${cols.map(() => '?').join(', ')})`, ...(withRid ? [r.__rid] : []), ...cols.map(c => r[c]));
  }
  for (const m of snap.later) sql.exec(m.sql);
  return sql;
}

export class FakePitrStorage {
  #sql; #history = []; #pending = null; #counter = 0;
  constructor({ now = () => Date.now() } = {}) { this.now = now; this.#sql = memorySql(); this.generation = 0; this.calls = []; }
  get sql() { return this.#sql; }
  transactionSync(fn) { return this.#sql.transactionSync(fn); }
  #bookmark() { const n = ++this.#counter; return `${n.toString(16).padStart(8, '0')}-0000b26e-00001538-${'0123456789abcdef'.repeat(2)}`; }
  // A test helper, not part of the platform: keep a snapshot of the state now, labelled `atMs`.
  mark(atMs = this.now()) { const bookmark = this.#bookmark(); this.#history.push({ bookmark, atMs, snap: snapshotOf(this.#sql) }); return bookmark; }
  async getCurrentBookmark() { this.calls.push('getCurrentBookmark'); return this.mark(this.now()); }
  async getBookmarkForTime(timestamp) {
    this.calls.push('getBookmarkForTime');
    const ms = timestamp instanceof Date ? timestamp.getTime() : Number(timestamp);
    if (!Number.isFinite(ms)) throw new Error('A timestamp is required.');
    if (ms < this.now() - 30 * DAY_MS) throw new Error('The timestamp is older than 30 days.');
    const hit = [...this.#history].reverse().find(h => h.atMs <= ms);
    if (!hit) throw new Error('No recovery point at or before that time.');
    return hit.bookmark;
  }
  async onNextSessionRestoreBookmark(bookmark) {
    this.calls.push('onNextSessionRestoreBookmark');
    if (!this.#history.some(h => h.bookmark === bookmark)) throw new Error('Unknown bookmark.');
    const undo = this.mark(this.now()); // the moment just before the recovery
    this.#pending = bookmark;
    return undo;
  }
  get pendingRestore() { return this.#pending; }
  // ctx.abort(): the object restarts. A pending restore is applied by the new session. Nothing after abort() in the caller runs.
  abort() {
    this.calls.push('abort');
    if (this.#pending) {
      const hit = this.#history.find(h => h.bookmark === this.#pending);
      this.#sql = replay(hit.snap);
      this.#pending = null;
    }
    this.generation++;
    throw new FakeAbort();
  }
}

// One fake Durable Object: the storage and the Library the constructor would build over it. After an abort the next `lib` is a new
// Library over the (possibly restored) storage, like the object coming back.
export class FakeObject {
  #lib = null; #gen = -1;
  constructor(auditKey, storage = new FakePitrStorage()) { this.auditKey = auditKey; this.storage = storage; }
  get lib() {
    if (this.#gen !== this.storage.generation) { this.#lib = libraryFromStorage(this.storage, { auditKey: this.auditKey }); this.#gen = this.storage.generation; }
    return this.#lib;
  }
}
export { Library };
