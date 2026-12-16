// ATL-15: the enforcement test. No outbound global `fetch` in src/ outside egress.js, except the Access certs read. Plus planted violations:
// every historical shape of the 13 call sites (20 references on origin/main 96d7d889, listed below) must be flagged, and the look-alikes must not.
//   ai-keys.js probeProvider, app.js elevenLabs, bids.js rankRun, classify.js, connectors/http.js withDefaults, customer-jev.js, entra-session.js DEFAULT_DEPS,
//   jev.js, memory-routes.js, memory.js (hindsight, jevRelevant), profile.js (gather, routes), rating.js, s2s-engines.js connectWebSocket,
//   teams-routes.js, teams.js (verifyBotActivity, teamsClient), voice-providers.js (providerTTS, providerSTT).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lintSource, lintDir, ALLOW, DOOR_FILE, BROWSER_FILES } from './egress-lint.js';

const SRC = fileURLToPath(new URL('../src', import.meta.url));

test('src has no outbound global fetch outside egress.js, and exactly one allowlisted exception: the Access certs read', () => {
  const { violations, allowed } = lintDir(SRC);
  assert.deepEqual(violations, [], 'every outbound call goes through egress(): ' + violations.map(v => `${v.file}:${v.line} ${v.why}`).join(', '));
  assert.equal(allowed.length, 1); assert.deepEqual([allowed[0].file, allowed[0].fn], ['app.js', 'verifyAccess']);
  assert.equal(ALLOW.length, 1); assert.equal(DOOR_FILE, 'egress.js'); assert.deepEqual([...BROWSER_FILES], []);
});

const PLANTS = [
  ['default parameter', 'export async function f(env, fetcher = fetch) { return fetcher(u); }'],
  ['arrow wrapper', 'export function g(env, fetcher = (...a) => fetch(...a)) {}'],
  ['direct call', 'async function h() { return await fetch(url, { method: "POST" }); }'],
  ['globalThis default in a destructure', 'export async function p(a, { fetch: fetcher = globalThis.fetch } = {}) {}'],
  ['logical fallback', 'const run = x => x.services?.fetch || fetch;'],
  ['object property value', 'export const DEFAULT = Object.freeze({ fetch: (...a) => fetch(...a) });'],
  ['shorthand property', 'const deps = { fetch, now };'],
  ['self.fetch', 'const r = self.fetch(url);'],
  ['window.fetch', 'const r = window.fetch(url);'],
  ['computed string key', 'const r = globalThis["fetch"](url);'],
  ['bound copy', 'const f = globalThis.fetch.bind(globalThis);'],
  ['alias', 'const f = fetch; f(url);'],
  ['comma call', '(0, fetch)(url);'],
  ['typeof', 'if (typeof fetch === "function") go();'],
  ['destructured from the global', 'const { fetch: f } = globalThis; f(url);'],
  ['Reflect on the global', 'Reflect.get(globalThis, "fetch")(url);'],
  ['shadow: destructured param default', 'export function p({ fetch = globalThis.fetch } = {}) {}'],
  ['shadow: positional param default', 'export function p(u, fetch = globalThis.fetch) {}'],
  ['shadow: module-level const', 'const fetch = globalThis.fetch;'],
  ['shadow: local then global call', 'function a(){ const fetch = 1; return globalThis.fetch(u); }'],
  ['inside a class', 'class A { run() { return fetch(this.u); } }'],
];
for (const [name, source] of PLANTS) {
  test(`planted violation is flagged: ${name}`, () => assert.ok(lintSource('plant.js', source).length >= 1, name));
}

const FINE = [
  ['a Durable Object stub call', 'const r = await env.INTERVIEW.get(id).fetch(new Request(u));'],
  ['a method named fetch', 'export class Gate { async fetch(request) { return new Response(); } }'],
  ['an object key named fetch', 'export default { fetch: (request, env, ctx) => handle(request) };'],
  ['an injected dependency', 'export function entra({ fetch: doFetch } = {}) { return doFetch(u); }'],
  ['a parameter named fetch', 'export function use(fetch) { return fetch(u); }'],
  ['a local named fetch', 'function a() { const fetch = deps.fetch; return fetch(u); }'],
  ['member access on a dependency', 'const r = deps.fetch(u); const s = lib.services?.fetch;'],
  ['a string', 'const s = "fetch(url)"; const t = `await fetch(${u})`;'],
  ['a comment', '// fetch(url) is not allowed here\n/* globalThis.fetch */ const x = 1;'],
];
for (const [name, source] of FINE) {
  test(`look-alike is not flagged: ${name}`, () => assert.deepEqual(lintSource('fine.js', source), [], name));
}

test('the lint reports the enclosing function, so the allowlist cannot cover a different one in the same file', () => {
  const [f] = lintSource('app.js', 'export async function other(env, fetcher = fetch) {}');
  assert.equal(f.fn, 'other');
  const dir = mkdtempSync(join(tmpdir(), 'egress-door-'));
  try {
    writeFileSync(join(dir, 'app.js'), 'export async function verifyAccess(r, e, fetcher = fetch) {}\nexport async function other(e, fetcher = fetch) {}\n');
    const { violations, allowed } = lintDir(dir);
    assert.deepEqual(violations.map(v => v.fn), ['other']); assert.deepEqual(allowed.map(v => v.fn), ['verifyAccess']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a planted violation in a scanned directory fails the scan; the door file, vendor and a browser-file skip are not scanned', () => {
  const dir = mkdtempSync(join(tmpdir(), 'egress-door-'));
  try {
    mkdirSync(join(dir, 'sub')); mkdirSync(join(dir, 'vendor'));
    writeFileSync(join(dir, 'egress.js'), 'export const go = (...a) => globalThis.fetch(...a);\n');
    writeFileSync(join(dir, 'vendor', 'lib.js'), 'fetch(1);\n');
    writeFileSync(join(dir, 'page.js'), 'fetch("/api/bootstrap");\n');
    writeFileSync(join(dir, 'sub', 'client.js'), 'export const call = u => fetch(u);\n');
    assert.deepEqual(lintDir(dir).violations.map(v => v.file).sort(), ['page.js', 'sub/client.js']);
    assert.deepEqual(lintDir(dir, { skip: ['page.js'] }).violations.map(v => v.file), ['sub/client.js']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an unparseable file is a violation, not a silent pass', () => {
  assert.equal(lintSource('broken.js', 'export const = ;').length, 1);
});
