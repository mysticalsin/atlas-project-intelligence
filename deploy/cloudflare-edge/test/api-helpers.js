// Test-only helpers for ATL-124a: a real entraVerifier with generated keys, a memorySql Library with synthetic
// stories (published, draft, other tenant), tokens for delegated and app-only callers, and a fake DO storage for ratelimit.js.
import { Library, sqlOf } from './hold.js';
import { memorySql } from './sqlite.js';
import * as profile from '../src/profile.js';
import * as outreach from '../src/outreach.js';
import { entraVerifier } from '../src/entra.js';
import { consume } from '../src/ratelimit.js';
import { makeKey, sign, claims, fakeFetch, TID, TID2, OID, CLIENT, NOW } from './entra-helpers.js';

export { TID, TID2, OID, CLIENT, NOW };
export const APP_CLIENT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
export const OID2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const ORIGIN = 'https://atlas.example.test';
export const KEY = await makeKey('api-kid');

export const ENV = Object.freeze({
  ORIGIN, IDENTITY_SOURCE: 'entra', ENTRA_TENANTS: TID, ENTRA_CLIENT_ID: CLIENT,
  ATLAS_ADMIN_ROLES: 'ATLAS.Admin', ATLAS_PRESALES_ROLES: 'ATLAS.Presales', ATLAS_REVIEWER_ROLES: 'ATLAS.Reviewer',
});

export const makeVerifier = (over = {}) => entraVerifier({ fetch: fakeFetch({ [TID]: [KEY], [TID2]: [KEY] }), now: () => NOW, tenants: [TID], audiences: [CLIENT], ...over });

export const delegated = (over = {}) => sign(KEY, claims({ scp: 'Atlas.Read', idtyp: 'user', roles: [], ...over }));
export const appToken = (over = {}) => sign(KEY, claims({ idtyp: 'app', azp: APP_CLIENT, roles: ['ATLAS.Api.Read'], preferred_username: undefined, name: undefined, ...over }));

// Fixed-window counters in a Map, shaped like Durable Object storage, driven by the real ratelimit.consume.
export function limiter() {
  const m = new Map();
  const storage = { get: async keys => new Map(keys.map(k => [k, m.get(k)]).filter(([, v]) => v)), put: async o => { for (const [k, v] of Object.entries(o)) m.set(k, v); }, delete: async ks => { for (const k of ks) m.delete(k); } };
  const calls = [];
  const fn = async ({ key, bucket, max, windowMs, now }) => { calls.push({ key, bucket, max, windowMs }); return consume(storage, [{ bucket, max, windowMs }], { now: now ?? NOW, subj: key }); };
  fn.calls = calls; fn.map = m;
  return fn;
}

const REF = {
  title: 'Template', stage: 'Production', sector: 'Insurance', consultant: { name: 'Alex', role: 'Data engineer' }, client: { name: 'Zebracorp', location: 'Lyon', contact: 'Head' },
  details: { projectId: 'PRJ-1', country: 'France', start: '2024-03', end: '2024-11', teamSize: 6, teamRoles: ['Data engineer'], technologies: ['Python'], deliverables: ['Routing model'], serviceLines: ['Data & AI'], consultants: [], links: [] },
  answers: ['Zebracorp had claims bouncing between three teams, slowing payouts for customers across the region.', 'I designed and built the routing model and ran the pilot with two teams.',
    'We compared rules against a model, chose the model, and kept a manual fallback for edge cases.', 'Triage fell from 40 to 12 minutes per claim according to the operations dashboard.',
    'Operations dashboard export v3, before and after quarters.', 'Any insurer or service desk with manual routing and a measurable queue would benefit.'],
  validation: { manager: { name: 'Sam', email: 'manager@mantu.com' }, managerStaff: false },
};

// Stories: pub1, pub2 (published, TID); draft1 (in_review, TID); other1 (published, TID2).
export async function seededLibrary() {
  const sql = memorySql();
  let t = 0;
  const lib = new Library(sql, { now: () => new Date(Date.UTC(2026, 8, 27, 0, 0, t++)).toISOString(), auditKey: 'api', complete: async () => '' });
  profile.ensure(lib); outreach.ensure(lib);
  const base = await lib.upsert({ email: 'seed@mantu.com', role: 'user', tenant: TID, tenantEnforced: true }, { localId: 'seed', reference: REF });
  const raw = sqlOf(lib).exec('SELECT * FROM refs WHERE id = ?', base.id).toArray()[0];
  const state0 = JSON.parse(raw.state), data0 = JSON.parse(raw.data), rw = sqlOf(lib);
  rw.exec('DELETE FROM refs WHERE id = ?', base.id);
  const rows = [['pub1', 'Alpha claims triage', 'published', TID], ['pub2', 'Beta fraud scoring', 'published', TID], ['draft1', 'Gamma draft routing', 'in_review', TID], ['other1', 'Delta other tenant routing', 'published', TID2]];
  for (const [id, title, status, tenant] of rows) {
    const data = { ...data0, title }, state = { ...state0, tenant, sharedWith: [] };
    rw.exec(`INSERT INTO refs (id, owner, local_id, title, status, revision, content_hash, practice, industry, country, manager_email, members, quality_score, created_at, updated_at, updated_by, next_review, merged_into, data, state, embedding, tenant)
      VALUES (?, ?, ?, ?, ?, 1, ?, 'data_ai', 'Insurance', 'France', '', ',', 80, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z', 'x', '2027-01-01T00:00:00Z', NULL, ?, ?, NULL, ?)`,
    id, 'seed@mantu.com', 'l-' + id, title, status, 'h-' + id, JSON.stringify(data), JSON.stringify(state), tenant);
  }
  lib.reindexAll();
  return lib;
}
export const asUser = (role, tenant = TID, email = 'x@mantu.com') => ({ email, role, tenant, tenantEnforced: true });

export const req = (path, { method = 'GET', token, body, headers = {} } = {}) =>
  new Request(ORIGIN + path, { method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
