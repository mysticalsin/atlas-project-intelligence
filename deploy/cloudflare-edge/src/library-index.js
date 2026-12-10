// ATL-103: pure helpers for the indexed, paged library reads. No SQL handle and no Library here.
// The rule that keeps the paged list safe: SQL only NARROWS the rows that are read (a superset of what a person may
// see); Library.access() and the old per-row predicates still decide every row that is returned.
import { fail } from './util.js';

export const PAGE_DEFAULT = 50;
export const PAGE_MAX = 100;
export const FACET_TTL_MS = 5 * 60 * 1000;
export const TERM_CAP = 150; // distinct search terms stored per story (storage: about 50 bytes each)
export const TERM_LEN = 64;
// The list path never selects the embedding column.
export const COLS = 'r.id, r.owner, r.local_id, r.title, r.status, r.revision, r.content_hash, r.practice, r.industry, r.country, r.manager_email, r.members, r.quality_score, r.created_at, r.updated_at, r.updated_by, r.next_review, r.merged_into, r.data, r.state, r.tenant';

export function pageSize(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return PAGE_DEFAULT;
  return Math.min(PAGE_MAX, Math.floor(n));
}
// The cursor is the sort key of the last row returned: (updated_at, id), newest first. It carries no row content.
export function encodeCursor(updatedAt, id) {
  const bytes = new TextEncoder().encode(JSON.stringify([String(updatedAt ?? ''), String(id ?? '')]));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
export function decodeCursor(text) {
  if (text == null || text === '') return null;
  try {
    const bin = atob(String(text).replaceAll('-', '+').replaceAll('_', '/'));
    const v = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0))));
    if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string') return { u: v[0], id: v[1] };
  } catch { /* falls through to the refusal */ }
  throw Object.assign(fail(400, 'That page cursor is not valid.'), { code: 'BAD_CURSOR' });
}
const keyAfter = (a, b) => (a.u === b.u ? (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) : (a.u < b.u ? 1 : -1)); // newest first

// ---- search terms ----
const WORD = /[^\p{L}\p{N}]+/u;
export function words(text) { return String(text ?? '').toLowerCase().split(WORD).filter(Boolean); }
function leaves(value, out, depth = 0) {
  if (depth > 6 || value == null) return out;
  if (typeof value === 'string') out.push(value);
  else if (typeof value === 'number') out.push(String(value));
  else if (Array.isArray(value)) for (const v of value) leaves(v, out, depth + 1);
  else if (typeof value === 'object') for (const v of Object.values(value)) leaves(v, out, depth + 1);
  return out;
}
// priority: the short structured fields first, then the model view of the story, then the client details.
export function storyTerms(data, modelView) {
  const d = data || {}, det = d.details || {};
  const lead = [d.title, d.report?.headline, d.sector, det.country, det.technologies, det.serviceLines, det.deliverables, d.consultant?.name, d.client && [d.client.name, d.client.location, d.client.contact]];
  const seen = new Set();
  for (const text of [...leaves(lead, []), ...leaves(modelView, [])]) {
    for (const w of words(text)) {
      seen.add(w.length > TERM_LEN ? w.slice(0, TERM_LEN) : w);
      if (seen.size >= TERM_CAP) return [...seen];
    }
  }
  return [...seen];
}
// ATL-106: every address a story carries, lower case, so erasure and the data export find "the stories that name this person"
// by an index instead of reading every story. members, manager_email and updated_by are address columns; the quoted address
// strings in the story data and state cover the listed consultants, the N+1 and the validator. A prefilter only: the caller still
// applies its exact test to each candidate.
const ADDRESS = /"([^"\\\s]{1,200}@[^"\\\s]{1,200})"/g;
export function storyPeople(row) {
  const seen = new Set();
  const add = v => { const t = String(v || '').trim().toLowerCase(); if (t.includes('@') && t.length <= 200) seen.add(t); };
  for (const m of String(row?.members || '').split(',')) add(m);
  add(row?.manager_email); add(row?.updated_by);
  for (const part of [row?.data, row?.state]) {
    let text = '';
    try { text = JSON.stringify(part ?? null); } catch { text = ''; }
    for (const m of text.matchAll(ADDRESS)) { add(m[1]); if (seen.size >= 200) return [...seen]; }
  }
  return [...seen];
}
// A q token matches a stored term by prefix. Returns the [low, high) range of one token.
export function prefixRange(token) {
  const t = token.length > TERM_LEN ? token.slice(0, TERM_LEN) : token;
  return [t, t + '\u{10FFFF}'];
}

// ---- tags (facet and analytics counts, shared-with and legacy lookups) ----
const clean = v => [].concat(v).filter(Boolean).map(String);
// row: a decoded story (Library.row): status is the decoded status, state the stored publication state.
export function storyTags(row) {
  const d = row.data || {}, det = d.details || {}, state = row.state || {};
  const published = row.status === 'published';
  const out = [];
  const add = (kind, values) => { const m = new Map(); for (const v of clean(values)) m.set(v, (m.get(v) || 0) + 1); for (const [v, n] of m) out.push([kind, v, n, published ? 1 : 0]); };
  add('status', row.status);
  add('country', det.country);
  add('industry', d.sector);
  add('practice', d.jev?.primary?.label);
  add('service', det.serviceLines);
  add('tech', det.technologies);
  add('consultant', [d.consultant?.name, ...(det.consultants || []).map(c => c?.name)]);
  add('client', d.client?.name);
  const label = d.jev?.primary?.label;
  if (published && label && det.country) out.push(['cov', String(label) + '\u001f' + String(det.country), 1, 1]);
  for (const e of clean(state.sharedWith)) out.push(['shared', e, 1, 0]);
  if (state.version !== 1) out.push(['legacy', '1', 1, 0]);
  return out;
}

// ---- streams ----
// A stream is one SQL branch that returns rows newest first. Every branch is a superset of the rows a person may see.
// spec: { from, where, params, indexed? }. The page is read with a keyset condition, never OFFSET.
export function streamSql(spec, after, batch) {
  const keyset = after ? ' AND (r.updated_at < ? OR (r.updated_at = ? AND r.id < ?))' : '';
  const params = [...spec.params, ...(after ? [after.u, after.u, after.id] : []), batch];
  return { text: `SELECT ${COLS} FROM ${spec.from} WHERE r.merged_into IS NULL AND ${spec.where}${keyset} ORDER BY r.updated_at DESC, r.id DESC LIMIT ?`, params };
}
// Newest-first merge of several streams, one row per story id, reading each stream lazily in batches.
export function* mergeStreams(read, specs, cursor, batch) {
  const live = specs.map(spec => ({ spec, buf: [], i: 0, more: true, last: cursor }));
  const fill = s => {
    if (s.i < s.buf.length || !s.more) return;
    const q = streamSql(s.spec, s.last, batch);
    s.buf = read(q.text, q.params);
    s.i = 0;
    if (s.buf.length < batch) s.more = false;
    if (s.buf.length) { const t = s.buf[s.buf.length - 1]; s.last = { u: t.updated_at, id: t.id }; }
  };
  for (;;) {
    let best = null;
    for (const s of live) {
      fill(s);
      if (s.i >= s.buf.length) continue;
      const row = s.buf[s.i];
      if (!best || keyAfter({ u: row.updated_at, id: row.id }, { u: best.updated_at, id: best.id }) < 0) best = row;
    }
    if (!best) return;
    for (const s of live) while (s.i < s.buf.length && s.buf[s.i].id === best.id) s.i++;
    yield best;
  }
}
export const isAscii = text => !/[^\x20-\x7e]/.test(String(text ?? ''));
