// Dead-code guard for the edge Worker (swarm/deadcode). Every export of deploy/cloudflare-edge/src, of the test helpers (test/*.js that are not
// *.test.js) and of the dev tools (dev/**/*.mjs) must be used: by its own module, or by another code, test, dev or tooling file of the repository.
// Markdown does not count (a doc naming a function is not a caller), and neither does a comment anywhere.
// Exports are read with the vendored acorn parser, so every declarator, destructuring and default form is seen and nothing in a comment or
// a string is taken for an export. A use is counted like this:
//   own module   an identifier reference in the code (not the declaration itself, not a property key, not a comment or a string);
//   another JS   an identifier token (comments and strings skipped) in a file that also names the module file in a string (an import);
//   other files  (Python, shell, JSON, HTML) the name outside comments, in a file that also names the module file outside comments.
// The list of dead exports found is kept as replay seeds; each must stay gone, or stay on the KEPT list with its reason.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, tokenizer } from './vendor/acorn.mjs';
import { forAll } from './prop.js';

const EDGE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.join(EDGE, '..', '..');
const SEEDS = JSON.parse(readFileSync(path.join(EDGE, 'test/fixtures/swarm-seeds/deadcode/dead-exports-5974738.json'), 'utf8')).seeds;

// Exports with no caller that are kept on purpose. Each one is a decision for Tony, not dead weight (see the seed file).
export const KEPT = new Map(SEEDS.filter(s => s.kept).map(s => [s.file + '#' + s.name, s.kept]));

const ACORN = { ecmaVersion: 'latest', allowHashBang: true, allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true };
const parseModule = src => parse(src, { ...ACORN, sourceType: 'module' });

// Visit every AST node with its parent and the key it hangs from.
function visit(node, fn, parent = null, key = null) {
  if (!node || typeof node.type !== 'string') return;
  fn(node, parent, key);
  for (const k of Object.keys(node)) {
    if (k === 'type' || k === 'start' || k === 'end') continue;
    const v = node[k];
    if (Array.isArray(v)) { for (const c of v) visit(c, fn, node, k); } else if (v && typeof v.type === 'string') visit(v, fn, node, k);
  }
}

// The binding identifiers of a declaration target: `a`, `{ a, k: b, ...c }`, `[a, [b] = [], ...c]`.
function patternIds(p, out = []) {
  if (!p) return out;
  if (p.type === 'Identifier') out.push(p);
  else if (p.type === 'ObjectPattern') for (const q of p.properties) patternIds(q.type === 'RestElement' ? q.argument : q.value, out);
  else if (p.type === 'ArrayPattern') for (const q of p.elements) patternIds(q, out);
  else if (p.type === 'RestElement') patternIds(p.argument, out);
  else if (p.type === 'AssignmentPattern') patternIds(p.left, out);
  return out;
}

// What a module exports (exported name -> local name) and how often each local name is referenced by its own code.
// Re-exports (`export ... from`) belong to the other module and are not listed. An anonymous default export has no name to check.
export function moduleExports(src) {
  const ast = parseModule(src), names = new Map(), declared = new Set(), uses = new Map();
  for (const node of ast.body) {
    if (node.type === 'ExportNamedDeclaration' && !node.source) {
      const d = node.declaration;
      if (d?.type === 'VariableDeclaration') for (const v of d.declarations) for (const id of patternIds(v.id)) { names.set(id.name, id.name); declared.add(id); }
      else if (d?.id) { names.set(d.id.name, d.id.name); declared.add(d.id); }
      for (const s of node.specifiers) names.set(s.exported.name ?? s.exported.value, s.local.name);
    } else if (node.type === 'ExportDefaultDeclaration' && node.declaration.id) {
      names.set(node.declaration.id.name, node.declaration.id.name); declared.add(node.declaration.id);
    }
  }
  // Binding positions are declarations, not uses: `const x = 1; export { x };` with no other `x` is dead.
  const bindings = new Set(declared);
  visit(ast, n => {
    if (n.type === 'VariableDeclarator') patternIds(n.id, []).forEach(id => bindings.add(id));
    else if (/Function|Class/.test(n.type)) { if (n.id) bindings.add(n.id); for (const p of n.params || []) patternIds(p, []).forEach(id => bindings.add(id)); }
    else if (/^Import(Default|Namespace)?Specifier$/.test(n.type)) bindings.add(n.local);
    else if (n.type === 'CatchClause' && n.param) patternIds(n.param, []).forEach(id => bindings.add(id));
  });
  visit(ast, (n, parent, key) => {
    if (n.type !== 'Identifier' || bindings.has(n)) return;
    if (parent?.type === 'ExportSpecifier') return; // the export list itself
    if (parent?.type === 'MemberExpression' && key === 'property' && !parent.computed) return; // x.name is a property, not the binding
    if ((parent?.type === 'Property' || parent?.type === 'MethodDefinition' || parent?.type === 'PropertyDefinition') && key === 'key' && !parent.computed) return;
    if (/^(Labeled|Break|Continue)Statement$/.test(parent?.type) && key === 'label') return;
    uses.set(n.name, (uses.get(n.name) || 0) + 1);
  });
  return { names, uses };
}

export const exportedNames = src => new Set(moduleExports(src).names.keys());

// Remove comments from a non-JS file, keeping strings. `line` starts a comment to the end of the line (`#` for shell only at a word start).
function stripComments(src, { line = [], block = [], quotes = '"\'', wordStartHash = false } = {}) {
  let out = '', i = 0, q = null;
  while (i < src.length) {
    const c = src[i];
    if (q) { out += c; if (c === '\\' && q !== "'" ) { out += src[i + 1] ?? ''; i += 2; continue; } if (c === q || (c === '\n' && q !== '`')) q = null; i++; continue; }
    if (quotes.includes(c)) { q = c; out += c; i++; continue; }
    const b = block.find(([open]) => src.startsWith(open, i));
    if (b) { const end = src.indexOf(b[1], i + b[0].length); out += ' '; i = end < 0 ? src.length : end + b[1].length; continue; }
    const l = line.find(o => src.startsWith(o, i) && (!wordStartHash || i === 0 || /\s/.test(src[i - 1])));
    if (l) { const end = src.indexOf('\n', i); i = end < 0 ? src.length : end; continue; }
    out += c; i++;
  }
  return out;
}
const STYLE = [
  [/\.py$/, { line: ['#'] }],
  [/\.(sh|command|toml)$|^Makefile$/, { line: ['#'], wordStartHash: true }],
  [/\.(jsonc?|go|rs)$/, { line: ['//'], block: [['/*', '*/']], quotes: '"' }],
  [/\.html$/, { block: [['<!--', '-->'], ['/*', '*/']], quotes: '' }],
];

// The evidence one file gives: identifiers it uses, and the text in which a module file name must appear (an import, a path).
export function evidence(file, src) {
  if (/\.(m?js|cjs)$/.test(file)) {
    for (const sourceType of ['module', 'script']) {
      try {
        const names = new Set(), strings = [];
        for (const t of tokenizer(src, { ...ACORN, sourceType })) {
          if (t.type.label === 'name') names.add(t.value);
          else if (t.type.label === 'string' || t.type.label === 'template') strings.push(t.value);
        }
        return { names, refs: strings.join('\n') };
      } catch { /* try the next source type */ }
    }
    throw new Error(file + ': not parseable as a module or a script');
  }
  const style = STYLE.find(([re]) => re.test(path.basename(file)));
  const text = style ? stripComments(src, style[1]) : src;
  return { names: new Set(text.match(/[A-Za-z_$][\w$]*/g) || []), refs: text };
}

// files: [{ path, src, module }]. A module's export is dead when its own code never references it and no other file uses it.
export function deadExportsIn(files) {
  const ev = files.map(f => evidence(f.path, f.src)), dead = [];
  files.forEach((f, i) => {
    if (!f.module) return;
    const { names, uses } = moduleExports(f.src), base = path.basename(f.path);
    for (const [exported, local] of names) {
      if (uses.get(local)) continue;
      if (ev.some((e, j) => j !== i && e.names.has(exported) && e.refs.includes(base))) continue;
      dead.push(f.path + '#' + exported);
    }
  });
  return dead.sort();
}

const SCAN = ['deploy', 'src', 'tests', 'scripts', 'tools', 'atlas_voice', 'build.py', 'Makefile'];
const SKIP = new Set(['node_modules', '.git', '.wrangler', '__pycache__', '.venv', 'fixtures', 'vendor']);
const TEXT = /\.(m?js|cjs|py|sh|json|jsonc|go|rs|html|toml|command)$|^Makefile$/;
function walk(p, out) {
  if (!existsSync(p)) return out;
  if (statSync(p).isDirectory()) { for (const n of readdirSync(p)) if (!SKIP.has(n)) walk(path.join(p, n), out); }
  else if (TEXT.test(path.basename(p))) out.push(p);
  return out;
}

export function deadExports() {
  const modules = new Set([...walk(path.join(EDGE, 'src'), []).filter(f => /\.js$/.test(f)),
    ...readdirSync(path.join(EDGE, 'test')).filter(n => /\.js$/.test(n) && !/\.test\.js$/.test(n)).map(n => path.join(EDGE, 'test', n)),
    ...walk(path.join(EDGE, 'dev'), []).filter(f => /\.mjs$/.test(f))]);
  const files = [...new Set([...SCAN.flatMap(s => walk(path.join(ROOT, s), [])), ...modules])]
    .map(f => ({ path: path.relative(EDGE, f).split(path.sep).join('/'), src: readFileSync(f, 'utf8'), module: modules.has(f) }));
  return deadExportsIn(files);
}

// Generated export statements: each form takes fresh names and returns [source, exported names].
const FORMS = [
  ([a]) => [`export function ${a}() {}`, [a]], ([a]) => [`export async function ${a}(x) { return x; }`, [a]], ([a]) => [`export function* ${a}() {}`, [a]],
  ([a]) => [`export const ${a} = 1;`, [a]], ([a]) => [`export let ${a} = 2;`, [a]], ([a]) => [`export class ${a} {}`, [a]],
  ([a]) => [`export default function ${a}() {}`, [a], 'default'], ([a]) => [`export default class ${a} extends Base {}`, [a], 'default'],
  ([a]) => [`const ${a} = 3;\nexport { ${a} };`, [a]],
  ([a, b]) => [`export const ${a} = 1, ${b} = 2;`, [a, b]], ([a, b, c]) => [`export let ${a}, ${b} = 1, ${c};`, [a, b, c]],
  ([a, b, c]) => [`export const { ${a}, k: ${b}, ...${c} } = obj;`, [a, b, c]], ([a, b, c]) => [`export const [ ${a}, , [${b}] = [], ...${c} ] = arr;`, [a, b, c]],
  ([a, b, c]) => [`export const { k: { ${a} = 1 }, m: [${b}], ${c} = 2 } = obj;`, [a, b, c]],
  ([a, b, c]) => [`const ${a} = 1, ${b} = 2;\nexport { ${a}, /* note */ ${b} as ${c} };`, [a, c]],
];
// Statements that export nothing of this module: comments, strings, templates, re-exports, anonymous defaults, plain declarations.
const NOISE = [
  ([a]) => [`const ${a} = 4;`], ([a]) => [`function ${a}() {}`], ([a]) => [`// export function ${a}() {}`], ([a]) => [`/* export const ${a} = 1, ${a}x = 2; */`],
  ([a]) => [`const ${a}s = "export const ${a} = 1";`], ([a]) => [`const ${a}t = \`export let ${a} = \${1}\`;`],
  ([a]) => [`export { ${a} } from './other.js';`], ([a]) => [`export * as ${a} from './other.js';`],
  () => ['export default class extends Base {}', [], 'default'], () => ['export default function () {}', [], 'default'], () => ['export default 42;', [], 'default'],
];

test('exportedNames finds every generated export form and invents none', async () => {
  await forAll('exportedNames is exact', r => {
    const used = new Set(), name = () => { let n; do n = r.pick(['a', 'b', 'Q', '_', '$']) + r.string('abcXYZ019_$', 0, 8); while (used.has(n)); used.add(n); return n; };
    let hasDefault = false;
    const pick = list => { let g; do g = r.pick(list)([name(), name(), name()]); while (g[2] === 'default' && hasDefault); if (g[2] === 'default') hasDefault = true; return g; };
    const exp = r.array(() => pick(FORMS), 0, 6), noise = r.array(() => pick(NOISE), 0, 5);
    return { want: exp.flatMap(e => e[1]), src: ['const obj = {}, arr = [], Base = class {};', ...r.shuffle([...exp, ...noise].map(e => e[0]))].join('\n') };
  }, ({ want, src }) => {
    assert.deepEqual([...exportedNames(src)].sort(), [...want].sort());
  }, { seed: 0x5eadc0de, runs: 300 });
});

test('exportedNames: the round-2 verifier counterexamples', () => {
  const cases = [
    ['export const a = 1, b = 2;', ['a', 'b']], ['const obj = {}; export const { c, d } = obj;', ['c', 'd']], ['const arr = []; export const [ e ] = arr;', ['e']],
    ['class Base {} export default class extends Base {}', []], ['// export function ghost() {}', []], ['const s = "export const fake = 1";', []],
    ['const g = 1, h = 2; export { g, /* note */ h };', ['g', 'h']],
  ];
  for (const [src, want] of cases) assert.deepEqual([...exportedNames(src)].sort(), want, src);
});

test('deadExportsIn: a mention in a comment or a string is not a use, and another file must import the module', async () => {
  const MENTIONS = { // where another file names the export, and whether that is a use
    jsImport: n => [`import { ${n} } from '../src/m.js';\n${n}();`, 'test/u.test.js', true],
    jsNamespace: n => [`import * as m from '../src/m.js';\nm.${n}();`, 'test/u.test.js', true],
    jsComment: n => [`import { other } from '../src/m.js'; // ${n}\n/* ${n} */`, 'test/u.test.js', false],
    jsString: n => [`import '../src/m.js';\ntest('${n} works', () => \`${n}\`);`, 'test/u.test.js', false],
    jsNoImport: n => [`const ${n} = 1; ${n}++;`, 'test/u.test.js', false],
    pyCode: n => [`SRC = 'src/m.js'\nprint(${n})`, 'tools/g.py', true],
    pyComment: n => [`SRC = 'src/m.js'  # ${n}\n`, 'tools/g.py', false],
    pyNoImport: n => [`print('${n}')`, 'tools/g.py', false],
    shComment: n => [`node src/m.js # ${n}\n`, 'tools/r.sh', false],
    jsonString: n => [`{ "main": "src/m.js", "class_name": "${n}" }`, 'wrangler.jsonc', true],
    jsoncComment: n => [`{ "main": "src/m.js" // ${n}\n}`, 'wrangler.jsonc', false],
  };
  await forAll('dead iff no real use', r => {
    const names = Array.from({ length: r.int(1, 5) }, (_, i) => 'exp' + i + r.string('abcXYZ', 0, 4));
    const plan = names.map(n => ({ n, own: r.pick(['none', 'comment', 'code', 'string']), ways: r.array(() => r.pick(Object.keys(MENTIONS)), 0, 3) }));
    return { plan };
  }, ({ plan }) => {
    const own = plan.map(p => `export const ${p.n} = 1;` + (p.own === 'code' ? `\nconsole.log(${p.n} + 1);` : p.own === 'comment' ? `\n// see ${p.n}` : p.own === 'string' ? `\nconst t${p.n} = '${p.n}';` : ''));
    const files = [{ path: 'src/m.js', src: 'export const other = 0;\n' + own.join('\n'), module: true }];
    plan.forEach((p, i) => p.ways.forEach((w, k) => { const [src, file] = MENTIONS[w](p.n); files.push({ path: i + '-' + k + '/' + file, src, module: false }); }));
    const want = plan.filter(p => p.own !== 'code' && !p.ways.some(w => MENTIONS[w](p.n)[2])).map(p => 'src/m.js#' + p.n);
    assert.deepEqual(deadExportsIn(files).filter(d => d !== 'src/m.js#other'), want.sort());
  }, { seed: 0xdeadc0de, runs: 300 });
});

test('deadExportsIn: fixed cases (declarations, shorthand, member names, re-export chains)', () => {
  const dead = (m, ...others) => deadExportsIn([{ path: 'src/m.js', src: m, module: true }, ...others.map((src, i) => ({ path: 'o' + i + '.js', src, module: false }))]);
  assert.deepEqual(dead('const x = 1;\nexport { x };'), ['src/m.js#x'], 'the local declaration is not a use');
  assert.deepEqual(dead('function f(x) { return x; }\nexport { f as g };'), ['src/m.js#g']);
  assert.deepEqual(dead('export const x = 1;\nconst o = { x: 2 };\no.x;'), ['src/m.js#x'], 'a property key or member name is not the binding');
  assert.deepEqual(dead('export const x = 1;\nconst o = { x };'), [], 'shorthand { x } reads x');
  assert.deepEqual(dead('export const x = 1;\nexport const y = () => x;'), ['src/m.js#y']);
  assert.deepEqual(dead('export const x = 1;', "export { x } from './src/m.js';"), [], 'a re-export names the module and the export');
  assert.deepEqual(dead('export const x = 1;', "import('./src/m.js').then(m => m.x);"), [], 'a dynamic import');
  assert.deepEqual(dead('export const x = 1;', "import { y } from './src/notm.js'; x;"), [], 'a file name that contains m.js still counts (conservative)');
  assert.deepEqual(dead('export const x = 1;', "import { y } from './src/n.js'; x;"), ['src/m.js#x'], 'another module of the same export name is not a use');
});

test('no edge export is dead, apart from the KEPT decisions', () => {
  const dead = deadExports();
  const unexpected = dead.filter(d => !KEPT.has(d));
  assert.deepEqual(unexpected, [], 'Dead exports (delete them, or add a KEPT seed with a reason): ' + unexpected.join(', '));
  // A KEPT entry that gained a caller must leave the list, so the list never hides a live export.
  for (const k of KEPT.keys()) assert.ok(dead.includes(k), k + ' is used now: remove it from KEPT in the seed file');
});

test('replay: every dead export found stays deleted, or stays KEPT with a reason', () => {
  for (const s of SEEDS) {
    const src = readFileSync(path.join(EDGE, s.file), 'utf8');
    if (s.kept) { assert.ok(exportedNames(src).has(s.name), s.name + ' was kept for a decision but is gone: update the seed'); continue; }
    assert.ok(!exportedNames(src).has(s.name), s.file + ' still exports ' + s.name);
    if (s.importedFrom) { // a later change uses the constant from its home module: still no re-export, and the import is real
      assert.ok(new RegExp('import \\{[^}]*\\b' + s.name + '\\b[^}]*\\} from \'' + s.importedFrom.replace(/[.\/]/g, '\\$&') + '\'').test(src), s.file + ' should import ' + s.name + ' from ' + s.importedFrom);
      continue;
    }
    assert.ok(!evidence(s.file, src).names.has(s.name), s.file + ' still names ' + s.name + ' in code'); // a comment may still mention it
  }
});
