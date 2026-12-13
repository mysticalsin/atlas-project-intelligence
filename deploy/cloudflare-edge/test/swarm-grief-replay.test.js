// Grief swarm regression: every saved crash seed (test/swarm-seeds/grief/*.json) is replayed against a freshly booted
// dev/local-server.mjs (the real edge handle(), the real Library on a file-backed node:sqlite database), and a short fixed-seed fuzz
// runs on top. Oracle: test/swarm-grief-cases.js judge() (no 500, no untyped 5xx, no hang over 10 s, no transport error, no 2xx
// past a missing identity, Origin, CSRF token or admin role). The long run is dev/grief-fuzz.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { caseFor, runCase, tenantMapper, REF } from './swarm-grief-cases.js';
import http from 'node:http';

const HERE = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.join(HERE, '..'), SEEDS = path.join(HERE, 'swarm-seeds/grief');
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once('error', rej); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
async function start(extra = []) {
  const port = await freePort(), db = path.join(os.tmpdir(), `grief-replay-${process.pid}-${port}.sqlite`);
  const child = spawn(process.execPath, ['--no-warnings', path.join(ROOT, process.env.GRIEF_TARGET || 'dev/local-server.mjs'), '--port', String(port), '--db', db, ...extra], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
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
      const files = fs.readdirSync(SEEDS).filter(f => f.endsWith('.json') && !f.startsWith('body-')).sort(); // body-* are handler-level seeds (swarm-grief-bodies.test.js)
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

// Memory: floods sent chunked (no Content-Length) must not be held whole by the target. Before the fix the dev target buffered every body
// before handle() ran, so 6 concurrent 64 MB floods grew it by over a gigabyte; now the Worker's bounded readers decide and the rest is discarded.
function floodPost(base, path, mb, headers) {
  return new Promise(resolve => {
    const u = new URL(base), piece = Buffer.alloc(65536, 0x78); let left = mb * 16, stopped = false;
    const req = http.request({ host: u.hostname, port: u.port, method: 'POST', path, headers, agent: false }, res => { stopped = true; res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', () => { stopped = true; resolve(0); });
    const pump = () => { while (left > 0 && !stopped) { left--; if (!req.write(piece)) { req.once('drain', pump); return; } } req.end(); };
    pump();
  });
}
test('grief memory: concurrent chunked 64 MB floods stay bounded on the local target', { timeout: 120000 }, async () => {
  const s = await start();
  try {
    const st = async () => (await (await fetch(s.base + '/__loadgen/stats')).json()).rssMB;
    const base = await st(); let peak = base, polling = true;
    const poll = (async () => { while (polling) { peak = Math.max(peak, await st()); await new Promise(r => setTimeout(r, 50)); } })();
    const csrf = (await (await fetch(s.base + '/api/bootstrap', { headers: { 'x-atlas-dev-user': 'alice@mantu.com' } })).json()).csrf;
    const h = { 'x-atlas-dev-user': 'alice@mantu.com', Origin: s.base, 'X-Atlas-CSRF': csrf, 'Content-Type': 'application/json' };
    const codes = await Promise.all([...Array(3)].flatMap(() => [floodPost(s.base, '/api/library', 64, h), floodPost(s.base, '/api/consent', 64, h)]));
    polling = false; await poll; peak = Math.max(peak, await st());
    assert.ok(codes.every(c => c === 413), `every flood is refused as too large: ${codes}`);
    assert.ok(peak - base < 300, `rss grew ${peak - base} MB (base ${base}, peak ${peak})`);
  } finally { await stop(s); }
});

// Isolation oracle (tenant mode): a story is readable by its creator, never by an identity the target puts in another tenant. The oracle's own
// positive control: told that every identity is its own tenant, it must flag the creator's own (legitimate) 200.
test('grief tenant oracle: cross-tenant story reads are refused, and the oracle is not vacuous', { timeout: 120000 }, async () => {
  const T = '11111111-1111-4111-8111-111111111111', s = await start(['--tenant', T, '--tenants', '3']);
  try {
    const tenantOf = tenantMapper(T, 3), users = ['alice@mantu.com', 'bob@mantu.com', 'carol@mantu.com', 'dave@mantu.com', 'erin@mantu.com', 'frank@mantu.com'];
    const owner = users[0], stranger = users.find(u => tenantOf(u) !== tenantOf(owner)), neighbour = users.slice(1).find(u => tenantOf(u) === tenantOf(owner));
    assert.ok(stranger, 'some identity lands in another tenant');
    const step = (user, method, path, body) => ({ method, path, user, role: 'user', csrf: 'auto', origin: 'auto', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : null, repeat: 1 });
    const kase = { steps: [step(owner, 'POST', '/api/library', { localId: 'iso', reference: REF() }), step(owner, 'GET', '/api/library/{id}'), step(stranger, 'GET', '/api/library/{id}'),
      step(stranger, 'POST', '/api/library/{id}/withdraw', { reason: 'x' }), step(stranger, 'GET', '/api/library/{id}/revisions/1'), ...(neighbour ? [step(neighbour, 'GET', '/api/library/{id}')] : [])] };
    assert.deepEqual((await runCase(s.base, kase, { tenantOf })).failures.map(f => f.reason), []);
    const control = await runCase(s.base, { steps: kase.steps.slice(0, 2) }, { tenantOf: u => 'tenant-of-' + u + Math.random() });
    assert.equal(control.failures.length, 1, 'the oracle flags a 2xx it is told is cross-tenant');
    assert.match(control.failures[0].reason, /cross-tenant 2xx/);
  } finally { await stop(s); }
});

// The seeds are the regression: a seed that exists only as an ignored file passes here and is missing (ENOENT) on every clean checkout.
// Every seed on disk must be tracked by git and not matched by an ignore rule. Skipped only outside a git checkout (an export).
test('grief replay seeds are committed, not ignored', t => {
  const git = (...a) => spawnSync('git', a, { cwd: ROOT, encoding: 'utf8' });
  if (git('rev-parse', '--is-inside-work-tree').stdout.trim() !== 'true') return t.skip('not a git checkout');
  const onDisk = fs.readdirSync(SEEDS).filter(f => f.endsWith('.json')).sort();
  assert.ok(onDisk.length >= 11, 'all grief seeds are present');
  const rel = path.relative(ROOT, SEEDS);
  const tracked = git('ls-files', '--', rel).stdout.split('\n').filter(Boolean).map(f => path.basename(f)).sort();
  assert.deepEqual(tracked, onDisk, 'every seed on disk is tracked by git');
  assert.equal(git('check-ignore', '-q', '--no-index', path.join(rel, onDisk[0])).status, 1, 'the seed directory is not ignored');
});
