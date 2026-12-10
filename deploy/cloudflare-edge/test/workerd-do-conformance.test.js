// The Library on a real Durable Object. test/do-conformance-scenario.js runs on node:sqlite and inside a SQLite-backed
// Durable Object in workerd (through Miniflare); the two digests must be equal. This closes the status log's
// "not verified on a real Durable Object" items for the SQL itself (ATL-103 index, ATL-106 erasure and slices, DSAR pages,
// retention). It does not cover Cloudflare's hosted limits, latency or alarms on the real network.
// Needs a workerd install with Miniflare: ATLAS_WORKERD_ROOT=<dir with node_modules/workerd and node_modules/miniflare>
// (any recent version; the version is printed). Without one the test skips, like the other workerd proofs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { memorySql } from './sqlite.js';
import { runScenario } from './do-conformance-scenario.js';
import { locateWorkerd } from './workerd-bin.js';

const EDGE = join(dirname(fileURLToPath(import.meta.url)), '..');
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"](\.{1,2}\/[^'"]+)['"]/g;

// Every module the scenario reaches, by static relative import, with its Miniflare type.
function modulesFrom(entry) {
  const seen = new Set(), list = [], queue = [entry];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (file.endsWith('.wasm')) { list.push({ type: 'CompiledWasm', path: file, contents: readFileSync(file) }); continue; }
    if (file.endsWith('.json')) { list.push({ type: 'Text', path: file, contents: readFileSync(file, 'utf8') }); continue; }
    const text = readFileSync(file, 'utf8');
    list.push({ type: 'ESModule', path: file, contents: text });
    for (const m of text.matchAll(IMPORT)) queue.push(join(dirname(file), m[1]));
  }
  return list;
}

const ENTRY = `import { DurableObject } from 'cloudflare:workers';
import { runScenario } from './do-conformance-scenario.js';
export class Probe extends DurableObject {
  async fetch() {
    const storage = this.ctx.storage;
    const sql = { exec: (q, ...p) => storage.sql.exec(q, ...p), transactionSync: fn => storage.transactionSync(fn) };
    try { return Response.json({ ok: true, out: await runScenario(sql) }); }
    catch (e) { return Response.json({ ok: false, error: String(e && e.stack || e) + ' code=' + (e && e.code) }); }
  }
}
export default { fetch(req, env) { return env.PROBE.get(env.PROBE.idFromName('conformance')).fetch(req); } };
`;

const comparable = out => JSON.parse(JSON.stringify(out));

test('the Library scenario gives the same digest on node:sqlite and on a real Durable Object (workerd)', async (t) => {
  const found = locateWorkerd();
  const mfPath = found && join(found.root, 'node_modules/miniflare/dist/src/index.js');
  if (!found || !existsSync(mfPath)) { t.skip('workerd with Miniflare is not installed; set ATLAS_WORKERD_ROOT'); return; }
  const version = spawnSync(found.bin, ['--version'], { encoding: 'utf8' });
  t.diagnostic('workerd ' + String(version.stdout || version.stderr).trim());

  const local = comparable(await runScenario(memorySql()));

  const { Miniflare } = createRequire(import.meta.url)(mfPath);
  const entryPath = join(EDGE, 'test', '__do_conformance_entry.js');
  const modules = modulesFrom(join(EDGE, 'test', 'do-conformance-scenario.js'));
  modules.unshift({ type: 'ESModule', path: entryPath, contents: ENTRY });
  const modulesByName = {};
  for (const m of modules) modulesByName[relative(EDGE, m.path)] = m.type === 'ESModule' ? { type: 'esm', contents: m.contents } : m.type === 'Text' ? { type: 'text', contents: m.contents } : { type: 'wasm', contents: m.contents };
  const mf = new Miniflare({
    enableDevRegistry: false, // no registry file under the home folder; one isolated instance
    workers: [{
      config: {
        name: 'conformance',
        compatibilityDate: '2025-09-01',
        compatibilityFlags: ['nodejs_compat'],
        manifest: { mainModule: relative(EDGE, entryPath), modules: modulesByName },
        exports: { Probe: { type: 'durable-object', storage: 'sqlite' } },
        env: { PROBE: { type: 'durable-object', worker: 'conformance', exportName: 'Probe' } },
      },
    }],
  });
  try {
    const res = await mf.dispatchFetch('http://conformance.local/');
    const body = await res.json();
    assert.equal(body.ok, true, body.error);
    const real = comparable(body.out);
    // Schema first, so a difference in an index or trigger reads clearly.
    assert.deepEqual(real.schema, local.schema);
    assert.deepEqual(real, local);
    assert.ok(real.eraseJob.slices > 1, 'the erase-audit job ran in slices');
    assert.ok(real.retention.slices > 1, 'the retention sweep ran in slices');
    assert.ok(real.list.admin.pages > 1, 'list walked several keyset pages');
  } finally {
    await mf.dispose();
  }
});
