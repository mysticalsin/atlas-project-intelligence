// ATL-114 problem B micro-bench: nanoseconds per Library.exec on a constant statement (the SQL text guard runs on every one).
// Run from deploy/cloudflare-edge: node dev/exec-bench.mjs. Dev tool: never deployed, no network. The SQLite call itself is
// included in every figure, so the guard's share is the difference between the cached and the uncached run of this file.
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const { memorySql } = await import(pathToFileURL(path.join(HERE, '..', 'test', 'sqlite.js')).href);
const { Library } = await import(pathToFileURL(path.join(HERE, '..', 'src', 'library.js')).href);
const lib = new Library(memorySql(), { now: () => '2026-12-09T00:00:00.000Z', auditKey: 'bench' });
const N = Number(process.env.N || 100000);
const STATEMENTS = {
  read: 'SELECT id, title, status FROM refs WHERE id = ?',
  join: "SELECT r.id FROM refs r INDEXED BY refs_t_upd_id WHERE lower(COALESCE(r.tenant, '')) = ? AND r.merged_into IS NULL ORDER BY r.updated_at DESC, r.id DESC LIMIT 50",
};
const out = {};
for (const [name, q] of Object.entries(STATEMENTS)) {
  for (let i = 0; i < 2000; i++) lib.rows(q, 'x'); // warm up
  const t = process.hrtime.bigint();
  for (let i = 0; i < N; i++) lib.exec(q, 'x');
  out[name] = Math.round(Number(process.hrtime.bigint() - t) / N);
}
// The write path: a recorded write of one housekeeping-free statement is guarded the same way.
const t = process.hrtime.bigint();
for (let i = 0; i < N / 10; i++) lib.recorded(() => lib.exec('UPDATE refs SET title = title WHERE id = ?', 'x'));
out.recordedWrite = Math.round(Number(process.hrtime.bigint() - t) / (N / 10));
console.log(JSON.stringify({ nsPerExec: out, n: N }));
