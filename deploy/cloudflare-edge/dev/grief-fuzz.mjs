// DEV ONLY. Grief swarm fuzzer: boots dev/local-server.mjs on loopback (or uses --target, loopback only) and throws hostile cases
// (test/swarm-grief-cases.js) at every route. A crash (see judge()) is saved as a replay seed JSON under --out. The server process is
// also watched: a death, an RSS over --max-rss MB, or a hang over --timeout ms is a crash.
// Once a crash is fixed, keep its seed in test/swarm-seeds/grief/ (committed, replayed by test/swarm-grief-replay.test.js). Not under
// test/fixtures/: that directory is gitignored, so a seed there passes locally and is missing on every clean checkout.
//
//   node dev/grief-fuzz.mjs [--cases 5000] [--seed 1] [--concurrency 16] [--timeout 10000] [--max-rss 1500] [--out DIR] [--target URL] [--tenant <uuid>]
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { caseFor, runCase, tenantMapper } from '../test/swarm-grief-cases.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2), arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const CASES = Number(arg('--cases', 5000)), SEED = Number(arg('--seed', 1)), CONC = Number(arg('--concurrency', 16)), TIMEOUT = Number(arg('--timeout', 10000));
const MAX_RSS = Number(arg('--max-rss', 1500)), OUT = arg('--out', path.join(process.env.TMPDIR || os.tmpdir(), 'grief-seeds')), TENANT = arg('--tenant', ''), TENANTS = Number(arg('--tenants', 1));
const tenantOf = tenantMapper(TENANT, TENANTS);
let TARGET = arg('--target', '');
if (TARGET && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(TARGET)) throw new Error('grief-fuzz: loopback targets only.');
fs.mkdirSync(OUT, { recursive: true });

const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once('error', rej); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
let child = null, log = '', died = null;
async function boot() {
  const port = await freePort(), db = path.join(process.env.TMPDIR || os.tmpdir(), `grief-${process.pid}-${port}.sqlite`);
  child = spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'dev/local-server.mjs'), '--port', String(port), '--db', db, ...(TENANT ? ['--tenant', TENANT, '--tenants', String(TENANTS)] : [])], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', d => { log = (log + d).slice(-20000); }); child.stderr.on('data', d => { log = (log + d).slice(-20000); });
  child.once('exit', (code, sig) => { died = { code, sig }; });
  TARGET = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { try { await fetch(TARGET + '/__loadgen/stats'); return; } catch { await new Promise(r => setTimeout(r, 100)); } }
  throw new Error('local-server did not start: ' + log);
}
if (!TARGET) await boot();

const crashes = []; let done = 0, maxRss = 0, next = 0;
const save = (seed, failures, extra = {}) => {
  const file = path.join(OUT, `seed-${seed}.json`);
  fs.writeFileSync(file, JSON.stringify({ seed, reasons: failures.map(f => (f.at >= 0 ? `step ${f.at}: ` : '') + f.reason), ...caseFor(seed), ...extra }, null, 1));
  crashes.push({ seed, reasons: failures.map(f => f.reason) });
};
const monitor = setInterval(async () => {
  try { const s = await (await fetch(TARGET + '/__loadgen/stats')).json(); maxRss = Math.max(maxRss, s.rssMB); if (s.rssMB > MAX_RSS) { console.error(`memory blow-up: rss ${s.rssMB} MB`); save(next - 1, [{ reason: `memory: rss ${s.rssMB} MB` }]); } } catch { /* down */ }
}, 1000);
const t0 = Date.now();
async function worker() {
  const csrfCache = new Map();
  for (;;) {
    if (died) return;
    const i = next++; if (i >= CASES) return;
    const seed = (SEED + Math.imul(i, 0x9e3779b1)) >>> 0;
    let out, kase;
    try { kase = caseFor(seed); out = await runCase(TARGET, kase, { timeoutMs: TIMEOUT, csrfCache, tenantOf }); } catch (e) { out = { failures: [{ reason: 'runner threw: ' + (e?.message || e) }] }; }
    if (died) out.failures.push({ reason: `server died: ${JSON.stringify(died)}` });
    if (out.failures.length) { save(seed, out.failures); console.error(`crash seed ${seed}: ${out.failures.map(f => f.reason).join(' | ').slice(0, 300)}`); }
    if (++done % 500 === 0) console.log(`${done}/${CASES} cases, ${crashes.length} crashing, ${Math.round(done / ((Date.now() - t0) / 1000))} cases/s`);
  }
}
await Promise.all(Array.from({ length: CONC }, worker));
clearInterval(monitor);
let final = {}; try { final = await (await fetch(TARGET + '/__loadgen/stats')).json(); } catch { /* down */ }
const summary = { cases: done, crashing: crashes.length, seeds: crashes.map(c => c.seed), seconds: Math.round((Date.now() - t0) / 1000), maxRssMB: Math.max(maxRss, final.rssMB || 0), http: final.http, died, out: OUT };
console.log(JSON.stringify(summary, null, 1));
if (died) console.error(log.slice(-4000));
if (child && !died) { await new Promise(r => { child.once('exit', r); child.kill('SIGTERM'); }); } // SIGTERM: the server deletes its scratch database
process.exit(crashes.length ? 1 : 0);
