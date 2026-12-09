// ATL-110 (Tony, 2026-12-09): the production talker is Llama 3.3 70B (300 requests a minute, non-paid). DeepSeek V4.1 Flash is a paid model
// capped at 20 requests a minute per account, so it stays selectable in the Studio sandbox only. A pure guard refuses a default talker
// whose account limit cannot carry the voice gate cap. Fakes only, no live model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { talkerCapacity, gateCap, assertTalkerCanCarry, TalkerCapacityError, CALLS_PER_SESSION, GATE_CAP_FALLBACK } from '../src/talker-capacity.js';
import { DEFAULT_V0, TALKER_ALLOWLIST, validate } from '../src/interaction.js';
import { Library } from './hold.js';
import { libraryRoutes } from '../src/library-routes.js';
import { memorySql } from './sqlite.js';
import * as studio from '../src/studio.js';
import { ENV, session } from './security-harness.js';

const DEEPSEEK = '@cf/deepseek-ai/deepseek-v4.1-flash-1017', LLAMA = '@cf/meta/llama-3.3-70b-instruct-fp8-fast', GEMMA = '@cf/google/gemma-4-26b-a4b-it';
const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');

test('the table: llama 300 rpm, deepseek 20 rpm (50 prepaid), anything else unknown; 2.2 talker calls per session a minute', () => {
  assert.equal(CALLS_PER_SESSION, 2.2);
  const l = talkerCapacity(LLAMA, {});
  assert.deepEqual([l.known, l.rpm, l.callsPerSession, l.sessions], [true, 300, 2.2, Math.floor(300 * 0.8 / 2.2)]);
  const d = talkerCapacity(DEEPSEEK, {});
  assert.deepEqual([d.known, d.rpm, d.sessions], [true, 20, Math.floor(20 * 0.8 / 2.2)]);
  assert.equal(talkerCapacity(DEEPSEEK, { PREPAID_AI_GATEWAY: '1' }).rpm, 50);
  assert.equal(talkerCapacity(DEEPSEEK, { PREPAID_AI_GATEWAY: '0' }).rpm, 20);
  for (const m of [GEMMA, 'talker', '', undefined]) assert.equal(talkerCapacity(m, {}).known, false, String(m));
  assert.equal(talkerCapacity(LLAMA, { TALKER_CALLS_PER_SESSION: '4' }).sessions, Math.floor(300 * 0.8 / 4));
  assert.equal(talkerCapacity(LLAMA, { TALKER_CALLS_PER_SESSION: 'abc' }).callsPerSession, 2.2, 'a bad override is ignored');
  assert.equal(talkerCapacity(LLAMA, { TALKER_CALLS_PER_SESSION: '0' }).callsPerSession, 2.2, 'zero is not a rate');
});

test('gate cap: VOICE_GATE_CAP wins; otherwise the minimum over talker, analyst and speech-to-text capacity', () => {
  assert.equal(gateCap({ VOICE_GATE_CAP: '7' }), 7);
  assert.equal(gateCap({ VOICE_GATE_CAP: '-3', TALKER_MODEL: LLAMA }), gateCap({ TALKER_MODEL: LLAMA }), 'a bad value is ignored');
  // Workers AI default limits are per TASK TYPE (limits page, checked 2026-12-09): a non-paid talker and the gpt-oss analyst both draw on
  // the one 300 rpm text-generation pool, so the cap divides it by their combined calls: floor(300 x 0.8 / (2.2 + 2)) = 57.
  assert.equal(gateCap({ TALKER_MODEL: LLAMA }), Math.min(Math.floor(300 * 0.8 / (2.2 + 2)), Math.floor(720 * 0.8 / 2.5)));
  assert.equal(gateCap({ TALKER_MODEL: LLAMA }), 57);
  assert.equal(gateCap({ TALKER_MODEL: LLAMA, TALKER_CALLS_PER_SESSION: '1' }), Math.floor(240 / 3), 'the shared pool follows the measured talker rate');
  assert.equal(gateCap({ TALKER_MODEL: DEEPSEEK }), 7, 'a smaller talker lowers the cap');
  assert.equal(gateCap({}), gateCap({ TALKER_MODEL: LLAMA }), 'no model configured: the documented production default');
  assert.equal(GATE_CAP_FALLBACK, gateCap({}));
});

test('guard: a default talker that cannot carry the cap is refused with a typed error', () => {
  assert.doesNotThrow(() => assertTalkerCanCarry(LLAMA, { VOICE_GATE_CAP: '100' }));
  assert.doesNotThrow(() => assertTalkerCanCarry(LLAMA, {}));
  assert.throws(() => assertTalkerCanCarry(DEEPSEEK, { VOICE_GATE_CAP: '9' }), e => e instanceof TalkerCapacityError && e.code === 'talker_capacity' && e.model === DEEPSEEK && e.capacity === 7 && e.cap === 9);
  assert.doesNotThrow(() => assertTalkerCanCarry(DEEPSEEK, { VOICE_GATE_CAP: '7' }));
  assert.throws(() => assertTalkerCanCarry(DEEPSEEK, { VOICE_GATE_CAP: '19', PREPAID_AI_GATEWAY: '1' }), TalkerCapacityError);
  assert.doesNotThrow(() => assertTalkerCanCarry(DEEPSEEK, { VOICE_GATE_CAP: '18', PREPAID_AI_GATEWAY: '1' }));
  assert.throws(() => assertTalkerCanCarry(GEMMA, { VOICE_GATE_CAP: '1' }), e => e.code === 'talker_capacity' && e.capacity === null, 'unknown limit: refused');
  assert.throws(() => assertTalkerCanCarry('', {}), TalkerCapacityError);
});

test('the shipped config passes the guard: wrangler TALKER_MODEL is Llama and carries the derived cap', () => {
  const w = read('../wrangler.jsonc');
  assert.match(w, /"TALKER_MODEL":\s*"@cf\/meta\/llama-3\.3-70b-instruct-fp8-fast"/);
  assert.doesNotMatch(w, /"TALKER_MODEL":\s*"@cf\/deepseek/);
  const env = { TALKER_MODEL: w.match(/"TALKER_MODEL":\s*"([^"]+)"/)[1], ANALYST_MODEL: w.match(/"ANALYST_MODEL":\s*"([^"]+)"/)[1] };
  assert.doesNotThrow(() => assertTalkerCanCarry(env.TALKER_MODEL, env));
});

test('v0 and the allowlist: Llama is the default, DeepSeek is sandbox only and cannot be published', () => {
  assert.equal(DEFAULT_V0.talker.model, LLAMA);
  const by = Object.fromEntries(TALKER_ALLOWLIST.map(t => [t.id, t.status]));
  assert.equal(by[LLAMA], 'default');
  assert.equal(by[DEEPSEEK], 'sandbox_only');
  assert.equal(TALKER_ALLOWLIST.filter(t => t.status === 'default').length, 1);
  const c = JSON.parse(JSON.stringify(DEFAULT_V0)); c.talker.model = DEEPSEEK;
  assert.deepEqual(validate(c).errors, [], 'the sandbox can try it');
  assert.ok(validate(c).warnings.some(w => w.path === 'talker.model'));
  assert.ok(validate(c, { forPublish: true }).errors.some(e => e.path === 'talker.model'));
});

test('docs: the reason (rate limit), the cap variable and the rollback variable are written down', () => {
  const doc = read('../../../handoff/CONFIGURATION.md');
  assert.match(doc, /20 requests a minute/);
  assert.match(doc, /VOICE_GATE_CAP/); assert.match(doc, /PREPAID_AI_GATEWAY/);
  assert.ok(doc.includes('TALKER_MODEL=' + DEEPSEEK), 'sandbox/rollback variable named for DeepSeek too');
});

// ---- Studio publish ------------------------------------------------------------------------------------------------------
const fresh = () => new Library(memorySql(), { now: (() => { let n = 0; return () => new Date(Date.UTC(2026, 11, 9, 10, 0, n++)).toISOString(); })() });
async function call(lib, method, path, body, env = {}) {
  const user = { email: 'admin@mantu.com', role: 'admin' }, headers = { 'x-atlas-user': user.email, 'x-atlas-role': user.role, 'x-atlas-email': user.email };
  const init = { method, headers }; if (method === 'POST') { headers['content-type'] = 'application/json'; init.body = JSON.stringify(body ?? {}); }
  const res = await libraryRoutes(new Request('https://atlas.test/api/library/' + path, init), lib, { env });
  return { status: res.status, body: await res.json() };
}
async function draftWith(lib, model) {
  const made = await call(lib, 'POST', 'admin/studio/drafts', {});
  const data = JSON.parse(JSON.stringify(DEFAULT_V0)); data.talker.model = model;
  const saved = await call(lib, 'POST', 'admin/studio/drafts/' + made.body.id, { data, expectedHash: made.body.hash });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  studio.recordEval(lib, saved.body.id, saved.body.hash, { passed: true, scenarios: 8, failed: [] });
  return saved.body;
}
const publish = (lib, d, env) => call(lib, 'POST', `admin/studio/drafts/${d.id}/publish`, { note: 'talker check', expectedHash: d.hash }, env);

test('Studio publish refuses a talker whose limit cannot carry the cap (unknown limit, or too small), and accepts one that can', async () => {
  const lib = fresh(), gemma = await draftWith(lib, GEMMA);
  const r = await publish(lib, gemma, {});
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'talker_capacity');
  const llama = await draftWith(lib, LLAMA);
  const big = await publish(lib, llama, { VOICE_GATE_CAP: '500' });
  assert.equal(big.status, 409); assert.equal(big.body.code, 'talker_capacity');
  const ok = await publish(lib, llama, { VOICE_GATE_CAP: '50' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

// ---- the voice route -------------------------------------------------------------------------------------------------------
test('with the gate bound, a default talker that cannot carry the cap is a typed 503 before any Durable Object is called', async () => {
  const me = await session();
  const calls = []; const stub = { idFromName: n => n, get: () => ({ fetch: async r => { calls.push(r.url); return new Response('{}'); } }) };
  const headers = { Upgrade: 'websocket', Origin: ENV.ORIGIN };
  const bad = await me.go('/api/voice', { headers }, { ...ENV, DATA_MODE: undefined, ATLAS_TENANT_ISOLATION: 'local-synthetic', INTERVIEW: stub, VOICE_GATE: stub, TALKER_MODEL: DEEPSEEK, VOICE_GATE_CAP: '9' });
  assert.equal(bad.status, 503);
  const body = await bad.json(); assert.equal(body.code, 'TALKER_CAPACITY', JSON.stringify(body));
  assert.equal(calls.length, 0, 'no object was touched');
});
