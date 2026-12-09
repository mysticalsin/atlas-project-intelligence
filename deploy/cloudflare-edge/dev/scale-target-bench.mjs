// ATL-100: prototype of the target read/write shapes (not ATLAS code): compact refs with indexes, paged list, facets, FTS5,
// manager scope by join, and an incremental audit append+verify of only the tail since a checkpoint.
import { DatabaseSync } from 'node:sqlite';
import { createHmac, createHash } from 'node:crypto';
const N = Number(process.env.N || 200000), A = Number(process.env.A || 1000000), OWNERS = 100000;
const db = new DatabaseSync(process.env.DB || ':memory:');
const t = (name, fn, reps = 5) => { const xs = []; let r; for (let i = 0; i < reps; i++) { const s = performance.now(); r = fn(i); xs.push(performance.now() - s); } xs.sort((a, b) => a - b); console.log(JSON.stringify({ op: name, ms_median: +xs[Math.floor(reps / 2)].toFixed(2), rows: Array.isArray(r) ? r.length : r })); };
db.exec(`CREATE TABLE refs (id TEXT PRIMARY KEY, tenant TEXT, owner TEXT, title TEXT, status TEXT, practice TEXT, country TEXT, industry TEXT, quality INTEGER, updated_at TEXT, next_review TEXT, summary TEXT);
CREATE INDEX refs_t_upd ON refs(tenant, updated_at DESC); CREATE INDEX refs_t_status_upd ON refs(tenant, status, updated_at DESC);
CREATE INDEX refs_t_owner ON refs(tenant, owner, updated_at DESC); CREATE INDEX refs_t_review ON refs(tenant, next_review);
CREATE TABLE manager_trust (tenant TEXT, email TEXT, owner TEXT, PRIMARY KEY (tenant, email, owner));
CREATE VIRTUAL TABLE refs_fts USING fts5(title, summary, content='refs', content_rowid='rowid');
CREATE TABLE audit (seq INTEGER PRIMARY KEY, id TEXT, actor TEXT, action TEXT, at TEXT, detail TEXT, prev_hash TEXT, hash TEXT, "commit" TEXT);
CREATE INDEX audit_id_seq ON audit(id, seq); CREATE INDEX audit_actor ON audit(actor);
CREATE TABLE audit_checkpoint (id INTEGER PRIMARY KEY CHECK (id = 1), seq INTEGER, head TEXT, verified_at TEXT);`);
const T = 't1', C = ['France', 'Brazil', 'Canada', 'Vietnam', 'Colombia'], P = ['Data & AI', 'Cloud', 'PMO', 'Cyber', 'Engineering'], ST = ['published', 'published', 'published', 'draft', 'in_review'];
const words = 'claims triage routing insurer bank migration cloud data platform pricing model risk supply chain retail energy grid telecom churn fraud onboarding'.split(' ');
db.exec('BEGIN');
const ins = db.prepare('INSERT INTO refs VALUES (?,?,?,?,?,?,?,?,?,?,?,?)'), insf = db.prepare('INSERT INTO refs_fts(rowid, title, summary) VALUES (?,?,?)');
for (let i = 0; i < N; i++) {
  const s = Array.from({ length: 60 }, (_, k) => k < 4 ? words[(i * 7 + k * 13) % words.length] : 'w' + ((i * 2654435761 + k * 40503) % 5000)).join(' ');
  const r = ins.run('s' + i, T, 'owner' + (i % OWNERS) + '@mantu.com', 'Story ' + i + ' ' + words[i % words.length], ST[i % 5], P[i % 5], C[i % 5], 'Insurance', 50 + (i % 50), new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString(), new Date(Date.UTC(2026, 0, 1) + i * 120000).toISOString(), s);
  insf.run(Number(r.lastInsertRowid), 'Story ' + i, s);
}
for (let i = 0; i < 20; i++) db.prepare('INSERT INTO manager_trust VALUES (?,?,?)').run(T, 'manager@mantu.com', 'owner' + i + '@mantu.com');
// audit chain with real HMAC (node:crypto stands in for a WebCrypto/native hash; ATLAS uses a pure-JS SHA-256)
const KEY = 'k'; let prev = '0'.repeat(64);
const insA = db.prepare('INSERT INTO audit VALUES (?,?,?,?,?,?,?,?,?)');
for (let i = 1; i <= A; i++) {
  const row = [i, 's' + (i % N), 'person' + (i % 5000) + '@mantu.com', 'edit', '2026-06-01T00:00:00Z', 'd' + i, prev];
  const commit = createHmac('sha256', KEY).update(JSON.stringify(row)).digest('hex');
  const hash = createHash('sha256').update(JSON.stringify([prev, row[1], 'edit', row[4], commit])).digest('hex');
  insA.run(...row.slice(0, 6), prev, hash, commit); prev = hash;
}
db.prepare('INSERT INTO audit_checkpoint VALUES (1, ?, ?, ?)').run(A, prev, '2026-12-09');
db.exec('COMMIT');
const pc = db.prepare('PRAGMA page_count').get().page_count * db.prepare('PRAGMA page_size').get().page_size;
console.log(JSON.stringify({ N, A, dbBytes: pc }));
t('list page 50 (tenant, newest)', () => db.prepare('SELECT id, title, status, practice, country, quality, updated_at FROM refs WHERE tenant = ? ORDER BY updated_at DESC LIMIT 50').all(T));
t('list page 50 filtered status+country', () => db.prepare('SELECT id, title FROM refs WHERE tenant = ? AND status = ? AND country = ? ORDER BY updated_at DESC LIMIT 50').all(T, 'published', 'Brazil'));
t('list deep page (offset 10000 by keyset)', () => db.prepare('SELECT id, title FROM refs WHERE tenant = ? AND updated_at < ? ORDER BY updated_at DESC LIMIT 50').all(T, '2026-03-01T00:00:00Z'));
t('facets GROUP BY status,practice,country (full tenant)', () => db.prepare('SELECT status, practice, country, COUNT(*) n FROM refs WHERE tenant = ? GROUP BY 1,2,3').all(T));
t('manager scope page (join trust)', () => db.prepare('SELECT r.id, r.title FROM manager_trust m JOIN refs r ON r.tenant = m.tenant AND r.owner = m.owner WHERE m.tenant = ? AND m.email = ? ORDER BY r.updated_at DESC LIMIT 50').all(T, 'manager@mantu.com'));
t('manager scope page (IN owners, owner index)', () => db.prepare('SELECT r.id, r.title FROM refs r INDEXED BY refs_t_owner WHERE r.tenant = ? AND r.owner IN (SELECT owner FROM manager_trust WHERE tenant = ? AND email = ?) ORDER BY r.updated_at DESC LIMIT 50').all(T, T, 'manager@mantu.com'));
t('fts5 search top 50 (selective terms)', () => db.prepare("SELECT r.id, r.title FROM (SELECT rowid, rank FROM refs_fts WHERE refs_fts MATCH ? ORDER BY rank LIMIT 200) f JOIN refs r ON r.rowid = f.rowid WHERE r.tenant = ? LIMIT 50").all('w17 AND w404', T));
t('fts5 search top 50 (common term)', () => db.prepare("SELECT r.id, r.title FROM (SELECT rowid, rank FROM refs_fts WHERE refs_fts MATCH ? ORDER BY rank LIMIT 200) f JOIN refs r ON r.rowid = f.rowid WHERE r.tenant = ? LIMIT 50").all('claims', T));
t('stale due batch 100 (index)', () => db.prepare('SELECT id FROM refs WHERE tenant = ? AND next_review < ? LIMIT 100').all(T, '2026-02-01T00:00:00Z'));
t('audit lines for one story (index)', () => db.prepare('SELECT seq, actor, action FROM audit WHERE id = ? ORDER BY seq DESC LIMIT 100').all('s7'));
t('DSAR rows for one actor (index)', () => db.prepare('SELECT seq FROM audit WHERE actor = ?').all('person42@mantu.com'));
// incremental append: read checkpoint, verify tail since checkpoint (k rows), append one row, move checkpoint
let k = 0;
t('audited append + tail verify (checkpoint O(1))', () => {
  db.exec('BEGIN');
  const cp = db.prepare('SELECT seq, head FROM audit_checkpoint WHERE id = 1').get();
  const tail = db.prepare('SELECT * FROM audit WHERE seq > ? ORDER BY seq').all(cp.seq); // rows since the checkpoint (0 here)
  const last = db.prepare('SELECT seq, hash FROM audit ORDER BY seq DESC LIMIT 1').get();
  if (last.seq !== cp.seq + tail.length || (tail.length === 0 && last.hash !== cp.head)) throw new Error('tail mismatch');
  const seq = last.seq + 1, row = [seq, 's1', 'atlas', 'edit', '2026-12-09T00:00:00Z', 'x' + (k++), last.hash];
  const commit = createHmac('sha256', KEY).update(JSON.stringify(row)).digest('hex');
  const hash = createHash('sha256').update(JSON.stringify([last.hash, 's1', 'edit', row[4], commit])).digest('hex');
  insA.run(...row.slice(0, 6), last.hash, hash, commit);
  db.prepare('UPDATE audit_checkpoint SET seq = ?, head = ? WHERE id = 1').run(seq, hash);
  db.exec('COMMIT'); return 1;
}, 21);
// full verify with node:crypto for comparison with the pure-JS walk
t('full verify, node:crypto, 1 pass', () => {
  let p = '0'.repeat(64), n = 0;
  for (const r of db.prepare('SELECT seq, id, actor, action, at, detail, prev_hash, hash, "commit" FROM audit ORDER BY seq').iterate()) {
    if (r.prev_hash !== p) throw new Error('link ' + r.seq);
    const c = createHmac('sha256', KEY).update(JSON.stringify([r.seq, r.id, r.actor, r.action, r.at, r.detail, r.prev_hash])).digest('hex');
    if (c !== r.commit) throw new Error('commit ' + r.seq);
    p = r.hash; n++;
  }
  return n;
}, 1);
