// The prepared-statement tail, from node:sqlite's sourceSQL (sqlite3_prepare_v2).
// Workerd 2026-10-23 SqlStorage exposes exec and returns rows. It does not expose
// the unconsumed tail. This module is the equivalent real-SQLite check. On an
// isolate where node:sqlite is absent it returns null, and Library then refuses
// a semicolon that still has SQL after it.
import { slice, textOf } from './primordials.js';
const emptyError = () => Object.assign(new Error('This input prepares no statement.'), { status: 400, code: 'SQL_EMPTY' });
// True when sqlite3_prepare_v2 would compile nothing: whitespace, semicolons and comments only. A NUL ends the
// C string, so the prefix before it is all SQLite reads. A later verb, even after a leading semicolon, is not this.
export function preparesNoStatement(text) {
  if (typeof text !== 'string') return false;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '\0') return true;
    if (c === ' ' || c === '\n' || c === '\t' || c === '\r' || c === '\f' || c === ';') { i++; continue; }
    if (c === '-' && text[i + 1] === '-') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (c === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      if (i >= text.length) return true;
      i += 2;
      continue;
    }
    return false;
  }
  return true;
}
let scratch = null;
let unavailable = false;

function databaseSync() {
  try {
    const mod = globalThis.process?.getBuiltinModule?.('node:sqlite');
    return mod?.DatabaseSync || null;
  } catch {
    return null;
  }
}

export function sqliteRemainder(sql) {
  if (unavailable) return null;
  const DatabaseSync = databaseSync();
  if (!DatabaseSync) return null;
  if (!scratch) {
    try {
      const db = new DatabaseSync(':memory:');
      db.exec('CREATE TABLE refs (id, title, begin)');
      db.exec('CREATE TABLE audit (id, seq)');
      db.exec('CREATE TABLE consent_receipts (id)');
      scratch = db;
    } catch {
      unavailable = true;
      return null;
    }
  }
  const text = textOf(sql ?? '');
  if (typeof text !== 'string') return null;
  // Whitespace, a bare semicolon or a comment prepares no statement. Preparing it leaves a finalized handle
  // that crashes node:sqlite at process exit, so it is never prepared: the door answers SQL_EMPTY.
  if (preparesNoStatement(text)) throw emptyError();
  let stmt;
  try { stmt = scratch.prepare(text); }
  catch { return null; }
  let src;
  try { src = stmt.sourceSQL; }
  catch { throw emptyError(); }
  if (typeof src !== 'string' || !text.startsWith(src)) return null;
  const tail = slice(text, src.length);
  return typeof tail === 'string' ? tail : null;
}
