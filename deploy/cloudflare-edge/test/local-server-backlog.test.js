// Grief swarm G7 (open, local load target only): connections that arrive while dev/local-server.mjs is not accepting (an event-loop
// stall) wait in the kernel accept queue. The server now asks for an explicit backlog (--backlog, default 4096), but macOS clamps the
// queue to kern.ipc.somaxconn (128 by default), so past 128 waiting connections the kernel resets the rest. Counterexample measured on
// this Mac: 400 connects while the target was stopped for 1.5 s -> 128 served, 272 ECONNRESET (identical before and after the explicit
// backlog). Raising somaxconn is a system setting outside this repository, and the cause of the 1 s stalls was not profiled, so this
// stays a todo test: it reproduces the counterexample and passes on a host whose somaxconn admits the requested backlog (Linux 5.4+).
// The stall is simulated with SIGSTOP/SIGCONT on the child, so the test needs POSIX signals.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BURST = 400;
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once('error', rej); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });

test(`G7: ${BURST} connections arriving during a 1.5 s target stall are all served`, {
  timeout: 60000, skip: process.platform === 'win32' && 'needs SIGSTOP',
  todo: 'G7 open: macOS kern.ipc.somaxconn (128) caps the accept queue whatever backlog listen() asks; measured 128 served, 272 ECONNRESET',
}, async () => {
  const port = await freePort(), db = path.join(os.tmpdir(), `g7-backlog-${process.pid}-${port}.sqlite`);
  const child = spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'dev/local-server.mjs'), '--port', String(port), '--db', db], { cwd: ROOT, stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`, agent = new http.Agent({ keepAlive: false, maxSockets: Infinity });
  try {
    let up = false;
    for (let i = 0; i < 100 && !up; i++) { try { await fetch(base + '/__loadgen/stats'); up = true; } catch { await new Promise(r => setTimeout(r, 100)); } }
    assert.ok(up, 'the target started');
    child.kill('SIGSTOP');
    const results = [...Array(BURST)].map(() => new Promise(res => {
      const q = http.get(base + '/__loadgen/stats', { agent, timeout: 20000 }, r => { r.resume(); r.on('end', () => res(r.statusCode === 200 ? 'ok' : `http_${r.statusCode}`)); });
      q.on('error', e => res(e.code || 'error')); q.on('timeout', () => { q.destroy(); res('timeout'); });
    }));
    await new Promise(r => setTimeout(r, 1500));
    child.kill('SIGCONT');
    const tally = {};
    for (const r of await Promise.all(results)) tally[r] = (tally[r] || 0) + 1;
    assert.deepEqual(tally, { ok: BURST }, `every queued connection is served: ${JSON.stringify(tally)}`);
  } finally {
    child.kill('SIGCONT'); child.kill('SIGTERM'); agent.destroy();
    for (const f of [db, db + '-wal', db + '-shm']) fs.rmSync(f, { force: true });
  }
});
