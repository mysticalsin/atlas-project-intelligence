// ATL-70: POST /api/studio/audition {voice,text} . An admin hears one synthetic sentence in a voice from the allowlist before choosing it.
// Admin only, same-origin with the CSRF token (it spends budget), off with AI, bounded text, allowlisted voice, charged to the studio hourly budget, PCM 24 kHz like the test-voice route.
import test from 'node:test';
import assert from 'node:assert/strict';
import { limitRoute } from '../src/ratelimit.js';
import { VOICE_ALLOWLIST } from '../src/interaction.js';
import { FakeStorage } from './reconnect-harness.js';
import { ENV, session, ns } from './security-harness.js';

function world(extra = {}, ai) {
  const stores = new Map(), stFor = n => stores.get(n) || stores.set(n, new FakeStorage()).get(n);
  const itv = ns(async (r, name) => (new URL(r.url).pathname === '/api/limit' ? limitRoute(r, stFor(name)) : new Response('{}')));
  const runs = [];
  const AI = ai || { async run(model, input) { runs.push({ model, input }); return new Uint8Array(480); } };
  return { runs, env: { ...ENV, INTERVIEW: itv, AI, TTS_MODEL: '@cf/deepgram/aura-2-en', TTS_VOICE: 'harmonia', ATLAS_ADMIN_SUBJECTS: 'user-abc', ...extra } };
}
const SAY = 'Tell me about a project you led.';
const PATH = '/api/studio/audition';
const post = (me, voice, text = SAY, opts = {}) => me.go(PATH, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(text === null ? { voice } : { voice, text }), ...opts });

test('an admin gets 24 kHz PCM for an English allowlisted voice, synthesized with that voice', async () => {
  const { env, runs } = world(), me = await session(env);
  const r = await post(me, 'thalia');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'audio/L16;rate=24000');
  assert.equal((await r.arrayBuffer()).byteLength, 480);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].model, '@cf/deepgram/aura-2-en');
  assert.deepEqual(runs[0].input, { text: SAY, speaker: 'thalia', encoding: 'linear16', container: 'none', sample_rate: 24000 });
  assert.ok(r.headers.get('cache-control')?.includes('no-store'), 'a sample is not cached');
});

test('a Spanish allowlisted voice uses the Spanish model and that voice', async () => {
  const { env, runs } = world({ TTS_MODEL_ES: '@cf/deepgram/aura-2-es', TTS_VOICE_ES: 'celeste' }), me = await session(env);
  const r = await post(me, 'diana', 'Cuénteme sobre un proyecto.');
  assert.equal(r.status, 200);
  assert.equal(runs[0].model, '@cf/deepgram/aura-2-es');
  assert.equal(runs[0].input.speaker, 'diana', 'the audition voice, not the configured default');
});

test('every voice on the allowlist is accepted, and nothing else', async () => {
  const { env, runs } = world({ RL_STUDIO_HOUR: '1000' }), me = await session(env);
  for (const v of [...VOICE_ALLOWLIST.en, ...VOICE_ALLOWLIST.es]) assert.equal((await post(me, v)).status, 200, v);
  const n = runs.length;
  for (const bad of ['orion', 'HARMONIA', 'harmonia ', '../x', 'thalia,luna', '', 'speaker-1'])
    assert.equal((await post(me, bad)).status, 400, JSON.stringify(bad));
  assert.equal((await post(me, '', 'hi')).status, 400, 'no voice');
  assert.equal(runs.length, n, 'a refused voice never reaches the model');
});

test('text is required and at most 200 characters (code points)', async () => {
  const { env, runs } = world(), me = await session(env);
  assert.equal((await post(me, 'thalia', null)).status, 400);
  assert.equal((await post(me, 'thalia', '')).status, 400);
  assert.equal((await post(me, 'thalia', '   ')).status, 400);
  assert.equal((await post(me, 'thalia', 'a'.repeat(201))).status, 400);
  assert.equal((await post(me, 'thalia', '😀'.repeat(201))).status, 400);
  assert.equal((await post(me, 'thalia', 'a'.repeat(200))).status, 200);
  assert.equal((await post(me, 'thalia', '😀'.repeat(200))).status, 200);
  assert.equal(runs.length, 2);
});

test('only a verified admin: anyone else gets 403 and the model is never called; no sign-in gets 401', async () => {
  const { env, runs } = world({ ATLAS_ADMIN_SUBJECTS: '' }), me = await session(env);
  const r = await post(me, 'thalia');
  assert.equal(r.status, 403);
  assert.equal(runs.length, 0);
  assert.equal((await post(me, 'thalia', SAY, { signed: false })).status, 401);
  assert.equal(runs.length, 0);
});

test('with AI off the route answers 503 AI_OFF and the model is not called', async () => {
  const { env, runs } = world({ ATLAS_AI_OFF: 'true' }), me = await session(env);
  const r = await post(me, 'thalia');
  assert.equal(r.status, 503);
  assert.equal((await r.json()).code, 'AI_OFF');
  assert.equal(runs.length, 0);
});

test('GET is no longer served: the text never travels in a URL, and a GET cannot spend the budget', async () => {
  const { env, runs } = world(), me = await session(env);
  const r = await me.go(PATH + '?voice=thalia&text=hello');
  assert.ok([404, 405].includes(r.status), String(r.status));
  assert.equal(runs.length, 0);
});

test('a POST needs the same origin and the CSRF token: refused with 403 before the budget or the model', async () => {
  const { env, runs } = world({ RL_STUDIO_HOUR: '1' }), me = await session(env);
  assert.equal((await post(me, 'thalia', SAY, { csrf: false })).status, 403, 'no CSRF header');
  assert.equal((await post(me, 'thalia', SAY, { csrf: 'wrong' })).status, 403, 'wrong CSRF');
  assert.equal((await post(me, 'thalia', SAY, { origin: 'https://evil.example' })).status, 403, 'foreign origin');
  assert.equal(runs.length, 0);
  assert.equal((await post(me, 'thalia')).status, 200, 'the one-call budget was not spent by the refusals');
});

test('check order: not admin 403, then CSRF, then AI off 503, then input 400, then budget 429', async () => {
  const notAdmin = world({ ATLAS_ADMIN_SUBJECTS: '' }), a = await session(notAdmin.env);
  assert.equal((await post(a, 'thalia', SAY, { csrf: false })).status, 403);
  const off = world({ ATLAS_AI_OFF: 'true' }), o = await session(off.env);
  assert.equal((await post(o, 'nope')).status, 503, 'AI off wins over a bad voice');
  assert.equal((await post(o, 'thalia', SAY, { csrf: false })).status, 403, 'CSRF is checked before AI off');
  const full = world({ RL_STUDIO_HOUR: '1' }), f = await session(full.env);
  assert.equal((await post(f, 'nope')).status, 400, 'input before budget');
  assert.equal((await post(f, 'thalia')).status, 200);
  assert.equal((await post(f, 'thalia')).status, 429);
});

test('invalid JSON is a 400', async () => {
  const { env, runs } = world(), me = await session(env);
  assert.equal((await me.go(PATH, { method: 'POST', body: 'not json' })).status, 400);
  assert.equal(runs.length, 0);
});

test('a hung synthesis is aborted after the timeout and answers a generic 502', async () => {
  const { env } = world({ STUDIO_AUDITION_TIMEOUT_MS: '30' }, { run() { return new Promise(() => {}); } }), me = await session(env);
  const t0 = Date.now(), r = await post(me, 'thalia');
  assert.equal(r.status, 502);
  assert.ok(Date.now() - t0 < 2000, 'returned promptly');
});

test('auditions share the studio hourly budget: 429 with Retry-After, and refused input does not spend it', async () => {
  const { env, runs } = world({ RL_STUDIO_HOUR: '2' }), me = await session(env);
  for (let i = 0; i < 5; i++) assert.equal((await post(me, 'nope')).status, 400, 'a bad voice is refused before the budget');
  assert.equal((await post(me, 'thalia')).status, 200);
  assert.equal((await post(me, 'luna')).status, 200);
  const r = await post(me, 'iris');
  assert.equal(r.status, 429);
  assert.ok(Number(r.headers.get('retry-after')) >= 1);
  assert.equal(runs.length, 2, 'the refused request never reached the model');
  assert.ok(me.logs.some(e => e.event === 'rate_limited' && e.bucket === 'studio'), JSON.stringify(me.logs));
});

test('a model failure is a generic 502 that carries no provider text', async () => {
  const { env } = world({}, { async run() { throw new Error('upstream secret detail 1234'); } }), me = await session(env);
  const r = await post(me, 'thalia');
  assert.equal(r.status, 502);
  assert.ok(!JSON.stringify(await r.json()).includes('upstream'));
});
