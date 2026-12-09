// ATL-114: the library's client names and contacts, kept incrementally (handoff/decisions/ATL-114-hot-paths.md).
// scrub.js builds its name matcher (recommend, ask, bid match, index, review) from these. Before ATL-114 it ran
// `SELECT data FROM refs` and parsed every story whenever any story had been written: 50,167 rows, 613 ms at 50k stories.
//
// Two derived tables, rebuilt from refs and never a source of truth:
//   ref_names    one row per story: the (kind, name) pairs that story contributes, JSON [["c", name], ["p", contact], ...]
//   client_names one row per DISTINCT (kind, name) with the number of stories that carry it (n). A row exists only while n > 0,
//                so erasing or editing the last story that carries a name removes the name from the matcher.
// Kind 'c' is a client name, 'p' a contact (the full text and its contactLead, exactly as scrub.js read them from refs).
// Written inside the story's own write (Library.reindex calls record) or, for the backfill, inside the 'ref-index' door.
// `names_ver` (ref_index_state) changes only when the SET of distinct names changes, so the matcher is rebuilt only then.
import { norm } from './name-match.js';
import { contactLead } from './review.js';

export const SQL = Object.freeze({
  setN: 'INSERT OR REPLACE INTO client_names (kind, name, n) VALUES (?, ?, ?)',
  delN: 'DELETE FROM client_names WHERE kind = ? AND name = ?',
  put: 'INSERT OR REPLACE INTO ref_names (id, names) VALUES (?, ?)',
  del: 'DELETE FROM ref_names WHERE id = ?',
  mark: 'INSERT OR REPLACE INTO ref_index_state (name, value) VALUES (?, ?)',
});
export const HOUSEKEEPING = Object.freeze(Object.values(SQL));
export const DDL = Object.freeze([
  'CREATE TABLE IF NOT EXISTS client_names (kind TEXT NOT NULL, name TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (kind, name)) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS ref_names (id TEXT PRIMARY KEY, names TEXT NOT NULL)',
]);
export const TABLES = Object.freeze(['client_names', 'ref_names']);
export const BACKFILL_DEFAULT = 500;

// The (kind, name) pairs of one stored story's data, deduped, with the old scan's exact rules (scrub.js before ATL-114).
export function namesOf(data) {
  const out = new Map();
  const name = norm(data?.client?.name || ''), contact = norm(data?.client?.contact || '');
  if (name.length >= 2) out.set('c\n' + name, ['c', name]);
  for (const c of [contact, contactLead(contact)]) if (c.length >= 2) out.set('p\n' + c, ['p', c]);
  return [...out.values()];
}
const key = ([k, n]) => k + '\n' + n;
const parse = text => { try { const v = JSON.parse(text); return Array.isArray(v) ? v : []; } catch { return []; } };

// Rewrites one story's contribution. Reads the story's current stored data, so it is right after any write to refs.
export function record(lib, id) {
  const stored = lib.rows('SELECT data FROM refs WHERE id = ?', id)[0];
  let data = null; if (stored) { try { data = JSON.parse(stored.data); } catch { data = null; } }
  const next = namesOf(data), prior = parse(lib.rows('SELECT names FROM ref_names WHERE id = ?', id)[0]?.names);
  const nextKeys = new Set(next.map(key)), priorKeys = new Set(prior.map(key));
  const touched = [...new Map([...prior, ...next].map(p => [key(p), p])).values()].filter(p => nextKeys.has(key(p)) !== priorKeys.has(key(p)));
  if (!touched.length) return;
  const have = new Map(lib.rows('SELECT kind, name, n FROM client_names WHERE (kind, name) IN (SELECT json_extract(value, \'$[0]\'), json_extract(value, \'$[1]\') FROM json_each(?))', JSON.stringify(touched)).map(r => [r.kind + '\n' + r.name, Number(r.n)]));
  let changed = false;
  for (const p of touched) {
    const before = have.get(key(p)) || 0, after = Math.max(0, before + (nextKeys.has(key(p)) ? 1 : -1));
    if (after > 0) lib.exec(SQL.setN, p[0], p[1], after); else lib.exec(SQL.delN, p[0], p[1]);
    if ((before > 0) !== (after > 0)) changed = true;
  }
  if (next.length) lib.exec(SQL.put, id, JSON.stringify(next)); else lib.exec(SQL.del, id);
  if (changed) bump(lib);
}
function bump(lib) {
  const v = Number(lib.rows("SELECT value FROM ref_index_state WHERE name = 'names_ver'")[0]?.value || 0);
  lib.exec(SQL.mark, 'names_ver', String(v + 1));
}

// null until the table covers every story (an older database is filled in chunks, see backfill); then the version.
export function version(lib) {
  const flags = Object.fromEntries(lib.rows("SELECT name, value FROM ref_index_state WHERE name IN ('names_complete', 'names_ver')").map(r => [r.name, r.value]));
  return flags.names_complete === '1' ? (flags.names_ver || '0') : null;
}
export function load(lib) {
  const clients = [], contacts = [];
  for (const r of lib.rows('SELECT kind, name FROM client_names')) (r.kind === 'c' ? clients : contacts).push(r.name);
  return { clients, contacts };
}
// Marks a database with no story complete from the start (called once when the tables are created).
export const markComplete = lib => lib.exec(SQL.mark, 'names_complete', '1');
// The names of an erased or edited story are removed by record; this chunk is the resumable fill for an existing database.
// Returns { done, complete }. `cursor` is the last story id handled.
export function backfillState(lib) {
  return Object.fromEntries(lib.rows("SELECT name, value FROM ref_index_state WHERE name IN ('names_complete', 'names_cursor')").map(r => [r.name, r.value]));
}
export function backfillChunk(lib, limit = BACKFILL_DEFAULT) {
  const flags = backfillState(lib);
  if (flags.names_complete === '1') return { done: 0, complete: true };
  const ids = lib.rows('SELECT id FROM refs WHERE id > ? ORDER BY id LIMIT ?', flags.names_cursor || '', limit).map(r => r.id);
  for (const id of ids) record(lib, id);
  const finished = ids.length < limit;
  lib.exec(SQL.mark, 'names_cursor', finished ? '' : ids[ids.length - 1]);
  if (finished) { lib.exec(SQL.mark, 'names_complete', '1'); bump(lib); }
  return { done: ids.length, complete: finished };
}
