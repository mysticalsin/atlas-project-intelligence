// ATL-82 kernel benchmark inside workerd, the Workers runtime. Adoption decisions use this one: Node's V8 is older than the
// Workers one and ran the JS filter about 1.5x slower, which would overstate every WASM win. Dev tool: never deployed; the
// only network use is 127.0.0.1.
//   node dev/kernel-bench-workerd.mjs --workerd /path/to/node_modules/workerd/bin/workerd [--quick] [--json] [--port 18791]
// Copies src/, dev/ and the wasm into a temp directory, writes a workerd config that embeds every module (the .wasm as a
// compiled-wasm module, the way wrangler bundles it), starts workerd, requests / once, prints the table.
import { mkdtempSync, mkdirSync, cpSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import { table } from './kernel-bench-core.mjs';

const argv = process.argv.slice(2), arg = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
const bin = arg('--workerd') || process.env.ATLAS_WORKERD_BIN, port = Number(arg('--port') || 18791), quick = argv.includes('--quick');
if (!bin) { console.error('give --workerd <path to the workerd binary> (or ATLAS_WORKERD_BIN)'); process.exit(2); }
const edge = join(dirname(fileURLToPath(import.meta.url)), '..'), dir = mkdtempSync(join(tmpdir(), 'atlas-kbench-'));
try {
  // Embed only the modules the benchmark imports (src/ also holds modules that need files outside src/).
  const { readFileSync } = await import('node:fs'), names = [], seen = new Set(), queue = ['dev/kernel-bench-core.mjs'];
  while (queue.length) {
    const file = queue.pop(); if (seen.has(file)) continue; seen.add(file);
    mkdirSync(join(dir, dirname(file)), { recursive: true }); cpSync(join(edge, file), join(dir, file));
    if (file.endsWith('.wasm')) { names.push([file, 'wasm']); continue; }
    names.push([file, 'esModule']);
    for (const m of readFileSync(join(edge, file), 'utf8').matchAll(/(?:from|import\()\s*'(\.[^']+)'/g)) queue.push(join(dirname(file), m[1]));
  }
  writeFileSync(join(dir, 'entry.js'), `import { runBench } from './dev/kernel-bench-core.mjs';
export default { fetch(req) { const quick = new URL(req.url).searchParams.get('quick') === '1'; return Response.json({ ua: navigator.userAgent, rows: runBench({ quick }) }); } };\n`);
  names.unshift(['entry.js', 'esModule']); // the first module is the worker's main module
  const mods = names.map(([n, kind]) => `    (name = "${n}", ${kind} = embed "${n}")`).join(',\n');
  writeFileSync(join(dir, 'config.capnp'), `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (services = [(name = "main", worker = .w)], sockets = [(name = "http", address = "127.0.0.1:${port}", http = (), service = "main")]);
const w :Workerd.Worker = (modules = [\n${mods}\n  ], compatibilityDate = "2025-09-01", compatibilityFlags = ["nodejs_compat"]);\n`);
  const version = execFileSync(bin, ['--version']).toString().trim();
  const child = spawn(bin, ['serve', join(dir, 'config.capnp')], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stderr.on('data', d => { log += d; }); child.stdout.on('data', d => { log += d; });
  try {
    let res = null;
    for (let i = 0; i < 40 && !res; i++) { await new Promise(r => setTimeout(r, 250)); try { res = await fetch(`http://127.0.0.1:${port}/?quick=${quick ? 1 : 0}`); } catch { /* not listening yet */ } }
    if (!res || !res.ok) throw new Error('workerd did not answer: ' + (res ? res.status : 'no connection') + '\n' + log);
    const { ua, rows } = await res.json();
    console.log(argv.includes('--json') ? JSON.stringify(rows, null, 1) : table(rows, `${version} (${ua})`));
  } finally { child.kill(); }
} finally { rmSync(dir, { recursive: true, force: true }); }
