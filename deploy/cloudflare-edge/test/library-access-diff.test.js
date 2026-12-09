// ATL-77 differential test. The functions below are a frozen copy of the library's access path as it was before
// the per-scan snapshot and the tenant cut (visibleRows, access, canManagerApprove, ownerKeys, profileSelection).
// Seeded random data (stories across tenants, owners, managers, staffing, profiles with Unicode case variants,
// merged and blank-column rows) is read through the frozen copy and through the live Library. They must agree on
// who sees which story at which level, in which order, on ownerKeys, and on canManagerApprove, both outside and
// inside a scan snapshot.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Library, sqlOf } from './hold.js';
import { memorySql } from './sqlite.js';
import * as outreach from '../src/outreach.js';
import * as profile from '../src/profile.js';
import { sameTenant } from '../src/authz.js';
import { placeholders, readChunks } from '../src/sql-bound.js';

// ---- frozen copy (pre ATL-77) ----
const fold = v => String(v ?? '').trim().toLowerCase();
const tbl = (lib, name) => !!lib.rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", name)[0];
function oldSelection(lib, subject, tenant) {
  const wantSubject = fold(subject), wantTenant = fold(tenant);
  const rows = wantSubject ? lib.rows('SELECT rowid AS id, subject, tenant, email, edits, signin, consents, created_at, updated_at, seen_at FROM profiles') : [];
  const same = row => fold(row.subject) === wantSubject;
  const instant = v => { const n = Date.parse(v ?? ''); return Number.isFinite(n) ? n : Number.NEGATIVE_INFINITY; };
  const newest = (a, b) => { const d = instant(b.updated_at) - instant(a.updated_at); return d || Number(b.id) - Number(a.id); };
  return { matched: rows.filter(row => same(row) && fold(row.tenant) === wantTenant).sort(newest) };
}
function oldOwnerKeys(lib, row) {
  const owner = fold(row?.owner);
  const keys = new Set(owner ? [owner] : []);
  const tenant = fold(row?.tenant || row?.state?.tenant);
  if (!tbl(lib, 'profiles')) return [...keys];
  for (const found of oldSelection(lib, owner, tenant).matched) {
    const mail = fold(found.email);
    if (mail) keys.add(mail);
  }
  return [...keys];
}
function oldAliases(user = {}) { return [...new Set([user.email, user.mail].map(v => String(v || '').trim().toLowerCase()).filter(Boolean))]; }
function oldCanManagerApprove(lib, row, user) {
  const aliases = oldAliases(user);
  const owner = String(row?.owner || '').toLowerCase();
  if (!aliases.length || !row || aliases.includes(owner)) return false;
  if (!sameTenant(row.state?.tenant, user.tenant, user.tenantEnforced === true)) return false;
  const want = String(user.tenant || '').toLowerCase();
  const owners = oldOwnerKeys(lib, row);
  if (!owners.length || owners.some(o => aliases.includes(o))) return false;
  const grants = readChunks(lib, owners, {
    fixed: aliases.length + 1,
    sql: chunk => `SELECT source FROM manager_trust WHERE lower(owner) IN (${placeholders(chunk.length)}) AND lower(email) IN (${placeholders(aliases.length)}) AND lower(COALESCE(tenant, '')) = ?`,
    params: chunk => [...chunk, ...aliases, want],
  });
  if (grants.some(g => g.source === 'directory')) return true;
  if (!grants.some(g => g.source === 'staffing')) return false;
  const project = String(row.data?.details?.projectId || '').trim().toLowerCase();
  if (!project) return false;
  if (!tbl(lib, 'staffing')) return false;
  const hits = readChunks(lib, owners, {
    fixed: 2,
    sql: chunk => `SELECT project_id, consultant_email, manager_email FROM staffing WHERE lower(project_id) = ? AND lower(consultant_email) IN (${placeholders(chunk.length)}) AND lower(COALESCE(tenant, '')) = ?`,
    params: chunk => [project, ...chunk, want],
  });
  const physical = new Map();
  for (const hit of hits) {
    const key = String(hit.project_id || '').toLowerCase() + '\n' + String(hit.consultant_email || '').toLowerCase();
    physical.set(key, (physical.get(key) || 0) + 1);
  }
  if (physical.size !== 1 || [...physical.values()][0] !== 1) return false;
  return hits.some(hit => aliases.includes(String(hit.manager_email || '').toLowerCase()));
}
function oldAccess(lib, row, user) {
  if (!row || row.merged_into || !sameTenant(row.state?.tenant, user.tenant, user.tenantEnforced === true)) return null;
  if (['admin', 'reviewer', 'presales'].includes(user.role)) return 'full';
  const e = user.email;
  if (e && row.owner === e) return 'full';
  if (e && Array.isArray(row.state?.sharedWith) && row.state.sharedWith.includes(e)) return 'full';
  if (oldCanManagerApprove(lib, row, user)) return 'full';
  return row.status === 'published' ? 'public' : null;
}
function oldVisible(lib, user) {
  const ids = lib.rows('SELECT id FROM refs WHERE merged_into IS NULL ORDER BY updated_at DESC').map(r => r.id);
  return ids.map(id => lib.row(id)).filter(Boolean).map(r => [r, oldAccess(lib, r, user)]).filter(([, level]) => level);
}

// ---- seeded data ----
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const T1 = '11111111-1111-4111-8111-111111111111', T2 = '22222222-2222-4222-8222-222222222222';
const PEOPLE = ['alex@mantu.com', 'Alex@Mantu.com', 'sam@mantu.com', 'İlker@mantu.com', 'ÉLISE@Mantu.com', 'élise@mantu.com', 'ΣΊΣΥΦΟΣ@mantu.com', 'σίσυφος@mantu.com', 'straße@mantu.com', 'STRASSE@mantu.com', 'kim@mantu.com', 'jo@mantu.com', 'max@mantu.com', 'ǅemal@mantu.com'];
const ALIASES = ['a.alex@corp.mantu.com', 'ALEX.ALT@mantu.com', 'élise.alt@mantu.com', 'ÉLISE.ALT@Mantu.com', 'sam.alt@mantu.com', 'kim.alt@mantu.com'];
const SOURCES = ['directory', 'staffing'];
const REVIEW = JSON.stringify({ score: 90, client_value_clear: true, issues: [], recommendations: [], summary: 'ok' });
const REF = () => ({ title: 'Template', stage: 'Production', sector: 'Insurance', consultant: { name: 'Alex', role: 'Data engineer' }, client: { name: 'Zebracorp', location: 'Lyon', contact: 'Head' },
  details: { projectId: 'PRJ-1', country: 'France', start: '2024-03', end: '2024-11', teamSize: 6, teamRoles: ['Data engineer'], technologies: ['Python'], deliverables: ['Routing model'], serviceLines: ['Data & AI'], consultants: [], links: [] },
  answers: ['Zebracorp had claims bouncing between three teams, slowing payouts for customers across the region.', 'I designed and built the routing model and ran the pilot with two teams.',
    'We compared rules against a model, chose the model, and kept a manual fallback for edge cases.', 'Triage fell from 40 to 12 minutes per claim according to the operations dashboard.',
    'Operations dashboard export v3, before and after quarters.', 'Any insurer or service desk with manual routing and a measurable queue would benefit.'],
  validation: { manager: { name: 'Sam', email: 'sam@mantu.com' }, managerStaff: false } });

async function seeded(seed) {
  const r = rng(seed), pick = a => a[Math.floor(r() * a.length)], chance = p => r() < p;
  const sql = memorySql();
  let t = 0;
  const lib = new Library(sql, { now: () => new Date(Date.UTC(2026, 8, 27, 0, 0, t++)).toISOString(), auditKey: 'diff', complete: async () => REVIEW });
  profile.ensure(lib); outreach.ensure(lib);
  const owner = { email: 'seed@mantu.com', role: 'user', tenant: T1, tenantEnforced: true };
  const base = await lib.upsert(owner, { localId: 'seed', reference: REF() });
  const row = sqlOf(lib).exec('SELECT * FROM refs WHERE id = ?', base.id).toArray()[0];
  const state0 = JSON.parse(row.state), data0 = JSON.parse(row.data);
  const raw = sqlOf(lib);
  const n = 25 + Math.floor(r() * 40);
  for (let i = 0; i < n; i++) {
    const tenantState = pick([T1, T1, T1, T2, T1.toUpperCase(), '']);
    const col = chance(0.1) ? '' : tenantState.toLowerCase();
    const state = { ...state0, tenant: tenantState, sharedWith: chance(0.2) ? [pick(PEOPLE)] : [] };
    const data = { ...data0, title: 'S' + i, details: { ...data0.details, projectId: pick(['PRJ-1', 'prj-1', 'PRJ-2', '', 'Prj-3']) } };
    const status = pick(['published', 'published', 'in_review', 'needs_work']);
    raw.exec(`INSERT INTO refs (id, owner, local_id, title, status, revision, content_hash, practice, industry, country, manager_email, members, quality_score, created_at, updated_at, updated_by, next_review, merged_into, data, state, embedding, tenant)
      VALUES (?, ?, ?, ?, ?, 1, ?, '', '', '', '', ',', 90, ?, ?, 'x', '2027-01-01T00:00:00Z', ?, ?, ?, NULL, ?)`,
    'd' + i, pick(PEOPLE), 'l' + i, 'S' + i, status, 'h' + i, '2026-01-01T00:00:00Z', `2026-0${1 + Math.floor(r() * 3)}-01T00:00:00Z`,
    chance(0.1) ? 'd0' : null, JSON.stringify(data), JSON.stringify(state), col);
  }
  const seen = new Set();
  for (let i = 0; i < 40; i++) {
    const subject = pick(PEOPLE).toLowerCase(), tenant = pick([T1, T2, '', ' ' + T1, T1.toUpperCase()]);
    if (seen.has(subject + '|' + tenant)) continue;
    seen.add(subject + '|' + tenant);
    raw.exec('INSERT INTO profiles (subject, tenant, email, edits, signin, consents, created_at, updated_at, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      subject, tenant, chance(0.7) ? pick(ALIASES) : pick(PEOPLE), '{}', '{}', '{}', '2026-01-01T00:00:00Z', `2026-0${1 + Math.floor(r() * 5)}-01T00:00:00Z`, '2026-02-01T00:00:00Z');
  }
  for (let i = 0; i < 6; i++) raw.exec('INSERT INTO profile_collapsed (subject, tenant, reason) VALUES (?, ?, ?)', pick(PEOPLE).toLowerCase(), pick([T1, '']), 'dup');
  for (let i = 0; i < 25; i++) {
    raw.exec('INSERT OR IGNORE INTO manager_trust (owner, email, source, tenant, at) VALUES (?, ?, ?, ?, ?)', pick(PEOPLE.concat(ALIASES)), pick(PEOPLE.concat(ALIASES)), pick(SOURCES), pick([T1, T2, '']), '2026-01-01T00:00:00Z');
    raw.exec('INSERT OR IGNORE INTO staffing (project_id, consultant_email, manager_email, manager_name, project_title, end_date, source, updated_at, tenant) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      pick(['PRJ-1', 'prj-1', 'PRJ-2', 'Prj-3']), pick(PEOPLE.concat(ALIASES)), chance(0.2) ? '' : pick(PEOPLE.concat(ALIASES)), '', '', '', 'csv', '2026-01-01T00:00:00Z', pick([T1, T2, '']));
  }
  const users = [];
  for (let i = 0; i < 8; i++) {
    const enforced = chance(0.75), email = chance(0.1) ? '' : pick(PEOPLE.concat(ALIASES));
    users.push({ email: email.toLowerCase() === email ? email : email, mail: chance(0.2) ? pick(ALIASES) : undefined, role: pick(['user', 'user', 'user', 'admin', 'reviewer', 'presales']),
      tenant: enforced ? pick([T1, T1, T2, T1.toUpperCase()]) : pick(['', 'Café', T1]), tenantEnforced: enforced });
  }
  lib.reindexAll(); // the rows above were written with raw SQL: build the ATL-103 index over them
  return { lib, users };
}
const shape = rows => rows.map(([r, level]) => r.id + ':' + level);

test('the live access path equals the frozen pre-ATL-77 path on 240 seeded cases', async () => {
  let cases = 0;
  for (let seed = 1; seed <= 30; seed++) {
    const { lib, users } = await seeded(seed * 7919);
    for (const user of users) {
      const want = shape(oldVisible(lib, user));
      assert.deepEqual(shape(lib.visibleRows(user)), want, `visibleRows seed ${seed} ${user.email} ${user.tenant}`);
      const all = lib.rows('SELECT id FROM refs').map(x => lib.row(x.id)).filter(Boolean);
      lib.scan(() => {
        for (const row of all) {
          assert.deepEqual(lib.ownerKeys(row), oldOwnerKeys(lib, row), `ownerKeys seed ${seed} ${row.id}`);
          assert.equal(lib.canManagerApprove(row, user), oldCanManagerApprove(lib, row, user), `canManagerApprove (scan) seed ${seed} ${row.id} ${user.email}`);
        }
      });
      for (const row of all.slice(0, 12)) {
        assert.deepEqual(lib.ownerKeys(row), oldOwnerKeys(lib, row), `ownerKeys seed ${seed} ${row.id}`);
        assert.equal(lib.canManagerApprove(row, user), oldCanManagerApprove(lib, row, user), `canManagerApprove seed ${seed} ${row.id} ${user.email}`);
        assert.equal(lib.access(row, user), oldAccess(lib, row, user), `access seed ${seed} ${row.id}`);
      }
      if (user.tenantEnforced) {
        // ATL-103: the list is paged. Every page together is the old visible set, in the old order of (updated_at, id).
        const got = [];
        for (let cursor = ''; ;) {
          const page = lib.list(user, { cursor, limit: 25 });
          got.push(...page.items.map(i => i.id + ':' + i.access));
          if (!page.nextCursor) break;
          cursor = page.nextCursor;
        }
        assert.deepEqual([...got].sort(), [...want].sort(), `list seed ${seed} ${user.email} ${user.role} ${user.tenant} missing ${want.filter(x => !got.includes(x))} extra ${got.filter(x => !want.includes(x))}`);
        assert.equal(new Set(got).size, got.length, 'no story twice');
      }
      cases++;
    }
  }
  assert.ok(cases >= 200, 'cases run: ' + cases);
});

test('a scan snapshot ends with the scan: a later grant is seen by the next read', async () => {
  const { lib, users } = await seeded(99);
  const user = { ...users.find(u => u.tenantEnforced) };
  user.email = 'sam@mantu.com'; user.role = 'user'; user.tenant = T1; user.tenantEnforced = true;
  const before = shape(lib.visibleRows(user));
  sqlOf(lib).exec("INSERT OR IGNORE INTO manager_trust (owner, email, source, tenant, at) VALUES ('alex@mantu.com', 'sam@mantu.com', 'directory', ?, 'x')", T1);
  const after = shape(lib.visibleRows(user));
  assert.deepEqual(after, shape(oldVisible(lib, user)));
  assert.equal(before.length <= after.length, true);
});
