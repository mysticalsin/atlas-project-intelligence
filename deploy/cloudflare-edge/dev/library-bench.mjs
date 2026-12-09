// Library query benchmark (ATL-77): seeds one in-memory SQLite Library (the same harness the edge tests use,
// test/sqlite.js) with a large synthetic dataset and times the hot paths. Dev tool: never deployed, no network.
//
// Usage (from deploy/cloudflare-edge):
//   node dev/library-bench.mjs                      # this checkout's ../src, markdown table then JSON
//   node dev/library-bench.mjs --json               # JSON only
//   node dev/library-bench.mjs --src /path/to/old/deploy/cloudflare-edge/src   # compare an older commit
//   BENCH_STORIES=2000 BENCH_AUDIT=20000 BENCH_PROFILES=1000 node dev/library-bench.mjs   (these are the defaults)
//
// Operations: upsert (one audited write), list for a non-owner manager, GET /:id (get), scanStale, retention sweep.
// "sql" is the number of sql.exec calls the operation made. Timings are wall-clock ms on this machine; compare runs
// made back to back. The seeded audit chain is built directly with contentCommit and rowHash, so seeding does not
// pay the per-write verification this benchmark measures.
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const arg = name => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined; };
const SRC = path.resolve(arg('--src') || path.join(HERE, '..', 'src'));
const imp = async name => import(pathToFileURL(path.join(SRC, name)).href);
const { memorySql } = await import(pathToFileURL(path.join(HERE, '..', 'test', 'sqlite.js')).href);
const { Library } = await imp('library.js');
const chain = await imp('audit-chain.js');
const profile = await imp('profile.js');
const retention = await imp('retention.js');

const N_STORIES = Number(process.env.BENCH_STORIES || 2000);
const N_AUDIT = Number(process.env.BENCH_AUDIT || 20000);
const N_PROFILES = Number(process.env.BENCH_PROFILES || 1000);
const KEY = 'bench-key';
const T1 = '11111111-1111-4111-8111-111111111111', T2 = '22222222-2222-4222-8222-222222222222', T3 = '33333333-3333-4333-8333-333333333333';
const TENANTS = [T1, T1, T2, T3];

const raw = memorySql();
let statements = 0;
const sql = { exec: (...a) => { statements++; return raw.exec(...a); }, transactionSync: fn => raw.transactionSync(fn), statementTail: raw.statementTail };
let clock = 0;
const now = () => new Date(Date.UTC(2026, 8, 27, 0, 0, clock++)).toISOString();
const REVIEW = JSON.stringify({ score: 90, client_value_clear: true, issues: [], recommendations: [], summary: 'Strong.' });
const lib = new Library(sql, { now, auditKey: KEY, complete: async () => REVIEW });

const REF = (title = 'Claims triage') => ({ title, stage: 'Production', sector: 'Insurance', consultant: { name: 'Alex', role: 'Data engineer' },
  client: { name: 'Zebracorp', location: 'Lyon', contact: 'Head of Claims' },
  details: { projectId: 'PRJ-1', country: 'France', start: '2024-03', end: '2024-11', teamSize: 6, teamRoles: ['Data engineer'], technologies: ['Python'], deliverables: ['Routing model'], serviceLines: ['Data & AI'], consultants: [], links: [] },
  answers: ['Zebracorp had claims bouncing between three teams, slowing payouts for customers across the region.', 'I designed and built the routing model and ran the pilot with two teams.',
    'We compared rules against a model, chose the model, and kept a manual fallback for edge cases.', 'Triage fell from 40 to 12 minutes per claim according to the operations dashboard.',
    'Operations dashboard export v3, before and after quarters.', 'Any insurer or service desk with manual routing and a measurable queue would benefit.'],
  validation: { manager: { name: 'Sam', email: 'manager@mantu.com' }, managerStaff: false } });
const user = (email, role = 'user') => ({ email, role, tenant: T1, tenantEnforced: true });
const MANAGER = user('manager@mantu.com');

// ---- seed ----
const seedStarted = performance.now();
const template = await lib.upsert(user('owner0@mantu.com'), { localId: 'seed', reference: REF() });
const base = raw.exec('SELECT * FROM refs WHERE id = ?', template.id).toArray()[0];
const baseState = JSON.parse(base.state);
raw.transactionSync(() => {
  for (let i = 0; i < N_STORIES; i++) {
    const tenant = TENANTS[i % TENANTS.length];
    const state = JSON.stringify({ ...baseState, tenant });
    const data = JSON.stringify({ ...JSON.parse(base.data), title: 'Story ' + i, details: { ...JSON.parse(base.data).details, projectId: 'PRJ-' + (i % 300) } });
    raw.exec(`INSERT INTO refs (id, owner, local_id, title, status, revision, content_hash, practice, industry, country, manager_email, members, quality_score, created_at, updated_at, updated_by, next_review, merged_into, data, state, embedding, tenant)
      VALUES (?, ?, ?, ?, 'published', 1, ?, '', '', '', '', ',', 90, ?, ?, ?, ?, NULL, ?, ?, NULL, ?)`,
      'story' + i, `Owner${i % 250}@Mantu.com`.toLowerCase(), 'l' + i, 'Story ' + i, 'h' + i, '2026-01-01T00:00:00Z', `2026-0${1 + (i % 9)}-01T00:00:${String(i % 60).padStart(2, '0')}Z`, 'x',
      i % 10 === 0 ? '2026-01-01T00:00:00Z' : '2027-01-01T00:00:00Z', data, state, tenant);
  }
});
profile.ensure(lib);
lib.recorded(() => {});
raw.transactionSync(() => {
  for (let i = 0; i < N_PROFILES; i++) {
    raw.exec('INSERT INTO profiles (subject, tenant, email, edits, signin, consents, created_at, updated_at, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      `owner${i % 250}@mantu.com`, [T1, T2, T3, ''][Math.floor(i / 250) % 4] + (i >= 1000 ? 'x' + i : ''), `alias${i}@mantu.com`, '{}', '{}', '{}', '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z', '2026-02-01T00:00:00Z');
  }
  // the manager is the directory-trusted manager of 20 owners
  for (let i = 0; i < 20; i++) raw.exec("INSERT INTO manager_trust (owner, email, source, tenant, at) VALUES (?, 'manager@mantu.com', 'directory', ?, ?)", `owner${i}@mantu.com`, T1, '2026-01-01T00:00:00Z');
  // bulk audit rows, chained from the real head. Old rows for personal actors so the retention sweep has work.
  const head = raw.exec('SELECT seq, hash FROM audit WHERE hash IS NOT NULL ORDER BY seq DESC LIMIT 1').toArray()[0];
  let prev = head.hash, seq = Number(head.seq);
  const cols = raw.exec("SELECT name FROM pragma_table_info('audit')").toArray().map(r => r.name);
  const withTenant = cols.includes('tenant');
  for (let i = 0; i < N_AUDIT; i++) {
    seq++;
    const id = i % 3 === 0 ? 'library' : 'story' + (i % N_STORIES), at = i % 2 ? '2019-01-01T00:00:00Z' : '2026-06-01T00:00:00Z';
    const row = { seq, id, actor: i % 2 ? 'person' + (i % 40) + '@mantu.com' : 'atlas', action: 'edit', at, detail: 'd' + i, tenant: TENANTS[i % TENANTS.length], prev_hash: prev };
    const commit = chain.contentCommit(KEY, row, withTenant);
    const hash = chain.rowHash(prev, { id, action: 'edit', at, commit });
    if (withTenant) raw.exec('INSERT INTO audit (seq, id, actor, action, at, detail, tenant, prev_hash, hash, "commit", tombstone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', seq, id, row.actor, 'edit', at, row.detail, row.tenant, prev, hash, commit, '');
    else raw.exec('INSERT INTO audit (seq, id, actor, action, at, detail, prev_hash, hash, "commit", tombstone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', seq, id, row.actor, 'edit', at, row.detail, prev, hash, commit, '');
    prev = hash;
  }
});
// ATL-101: the bulk audit rows above bypass the checkpoint, like a database that grew under an older build. Drop the
// checkpoint row (absent on the old src) so the first measured write rebuilds it with one full walk, as production does once.
try { raw.exec('DELETE FROM audit_checkpoint'); } catch { /* the old src has no checkpoint table */ }
const seedMs = performance.now() - seedStarted;
if (!chain.verifyChain(raw, KEY, '').ok) throw new Error('the seeded chain does not verify');

// ---- measure ----
async function measure(name, fn, repeats = 3) {
  const times = [];
  let count = 0;
  for (let i = 0; i < repeats; i++) {
    const before = statements, t0 = performance.now();
    await fn(i);
    times.push(performance.now() - t0);
    count = statements - before;
  }
  times.sort((a, b) => a - b);
  return { op: name, ms: Math.round(times[Math.floor(times.length / 2)] * 10) / 10, sql: count };
}
const results = [];
// the first write after the seed pays the one-time full walk (new src) or its usual full walks (old src); not part of the timings
await lib.upsert(user('owner1@mantu.com'), { localId: 'bench-warm', reference: REF('Bench warm') });
results.push(await measure('upsert (audited write)', i => lib.upsert(user('owner1@mantu.com'), { localId: 'bench-' + i, reference: REF('Bench ' + i) })));
results.push(await measure('list, non-owner manager', () => lib.list(MANAGER)));
results.push(await measure('get /:id (manager)', () => lib.get(MANAGER, 'story0')));
if (typeof lib.dailyChain === 'function') results.push(await measure('nightly full verify (dailyChain)', () => lib.dailyChain(), 1));
results.push(await measure('scanStale', () => lib.scanStale(MANAGER), 1));
results.push(await measure('retention sweep', () => retention.sweep(lib, { tenant: T1 }), 1));
const out = { src: SRC, stories: N_STORIES, audit: N_AUDIT, profiles: N_PROFILES, seedMs: Math.round(seedMs), results };
if (!process.argv.includes('--json')) {
  console.log(`| operation | ms | sql statements |\n|---|---|---|`);
  for (const r of results) console.log(`| ${r.op} | ${r.ms} | ${r.sql} |`);
  console.log('');
}
console.log(JSON.stringify(out));
