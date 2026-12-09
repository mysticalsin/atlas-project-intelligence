// ATL-106: pseudonymising a person in the audit trail without reading the trail whole.
// Phase one finds the rows the person wrote (actor) by the index audit_actor_lc, in slices with a cursor (actorSlice). Phase two reads the trail in windows of rows by seq and
// looks for the whole address in the detail text (there is no index for text). Each window is one bounded slice: the first runs in
// the erasure itself, the rest continue as the maintenance job 'erase-audit:<token>' (resumable, cursor = the last seq done).
// Which rows may be rewritten is the old rule: the row's id is a story of this tenant (or a story the erasure touched), or the row is a
// privacy, library, directory or profile log line. Another tenant's story stays.
import { mentions, rewrite } from './subject-rights.js';
import { placeholders, readChunks } from './sql-bound.js';

export const PRIVACY_LOG = new Set(['privacy', 'library', 'directory', 'profile']);
const lc = v => String(v || '').toLowerCase();

// Which of `ids` may be rewritten. spec: { tenant (verified tenant or null), ids (Set or null) }.
function allowedIds(lib, ids, spec) {
  const out = new Set();
  const need = [];
  for (const id of ids) {
    if (PRIVACY_LOG.has(id) || (spec.ids && spec.ids.has(id))) out.add(id);
    else if (spec.tenant != null) need.push(id);
    else if (!spec.ids) out.add(id); // no scope at all: the old unscoped call
  }
  if (need.length) {
    // sql-bound-fixed: 1
    for (const r of readChunks(lib, need, { fixed: 1, sql: chunk => `SELECT id FROM refs WHERE lower(COALESCE(tenant, '')) = ? AND id IN (${placeholders(chunk.length)})`, params: chunk => [spec.tenant, ...chunk] })) out.add(r.id);
  }
  return out;
}
const hitOf = (row, addresses) => addresses.some(e => lc(row.actor) === e || mentions(row.detail, e));

// Phase one, one slice: at most `rows` actor rows by the index, continuing at address number `i`, after seq `after`. A row already rewritten
// has a tombstone as its actor and is no longer in the index, so a slice repeated after a crash finds the rest and the end state is the same.
// { seqs, i, after, examined, done }. The cursor (i, after) is where the next slice starts.
export function actorSlice(lib, addresses, spec, { i = 0, after = 0, rows = 2000 } = {}) {
  const seqs = [];
  let examined = 0;
  while (i < addresses.length && examined < rows) {
    const want = rows - examined;
    const batch = lib.rows('SELECT seq, id FROM audit WHERE lower(actor) = ? AND seq > ? ORDER BY seq LIMIT ?', addresses[i], after, want);
    if (batch.length) {
      const ok = allowedIds(lib, [...new Set(batch.map(r => String(r.id || '')))], spec);
      for (const b of batch) if (ok.has(String(b.id || ''))) seqs.push(Number(b.seq));
      after = Number(batch[batch.length - 1].seq);
      examined += batch.length;
    }
    if (batch.length < want) { i++; after = 0; } // this address is exhausted
  }
  return { seqs, i, after, examined, done: i >= addresses.length };
}

// Phase two, one window: the next `rows` audit rows after `after`. { seqs, last, done, examined }.
export function windowSeqs(lib, addresses, spec, { after = 0, rows = 2000 } = {}) {
  const batch = lib.rows('SELECT seq, id, actor, detail FROM audit WHERE seq > ? ORDER BY seq LIMIT ?', after, rows);
  const hits = batch.filter(r => hitOf(r, addresses));
  const ok = hits.length ? allowedIds(lib, [...new Set(hits.map(r => String(r.id || '')))], spec) : new Set();
  return { seqs: hits.filter(h => ok.has(String(h.id || ''))).map(h => Number(h.seq)), last: batch.length ? Number(batch[batch.length - 1].seq) : after, done: batch.length < rows, examined: batch.length };
}

// The job family 'erase-audit:<token>'. Its cursor: { addresses, token, tenant, ids, after, actor? }. `actor` ({ i, after }) is present while the
// person's own rows (phase one) are not all done; a cursor without it (an older job) starts at the text windows. The addresses stay in the job row until its
// last slice (the DPO's erasure log never holds them); the row is deleted when the job finishes.
export const ERASE_AUDIT_JOB = {
  every: 86400000,
  step: ({ lib, budget, cursor }) => {
    const spec = { tenant: cursor.tenant ?? null, ids: cursor.ids ? new Set(cursor.ids) : null };
    if (cursor.actor) {
      const a = actorSlice(lib, cursor.addresses || [], spec, { ...cursor.actor, rows: budget.rows });
      const ar = a.seqs.length ? rewrite(lib, cursor.token, a.seqs) : { changed: 0 };
      if (ar.refused) throw Object.assign(new Error('audit chain refused the rewrite'), { code: ar.reason || 'CHAIN_DAMAGED', status: 409 });
      const { actor, ...rest } = cursor;
      return { done: false, rows: a.examined, cursor: a.done ? rest : { ...rest, actor: { i: a.i, after: a.after } }, out: { auditRows: ar.changed } };
    }
    const w = windowSeqs(lib, cursor.addresses || [], spec, { after: cursor.after || 0, rows: budget.rows });
    const r = w.seqs.length ? rewrite(lib, cursor.token, w.seqs) : { changed: 0 };
    if (r.refused) throw Object.assign(new Error('audit chain refused the rewrite'), { code: r.reason || 'CHAIN_DAMAGED', status: 409 });
    return { done: w.done, rows: w.examined, cursor: w.done ? {} : { ...cursor, after: w.last }, out: { auditRows: r.changed } };
  },
  after: (lib, row) => lib.housekeeping('maintenance', () => lib.exec('DELETE FROM maintenance_jobs WHERE name = ?', row.name)),
};
