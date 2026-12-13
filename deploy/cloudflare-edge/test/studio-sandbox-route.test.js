// ATL-68 step 1: the /api/voice route reads ?studio=<draftId>&as=consultant|admin for a verified admin only, and the draft headers the
// Interview object trusts are set by the Worker alone. Fakes only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { session, ORIGIN, ENV } from './security-harness.js';

const ID = 'a'.repeat(32);
const wsHeaders = { Upgrade: 'websocket', Origin: ORIGIN };
const ADMIN = { custom: { roles: ['ATLAS.Admin'] } };
const env = (fwd, extra = {}) => ({ ...ENV, DATA_MODE: undefined, ATLAS_TENANT_ISOLATION: 'local-synthetic', ATLAS_ADMIN_ROLES: 'ATLAS.Admin',
  INTERVIEW: { idFromName: n => n, get: () => ({ fetch: async r => { fwd.push(r); return new Response('ok'); } }) }, ...extra });
const go = async (claims, query, headers = {}) => {
  const fwd = [], me = await session(env(fwd), claims), res = await me.go('/api/voice' + query, { headers: { ...wsHeaders, ...headers } }, env(fwd));
  return { res, fwd: fwd[0] };
};

test('ATL-68: a verified admin with ?studio=<id>&as=consultant reaches the Interview object with the two draft headers set', async () => {
  const { res, fwd } = await go(ADMIN, `?studio=${ID}&as=consultant`);
  assert.equal(res.status, 200);
  assert.equal(fwd.headers.get('x-atlas-studio-draft'), ID);
  assert.equal(fwd.headers.get('x-atlas-studio-consultant'), '1');
});

test('ATL-68: as=admin (or no "as") is the admin experience; any other "as" value is refused', async () => {
  assert.equal((await go(ADMIN, `?studio=${ID}&as=admin`)).fwd.headers.get('x-atlas-studio-consultant'), '0');
  assert.equal((await go(ADMIN, `?studio=${ID}`)).fwd.headers.get('x-atlas-studio-consultant'), '0');
  const bad = await go(ADMIN, `?studio=${ID}&as=root`);
  assert.equal(bad.res.status, 400); assert.equal(bad.fwd, undefined);
});

test('ATL-68: a draft id that is not 32 hex characters is refused before any object is touched', async () => {
  for (const id of ['x', 'A'.repeat(32), 'a'.repeat(31), 'a'.repeat(33), '../etc', 'a'.repeat(32) + '%00']) {
    const { res, fwd } = await go(ADMIN, `?studio=${encodeURIComponent(id)}&as=consultant`);
    assert.equal(res.status, 400, id); assert.equal(fwd, undefined);
  }
  const empty = await go(ADMIN, '?studio=&as=consultant');
  assert.equal(empty.res.status, 400);
});

test('ATL-68: a non-admin with ?studio is refused with 403 JSON and nothing is forwarded', async () => {
  for (const claims of [{}, { custom: { roles: ['ATLAS.Reviewer'] } }, { custom: { roles: ['ATLAS.Presales'] } }]) {
    const { res, fwd } = await go(claims, `?studio=${ID}&as=consultant`);
    assert.equal(res.status, 403); assert.match(res.headers.get('content-type'), /json/); assert.ok((await res.json()).error);
    assert.equal(fwd, undefined);
  }
});

test('ATL-68: no ?studio means no draft headers, and browser-sent copies are always deleted (for an admin and for anyone else)', async () => {
  const spoof = { 'x-atlas-studio-draft': ID, 'x-atlas-studio-consultant': '1' };
  for (const claims of [{}, ADMIN]) {
    const { fwd } = await go(claims, '', spoof);
    assert.equal(fwd.headers.get('x-atlas-studio-draft'), null); assert.equal(fwd.headers.get('x-atlas-studio-consultant'), null);
  }
  const mixed = await go(ADMIN, `?studio=${ID}&as=consultant`, { 'x-atlas-studio-draft': 'b'.repeat(32), 'x-atlas-studio-consultant': '0' });
  assert.equal(mixed.fwd.headers.get('x-atlas-studio-draft'), ID, 'the query wins; the spoofed header is replaced');
  assert.equal(mixed.fwd.headers.get('x-atlas-studio-consultant'), '1');
});

test('ATL-68: the voice gate lease is still taken for a sandbox start (it counts against the cap like any other)', async () => {
  const fwd = [], calls = [];
  const gate = { idFromName: n => n, get: () => ({ fetch: async r => { calls.push(await r.json()); return new Response(JSON.stringify({ admitted: true, token: 't' })); } }) };
  const e = env(fwd, { VOICE_GATE: gate, VOICE_GATE_CAP: '2', TALKER_MODEL: '@cf/meta/llama-3.3-70b-instruct-fp8-fast' });
  const me = await session(e, ADMIN);
  const res = await me.go(`/api/voice?studio=${ID}&as=consultant`, { headers: wsHeaders }, e);
  assert.equal(res.status, 200); assert.equal(calls[0].sandbox, true);
});
