// Dead-code guard for the edge Worker (swarm/deadcode). Every export of deploy/cloudflare-edge/src, of the test helpers (test/*.js that are not
// *.test.js) and of the dev tools (dev/**/*.mjs) must be used: by its own module, or named
// by another code, test, dev or tooling file of the repository. Markdown does not count (a doc naming a function is not a caller).
// The list of dead exports found on main is kept as replay seeds; each must stay gone, or stay on the KEPT list with its reason.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { forAll } from './prop.js';

const EDGE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.join(EDGE, '..', '..');
const SEEDS = JSON.parse(readFileSync(path.join(EDGE, 'test/fixtures/swarm-seeds/deadcode/dead-exports-5974738.json'), 'utf8')).seeds;

// Exports with no caller that are kept on purpose. Each one is a decision for Tony, not dead weight (see the seed file).
export const KEPT = new Map(SEEDS.filter(s => s.kept).map(s => [s.file + '#' + s.name, s.kept]));

// The names a module exports. Handles `export [default] [async] function[*] X`, `export const|let|var|class X` (also `const a = 1, b = 2`
// on one line is out of scope: the edge source never does it) and `export { a, b as c }` without `from`.
export function exportedNames(src) {
  const names = new Set();
  for (const m of src.matchAll(/export\s+(?:default\s+)?(?:async\s+)?(?:function\s*\*?|const|let|var|class)\s*([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  for (const m of src.matchAll(/export\s*\{([^}]*)\}(?!\s*from)/g)) {
    for (const part of m[1].split(',')) { const n = part.trim().split(/\s+as\s+/).pop().trim(); if (n) names.add(n); }
  }
  return names;
}

const tokens = src => src.match(/[A-Za-z_$][\w$]*/g) || [];
const SCAN = ['deploy', 'src', 'tests', 'scripts', 'tools', 'atlas_voice', 'build.py', 'Makefile'];
const SKIP = new Set(['node_modules', '.git', '.wrangler', '__pycache__', '.venv', 'fixtures']);
const TEXT = /\.(m?js|cjs|py|sh|json|jsonc|go|rs|html|toml|command)$|^Makefile$/;
function walk(p, out) {
  if (!existsSync(p)) return out;
  if (statSync(p).isDirectory()) { for (const n of readdirSync(p)) if (!SKIP.has(n)) walk(path.join(p, n), out); }
  else if (TEXT.test(path.basename(p))) out.push(p);
  return out;
}

// identifier -> number of files (other than the defining one) that name it, and per-module token counts.
function index() {
  const files = SCAN.flatMap(s => walk(path.join(ROOT, s), []));
  const where = new Map(), own = new Map();
  for (const f of files) {
    const seen = new Set(tokens(readFileSync(f, 'utf8')));
    for (const t of seen) { let s = where.get(t); if (!s) where.set(t, s = new Set()); s.add(f); }
  }
  const modules = [...walk(path.join(EDGE, 'src'), []).filter(f => /\.js$/.test(f)),
    ...readdirSync(path.join(EDGE, 'test')).filter(n => /\.js$/.test(n) && !/\.test\.js$/.test(n)).map(n => path.join(EDGE, 'test', n)),
    ...walk(path.join(EDGE, 'dev'), []).filter(f => /\.mjs$/.test(f))];
  for (const f of modules) {
    const counts = new Map();
    for (const t of tokens(readFileSync(f, 'utf8'))) counts.set(t, (counts.get(t) || 0) + 1);
    own.set(f, counts);
  }
  return { where, own, modules };
}

export function deadExports() {
  const { where, own, modules } = index(), dead = [];
  for (const f of modules) {
    const rel = path.relative(EDGE, f).split(path.sep).join('/');
    for (const n of exportedNames(readFileSync(f, 'utf8'))) {
      const usedHere = (own.get(f).get(n) || 0) > 1; // more than the declaration itself
      const usedElsewhere = [...(where.get(n) || [])].some(g => g !== f);
      if (!usedHere && !usedElsewhere) dead.push(rel + '#' + n);
    }
  }
  return dead.sort();
}

test('exportedNames finds every generated export form and nothing else', async () => {
  const FORMS = [n => `export function ${n}() {}`, n => `export async function ${n}(a) { return a; }`, n => `export function* ${n}() {}`,
    n => `export const ${n} = 1;`, n => `export let ${n} = 2;`, n => `export class ${n} {}`, n => `export default function ${n}() {}`, n => `const ${n} = 3;\nexport { ${n} };`];
  const NOISE = [n => `const ${n} = 4;`, n => `function ${n}() {}`, n => `// export function ${n}q is mentioned`, n => `export { ${n} } from './other.js';`];
  await forAll('exportedNames is exact', r => {
    const used = new Set(), name = () => { let n; do n = r.pick(['a', 'b', 'Q', '_', '$']) + r.string('abcXYZ019_$', 0, 8); while (used.has(n)); used.add(n); return n; };
    const exp = r.array(() => [name(), r.int(0, FORMS.length - 1)], 0, 6), noise = r.array(() => [name(), r.int(0, NOISE.length - 1)], 0, 4);
    return { exp, noise, order: r.shuffle([...exp.map(([n, i]) => FORMS[i](n)), ...noise.map(([n, i]) => NOISE[i](n))]) };
  }, ({ exp, noise, order }) => {
    const got = exportedNames(order.join('\n'));
    for (const [n] of exp) assert.ok(got.has(n), 'missed export ' + n);
    for (const [n, i] of noise) if (i !== 2) assert.ok(!got.has(n), 'invented export ' + n); // form 2 is a comment whose name differs (n + 'q', a letter no generated name uses)
    for (const [n, i] of noise) if (i === 2) assert.ok(!got.has(n));
    assert.equal(got.size, exp.length + noise.filter(([, i]) => i === 2).length);
  }, { seed: 0x5eadc0de, runs: 300 });
});

test('no edge export is dead, apart from the KEPT decisions', () => {
  const dead = deadExports();
  const unexpected = dead.filter(d => !KEPT.has(d));
  assert.deepEqual(unexpected, [], 'Dead exports (delete them, or add a KEPT seed with a reason): ' + unexpected.join(', '));
  // A KEPT entry that gained a caller must leave the list, so the list never hides a live export.
  for (const k of KEPT.keys()) assert.ok(dead.includes(k), k + ' is used now: remove it from KEPT in the seed file');
});

test('replay: every dead export found on main stays deleted, or stays KEPT with a reason', () => {
  for (const s of SEEDS) {
    const src = readFileSync(path.join(EDGE, s.file), 'utf8');
    if (s.kept) { assert.ok(exportedNames(src).has(s.name), s.name + ' was kept for a decision but is gone: update the seed'); continue; }
    assert.ok(!exportedNames(src).has(s.name), s.file + ' still exports ' + s.name);
    assert.ok(!new RegExp('(?<![\\w$])' + s.name.replace(/\$/g, '\\$') + '(?![\\w$])').test(src), s.file + ' still names ' + s.name);
  }
});
