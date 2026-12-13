// ATL-68 step 2: what the Interview object does with the draft header, before any session exists.
import { world, fakeLibrary, draftOf, DRAFT } from './sandbox-do-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';

const STUDIO = { 'x-atlas-studio-draft': DRAFT, 'x-atlas-studio-consultant': '1' };

test('ATL-68: a draft that loads is pinned: the session runs the draft config, and the published runtime is never asked for', async () => {
  const draft = await draftOf(c => { c.persona.challenge = 'Sandbox challenge, once.'; });
  const w = world({ library: fakeLibrary({ drafts: { [DRAFT]: draft } }) });
  const res = await w.connect(STUDIO); await w.settle();
  assert.equal(res.status, 101);
  const s = w.session();
  assert.ok(s, 'a session is installed');
  assert.equal(s.configHash, draft.hash); assert.equal(s.configSource, 'draft');
  assert.ok(!w.library.calls.some(c => c.path === '/api/library/studio/runtime'), 'the published config is not fetched for a sandbox');
  assert.ok(w.library.calls.some(c => c.path === `/api/library/studio/drafts/${DRAFT}/runtime` && c.role === 'admin'));
  assert.equal(w.io.ctx.storage.m.has('interaction:lkg'), false, 'no last-known-good is written');
});

test('ATL-68: a missing draft refuses the session with a clear error event and a close; no session, no published fallback', async () => {
  const w = world({ library: fakeLibrary({ drafts: {} }) });
  const res = await w.connect(STUDIO); await w.settle();
  assert.equal(res.status, 101);
  const ev = w.events(res);
  assert.equal(ev.length, 1); assert.equal(ev[0].type, 'error'); assert.match(ev[0].message, /Studio test cannot start/);
  assert.equal(res.webSocket.peer.closed, true);
  assert.equal(w.session(), null);
  assert.ok(!w.library.calls.some(c => c.path === '/api/library/studio/runtime'), 'never falls back to the published config');
});

test('ATL-68: an invalid draft, a hash mismatch and a library error all refuse the same way', async () => {
  const good = await draftOf(c => { c.persona.challenge = 'Fine.'; });
  const tampered = { ...good, data: { ...good.data, persona: { ...good.data.persona, challenge: 'Edited after hashing.' } } };
  for (const draft of [tampered, () => new Response('x', { status: 500 }), () => { throw new Error('boom'); }]) {
    const w = world({ library: fakeLibrary({ drafts: { [DRAFT]: draft } }) });
    const res = await w.connect(STUDIO); await w.settle();
    assert.equal(w.events(res)[0]?.type, 'error'); assert.equal(w.session(), null); assert.equal(res.webSocket.peer.closed, true);
  }
});

test('ATL-68: a refused sandbox does not replace a live session of the same person', async () => {
  const w = world({ library: fakeLibrary({ drafts: {} }) });
  const first = await w.connect({}); await w.settle();
  const live = w.session(); assert.ok(live);
  const refused = await w.connect(STUDIO); await w.settle();
  assert.equal(w.events(refused)[0].type, 'error');
  assert.equal(w.session(), live, 'the running interview is untouched'); assert.ok(!live.finished);
  first.webSocket.peer.fire('close');
});

test('ATL-68: the Interview object re-checks the role: a draft header without an admin role is refused', async () => {
  const draft = await draftOf();
  const w = world({ library: fakeLibrary({ drafts: { [DRAFT]: draft } }) });
  const res = await w.connect({ ...STUDIO, 'x-atlas-role': 'user', 'x-atlas-admin': '0' }); await w.settle();
  assert.equal(w.events(res)[0].type, 'error'); assert.equal(w.session(), null);
});

test('ATL-68: no draft header is the unchanged path: the published runtime is asked for', async () => {
  const w = world();
  await w.connect({}); await w.settle();
  assert.ok(w.library.calls.some(c => c.path === '/api/library/studio/runtime'));
  assert.ok(w.session()); assert.notEqual(w.session().configSource, 'draft');
});

// ATL-68 review: a sandbox interview is about a synthetic project. It must not read the tenant's real win-loop library (story gaps, win hint).
test('ATL-68 review: a sandbox session is given no win hint and no gap resolver; a real interview keeps both', async () => {
  const draft = await draftOf();
  const w = world({ library: fakeLibrary({ drafts: { [DRAFT]: draft } }) });
  await w.connect(STUDIO); await w.settle();
  const s = w.session();
  assert.equal(s.configSource, 'draft');
  assert.equal(s.winHint, null, 'no win hint from the tenant library'); assert.equal(s.gaps, null, 'no gap resolver for the tenant library');
  const real = world({ library: fakeLibrary() });
  await real.connect({}); await real.settle();
  assert.equal(typeof real.session().winHint, 'function'); assert.equal(typeof real.session().gaps, 'function');
});
