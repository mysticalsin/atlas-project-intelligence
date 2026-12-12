// Grief swarm regression: every saved crash seed (test/fixtures/swarm-seeds/grief/*.json) is replayed against a freshly booted
// dev/local-server.mjs (the real edge handle(), the real Library on a file-backed node:sqlite database), and a short fixed-seed fuzz
// runs on top. Oracle: test/swarm-grief-cases.js judge() (no 500, no untyped 5xx, no hang over 10 s, no transport error, no 2xx
// past a missing identity, Origin, CSRF token or admin role). The long run is dev/grief-fuzz.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { caseFor, runCase } from './swarm-grief-cases.js';

const HERE = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.join(HERE, '..'), SEEDS = path.join(HERE, 'fixtures/swarm-seeds/grief');
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once('error', rej); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
async function start(extra = []) {
  const port = await freePort(), db = path.join(os.tmpdir(), `grief-replay-${process.pid}-${port}.sqlite`);
  const child = spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'dev/local-server.mjs'), '--port', String(port), '--db', db, ...extra], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', d => { log += d; }); child.stderr.on('data', d => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { try { await fetch(base + '/__loadgen/stats'); return { base, child, log: () => log }; } catch { await new Promise(r => setTimeout(r, 100)); } }
  child.kill(); throw new Error('local-server did not start: ' + log);
}
const stop = s => new Promise(r => { if (s.child.exitCode !== null) return r(); s.child.once('exit', r); s.child.kill('SIGTERM'); });

for (const [label, extra] of [['synthetic', []], ['tenant', ['--tenant', '11111111-1111-4111-8111-111111111111', '--tenants', '3']]]) {
  test(`grief seeds replay clean on the local target (${label} mode)`, { timeout: 180000 }, async () => {
    const s = await start(extra);
    try {
      const files = fs.readdirSync(SEEDS).filter(f => f.endsWith('.json')).sort();
      assert.ok(files.length >= 4, 'seed fixtures are present');
      for (const f of files) {
        const kase = JSON.parse(fs.readFileSync(path.join(SEEDS, f), 'utf8'));
        const { failures } = await runCase(s.base, kase, { timeoutMs: 10000 });
        assert.deepEqual(failures.map(x => x.reason), [], `seed ${f} still crashes the target`);
      }
      assert.equal(s.child.exitCode, null, 'the target is still up');
    } finally { await stop(s); }
  });
}

test('grief fixed-seed fuzz: 120 hostile journeys, zero crashes', { timeout: 300000 }, async () => {
  const s = await start();
  try {
    const crashes = [], csrfCache = new Map();
    for (let i = 0; i < 120; i++) {
      const seed = (777 + Math.imul(i, 0x9e3779b1)) >>> 0;
      const { failures } = await runCase(s.base, caseFor(seed), { timeoutMs: 10000, csrfCache });
      if (failures.length) crashes.push({ seed, reasons: failures.map(x => x.reason) });
    }
    assert.deepEqual(crashes, [], 'replay any of these with caseFor(seed)');
    const stats = await (await fetch(s.base + '/__loadgen/stats')).json();
    assert.ok(stats.rssMB < 1500, `rss ${stats.rssMB} MB`);
  } finally { await stop(s); }
});
