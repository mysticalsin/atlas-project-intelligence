// ATL-15: the outbound door lint. Nothing in src/ may reference the global `fetch` except src/egress.js and the one allowlisted
// Cloudflare Access certs read. A reference is a call, a bare use (`= fetch`, `|| fetch`, `typeof fetch`), `globalThis.fetch` (also `self`
// and `window`, dotted or as a string key), or a destructure of `fetch` out of the global object. A Durable Object stub's `.fetch(...)`,
// a method or property named fetch, a parameter or local named fetch, and text inside a string or template are not references.
// Parsed, not grepped. A guard against accidents, not a security boundary: code that really wants to evade it can.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from './vendor/acorn.mjs';

export const DOOR_FILE = 'egress.js';
// One line is allowed outside the door: the Access certs read (app.js verifyAccess, the identity door itself: it must work when every
// outbound target is switched off, and Cloudflare Access is not a target the Worker calls on behalf of a user).
export const ALLOW = Object.freeze([{ file: 'app.js', fn: 'verifyAccess', why: 'the Cloudflare Access certs read; see ATL-15' }]);
// Files that run in the page, not in a Worker. Their own fetch is the browser's. Empty today: confirm-page.js carries its script as a string.
export const BROWSER_FILES = Object.freeze([]);

const GLOBALS = new Set(['globalThis', 'self', 'window']);
const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const kids = node => Object.values(node).flatMap(v => (Array.isArray(v) ? v : [v])).filter(x => x && typeof x.type === 'string');
const isStr = (n, s) => n?.type === 'Literal' && n.value === s;

function patternNames(p, out = new Set()) {
  if (!p) return out;
  if (p.type === 'Identifier') out.add(p.name);
  else if (p.type === 'ObjectPattern') p.properties.forEach(x => patternNames(x.type === 'RestElement' ? x.argument : x.value, out));
  else if (p.type === 'ArrayPattern') p.elements.forEach(x => patternNames(x, out));
  else if (p.type === 'AssignmentPattern') patternNames(p.left, out);
  else if (p.type === 'RestElement') patternNames(p.argument, out);
  return out;
}
// Names a function declares itself (params and var/let/const/function/catch bound directly in it, not in a nested function).
function declared(fn) {
  const names = new Set();
  fn.params.forEach(p => patternNames(p, names));
  const visit = n => {
    if (!n || typeof n.type !== 'string') return;
    if (n.type === 'VariableDeclarator') patternNames(n.id, names);
    if (n.type === 'FunctionDeclaration' && n.id) names.add(n.id.name);
    if (n.type === 'CatchClause' && n.param) patternNames(n.param, names);
    if (FUNCTIONS.has(n.type)) return;
    kids(n).forEach(visit);
  };
  visit(fn.body);
  return names;
}

export function lintSource(file, text) {
  const found = [];
  let ast;
  try { ast = parse(text, { ecmaVersion: 'latest', sourceType: 'module', locations: true }); }
  catch (e) { return [{ file, line: 0, why: 'unparseable: ' + e.message, fn: '' }]; }
  const flag = (node, why, stack) => found.push({ file, line: node.loc.start.line, why, fn: [...stack].reverse().find(f => f.id?.name)?.id.name || '' });
  const topNames = new Set();
  ast.body.forEach(s => { if (s.type === 'VariableDeclaration') s.declarations.forEach(d => patternNames(d.id, topNames)); if (s.type === 'FunctionDeclaration' && s.id) topNames.add(s.id.name); });
  const walk = (node, parent, stack, shadow) => {
    if (FUNCTIONS.has(node.type)) { stack = [...stack, node]; const own = declared(node); if (own.has('fetch')) shadow = true; }
    const ref = shadow || topNames.has('fetch');
    if (node.type === 'Identifier' && node.name === 'fetch' && !ref) {
      const p = parent;
      const isKey = (p?.type === 'MemberExpression' && p.property === node && !p.computed)
        || (p?.type === 'Property' && p.key === node && !p.computed && !p.shorthand)
        || ((p?.type === 'MethodDefinition' || p?.type === 'PropertyDefinition') && p.key === node && !p.computed)
        || (FUNCTIONS.has(p?.type) && (p.params.includes(node) || p.id === node))
        || (p?.type === 'VariableDeclarator' && p.id === node)
        || (p?.type === 'AssignmentPattern' && p.left === node)
        || ((p?.type === 'ImportSpecifier' || p?.type === 'ExportSpecifier')) || p?.type === 'CatchClause';
      if (!isKey) flag(node, 'bare fetch', stack);
    }
    if (node.type === 'MemberExpression' && node.object.type === 'Identifier' && GLOBALS.has(node.object.name)) { // a local named fetch never shadows globalThis.fetch
      if ((!node.computed && node.property.name === 'fetch') || (node.computed && isStr(node.property, 'fetch'))) flag(node, node.object.name + '.fetch', stack);
    }
    if (node.type === 'VariableDeclarator' && node.id.type === 'ObjectPattern' && node.init?.type === 'Identifier' && GLOBALS.has(node.init.name)) {
      for (const pr of node.id.properties) if (pr.type === 'Property' && (pr.key?.name === 'fetch' || isStr(pr.key, 'fetch'))) flag(node, 'destructured from ' + node.init.name, stack);
    }
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && node.callee.object.type === 'Identifier' && node.callee.object.name === 'Reflect'
      && node.arguments[0]?.type === 'Identifier' && GLOBALS.has(node.arguments[0].name) && node.arguments.some(a => isStr(a, 'fetch'))) flag(node, 'Reflect on the global', stack);
    for (const k of Object.keys(node)) {
      const v = node[k];
      for (const c of Array.isArray(v) ? v : [v]) if (c && typeof c.type === 'string') walk(c, node, stack, shadow);
    }
  };
  walk(ast, null, [], false);
  return found;
}

// Every .js file in dir (recursively, except vendor/ and fixtures/), the door file excluded, minus BROWSER_FILES.
export function lintDir(dir, { skip = BROWSER_FILES, allow = ALLOW } = {}) {
  const violations = [], allowed = [];
  const visit = (d, rel) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const path = join(d, e.name), name = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) { if (!['vendor', 'fixtures', 'swarm-seeds'].includes(e.name)) visit(path, name); continue; }
      if (!e.name.endsWith('.js') || name === DOOR_FILE || skip.includes(name)) continue;
      for (const f of lintSource(name, readFileSync(path, 'utf8'))) (allow.some(a => a.file === f.file && a.fn === f.fn) ? allowed : violations).push(f);
    }
  };
  visit(dir, '');
  return { violations, allowed };
}
