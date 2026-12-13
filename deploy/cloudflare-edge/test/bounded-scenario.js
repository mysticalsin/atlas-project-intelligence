import { createHash } from 'node:crypto';
// ATL-106 scenario: one subject spread over every place erasure touches, with a deterministic clock and ids, plus a dump of the
// tables that is independent of the implementation (raw SQL only). The golden file test/bounded-golden.json was produced by the
// pre-ATL-106 code (WRITE_GOLDEN=1 node --test test/bounded-erasure.test.js on baseline commit 1a4a777), so the tests prove the bounded
// paths leave the same data behind as the old one-shot paths.
import { Library } from './hold.js';
import { memorySql } from './sqlite.js';
import { KEY, REF, T1, T2 } from './maint-fixture.js';

export const SUBJECT = 'sam.subject@mantu.com', SUBJ_KEY = 'b'.repeat(64);
export const subjectUser = { email: SUBJECT, mail: SUBJECT, role: 'user', tenant: T1, tenantEnforced: true };
const u = (email, tenant = T1, role = 'user') => ({ email, mail: email, role, tenant, tenantEnforced: true });
const REVIEW = JSON.stringify({ score: 90, client_value_clear: true, issues: [], recommendations: [], summary: 'Strong.' });

export function openScenario({ raw = memorySql(), meter = null } = {}) {
  const sql = { exec: (q, ...p) => { if (meter) { meter.statements++; meter.log?.push([String(q), p]); } const c = raw.exec(q, ...p); return { toArray: () => { const r = c.toArray(); if (meter) meter.rows += r.length; return r; } }; },
    transactionSync: f => raw.transactionSync(f), statementTail: raw.statementTail };
  let clock = 0, ids = 0;
  const lib = new Library(sql, { now: () => new Date(Date.UTC(2026, 11, 9, 0, 0, clock++ % 3000)).toISOString(), newId: () => 'id' + String(++ids).padStart(6, '0'), auditKey: KEY, complete: async () => REVIEW });
  return { lib, raw };
}

export async function seedScenario({ lib, raw }, { extraStories = 0, extraAudit = 0 } = {}) {
  const sam = subjectUser, olga = u('olga@mantu.com'), omar = u('omar@mantu.com');
  const draft = (await lib.upsert(sam, { localId: 'sam-draft', reference: REF('Sam draft story') })).id;
  const held = (await lib.upsert(sam, { localId: 'sam-held', reference: REF('Sam published story') })).id;
  const listed = (await lib.upsert(olga, { localId: 'olga-1', reference: REF('Olga story listing Sam', { consultants: [{ name: 'Sam Subject', email: SUBJECT, role: 'Lead' }] }) })).id;
  const managed = (await lib.upsert(omar, { localId: 'omar-1', reference: { ...REF('Omar story managed by Sam'), validation: { manager: { name: 'Sam Subject', email: SUBJECT }, managerStaff: false } } })).id;
  const other = (await lib.upsert(olga, { localId: 'olga-2', reference: REF('Olga unrelated story') })).id;
  const foreign = (await lib.upsert(u('tess@other.com', T2), { localId: 'tess-1', reference: REF('Other tenant story listing Sam', { consultants: [{ name: 'Sam Subject', email: SUBJECT, role: 'Lead' }] }) })).id;
  // the draft is a private draft; the held one was published (so erasure keeps it for the DPO)
  const draftState = JSON.parse(raw.exec('SELECT state FROM refs WHERE id = ?', draft).toArray()[0].state);
  raw.exec('UPDATE refs SET state = ? WHERE id = ?', JSON.stringify({ ...draftState, draft: true }), draft);
  raw.exec("UPDATE refs SET status = 'published' WHERE id = ?", held);
  raw.exec("INSERT OR REPLACE INTO revisions (id, revision, data, author, at) VALUES (?, 7, ?, ?, '2026-12-01T00:00:00Z')", listed, raw.exec('SELECT data FROM refs WHERE id = ?', listed).toArray()[0].data, SUBJECT);
  raw.exec("UPDATE refs SET updated_by = ? WHERE id = ?", SUBJECT, other);
  lib.invite('atlas', { email: SUBJECT, reason: 'manual', projectId: 'P-9', title: 'Update please', tenant: T1, source: 'six-month scan' }); // the six-month scan is a system caller
  lib.invite('atlas', { email: 'olga@mantu.com', reason: 'manual', projectId: 'P-10', title: 'Other person', tenant: T1, source: 'sent by ' + SUBJECT }); // a system caller: only it may name a source
  lib.recorded(() => {
    lib.log(listed, 'olga@mantu.com', 'note', 'shared with ' + SUBJECT);
    lib.log('library', 'olga@mantu.com', 'asked', 'ask ' + SUBJECT + ' about it');
    lib.log('library', 'olga@mantu.com', 'asked', 'ask ' + 'xsam.subject@mantu.com.au' + ' about it'); // a longer address that merely contains the subject's
    lib.log(foreign, 'tess@other.com', 'note', 'other tenant mentions ' + SUBJECT);
  });
  // old rows for the retention sweep: an unsubmitted draft and a long-withdrawn story (tenant T1), one of the other tenant
  const stale = (id, status, state, tenant) => raw.exec(`INSERT INTO refs (id, owner, local_id, title, status, revision, content_hash, practice, industry, country, manager_email, members, quality_score, created_at, updated_at, updated_by, next_review, merged_into, data, state, embedding, tenant)
    VALUES (?, 'olga@mantu.com', ?, ?, ?, 1, 'h', '', 'Insurance', 'France', '', ',', 50, '2019-01-01T00:00:00Z', '2020-01-01T00:00:00Z', 'x', '2027-01-01T00:00:00Z', NULL, ?, ?, NULL, ?)`,
  id, 'l-' + id, 'Old ' + id, status, JSON.stringify(JSON.parse(raw.exec('SELECT data FROM refs WHERE id = ?', other).toArray()[0].data)), JSON.stringify({ ...state, tenant }), tenant);
  stale('old-draft', 'in_review', { draft: true }, T1);
  stale('old-withdrawn', 'withdrawn', { withdrawn: true }, T1);
  stale('old-draft-t2', 'in_review', { draft: true }, T2);
  for (let i = 0; i < extraStories; i++) stale('bulk' + i, 'published', {}, T1);
  for (let i = 0; i < extraAudit; i++) lib.recorded(() => lib.log('bulk-note', 'person' + (i % 7) + '@mantu.com', 'edit', 'd' + i));
  lib.reindexAll();
  return { sam, draft, held, listed, managed, other, foreign };
}

const TABLES = [
  ['refs', 'id', 'id, owner, local_id, title, status, revision, content_hash, members, manager_email, updated_by, merged_into, data, state, tenant'],
  ['revisions', 'id, revision', 'id, revision, author, data'],
  ['invitations', 'id', 'id, email, project_id, reason, status, source, tenant'],
  ['audit', 'seq', "id, actor, action, detail, (tombstone IS NOT NULL AND tombstone != '') AS proof"], // no seq or at: the order of independent erasures is not part of the contract
  ['erasure_holds', 'id', 'kind, entity, reason, status, tenant'],
  ['erasure_log', 'id', 'counts'],
  ['ref_terms', 'term, id', 'term, id'],
  ['ref_tags', 'tenant, kind, pub, value, id', 'tenant, kind, pub, value, id, n'],
  ['ref_index', 'id', 'id, terms'],
  ['consent_receipts', 'rowid', 'subject, purpose, granted, at'],
];
// Rows as plain text. Erasure tokens are random, so each is replaced by a label made from everything it appears in (its rows with every
// token blanked): the same data always gets the same labels, whatever order the tokens were drawn in. With strip, every token is just 'erased:X'.
export function dump(raw, { strip = false } = {}) {
  const out = {};
  for (const [table, order, cols] of TABLES) {
    let rows;
    try { rows = raw.exec(`SELECT ${cols} FROM ${table} ORDER BY ${order}`).toArray(); } catch { continue; }
    out[table] = rows.map(r => JSON.stringify(r));
  }
  const TOKEN = /erased:[0-9a-f]{12}/g;
  const blank = s => s.replace(TOKEN, 'erased:X');
  const label = new Map();
  if (!strip) {
    const owned = new Map();
    for (const lines of Object.values(out)) for (const line of lines) for (const t of new Set(line.match(TOKEN) || [])) { if (!owned.has(t)) owned.set(t, []); owned.get(t).push(blank(line)); }
    for (const [t, lines] of owned) label.set(t, 'erased:' + createHash('sha1').update(lines.sort().join('\n')).digest('hex').slice(0, 8));
  }
  for (const [table, lines] of Object.entries(out)) {
    out[table] = lines.map(l => strip ? blank(l) : l.replace(TOKEN, t => label.get(t)));
    if (table === 'audit') out[table].sort();
  }
  return out;
}
export const normalize = value => { const seen = new Map(); return JSON.parse(JSON.stringify(value).replace(/erased:[0-9a-f]{12}/g, t => { if (!seen.has(t)) seen.set(t, 'erased:T' + (seen.size + 1)); return seen.get(t); })); };
