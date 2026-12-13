// ATL-125a: Entra v2 JWT validation (no network: fetch and now are injected).
import test from 'node:test';
import assert from 'node:assert/strict';
import { entraVerifier, EntraError } from '../src/entra.js';
import { makeKey, sign, claims, fakeFetch, b64u, TID, TID2, OID, CLIENT, NOW } from './entra-helpers.js';

const enc = new TextEncoder();
const K1 = await makeKey('kid-1'), K2 = await makeKey('kid-2');
const mk = (over = {}, sets = { [TID]: [K1] }) => {
  const fetch = fakeFetch(sets);
  let t = NOW;
  const v = entraVerifier({ fetch, now: () => t, tenants: [TID], audiences: [CLIENT], ...over });
  return { v, fetch, advance: ms => { t += ms; } };
};
const code = async p => { try { await p; } catch (e) { assert.ok(e instanceof EntraError); return e.code; } return 'none'; };

test('accepts a valid id token and returns the identity', async () => {
  const { v } = mk();
  const id = await v.verify(await sign(K1, claims({ nonce: 'n1' })), { kind: 'id', nonce: 'n1' });
  assert.equal(id.tid, TID); assert.equal(id.oid, OID); assert.equal(id.subject, `${TID}:${OID}`);
  assert.equal(id.email, 'ada@example.com'); assert.equal(id.name, 'Ada Lovelace'); assert.deepEqual(id.roles, ['ATLAS.Reviewer']);
});

test('email claim wins over preferred_username; subject is lowercased', async () => {
  const { v } = mk();
  const id = await v.verify(await sign(K1, claims({ email: 'a@x.org', oid: OID.toUpperCase() })), { kind: 'access' });
  assert.equal(id.email, 'a@x.org'); assert.equal(id.subject, `${TID}:${OID}`);
});

test('rejects alg none, HS256 and other algorithms (bad_alg) before any fetch', async () => {
  const { v, fetch } = mk();
  const p = Buffer.from(JSON.stringify(claims())).toString('base64url');
  for (const alg of ['none', 'HS256', 'RS384', 'ES256', 'PS256']) {
    const h = Buffer.from(JSON.stringify({ alg, kid: 'kid-1' })).toString('base64url');
    assert.equal(await code(v.verify(`${h}.${p}.${alg === 'none' ? '' : 'AAAA'}`, { kind: 'access' })), 'bad_alg', alg);
  }
  assert.equal(fetch.calls.length, 0);
});

test('malformed tokens give bad_token', async () => {
  const { v } = mk();
  for (const t of ['', 'a.b', 'a.b.c.d', '!!.!!.!!', undefined, 42]) assert.equal(await code(v.verify(t, { kind: 'access' })), 'bad_token');
});

test('bad signature and tampered payload give bad_sig', async () => {
  const { v } = mk();
  const t = await sign(K1, claims());
  const [h, , s] = t.split('.');
  const forged = `${h}.${b64u(enc.encode(JSON.stringify(claims({ roles: ['ATLAS.Admin'] }))))}.${s}`;
  assert.equal(await code(v.verify(forged, { kind: 'access' })), 'bad_sig');
  const other = await sign({ ...K2, kid: 'kid-1' }, claims());
  assert.equal(await code(v.verify(other, { kind: 'access' })), 'bad_sig');
});

test('issuer must be exactly the v2 issuer of the token tid', async () => {
  const { v } = mk();
  for (const iss of [`https://login.microsoftonline.com/${TID}/v2.0/`, `https://sts.windows.net/${TID}/`, `https://login.microsoftonline.com/${TID2}/v2.0`, `http://login.microsoftonline.com/${TID}/v2.0`, undefined]) {
    assert.equal(await code(v.verify(await sign(K1, claims({ iss })), { kind: 'access' })), 'bad_iss');
  }
});

test('tenant must be in the allow-list; no JWKS fetch for an unlisted or malformed tid', async () => {
  const { v, fetch } = mk({}, { [TID]: [K1], [TID2]: [K2] });
  assert.equal(await code(v.verify(await sign(K2, claims({ tid: TID2, iss: `https://login.microsoftonline.com/${TID2}/v2.0` })), { kind: 'access' })), 'tenant_not_allowed');
  assert.equal(await code(v.verify(await sign(K1, claims({ tid: '../evil', iss: 'x' })), { kind: 'access' })), 'tenant_not_allowed');
  assert.equal(await code(v.verify(await sign(K1, claims({ tid: undefined })), { kind: 'access' })), 'tenant_not_allowed');
  assert.equal(fetch.calls.length, 0);
});

test('multi-tenant: each allowed tenant uses its own keys; a key of tenant A cannot sign for tenant B', async () => {
  const { v } = mk({ tenants: `${TID}, ${TID2.toUpperCase()}` }, { [TID]: [K1], [TID2]: [K2] });
  const b = await v.verify(await sign(K2, claims({ tid: TID2, iss: `https://login.microsoftonline.com/${TID2}/v2.0` })), { kind: 'access' });
  assert.equal(b.tid, TID2);
  const cross = await sign({ ...K1, kid: 'kid-2' }, claims({ tid: TID2, iss: `https://login.microsoftonline.com/${TID2}/v2.0` }));
  assert.equal(await code(v.verify(cross, { kind: 'access' })), 'bad_sig');
});

test('audience: client id accepted, api:// form only when listed, others rejected', async () => {
  const { v } = mk();
  assert.equal(await code(v.verify(await sign(K1, claims({ aud: `api://${CLIENT}` })), { kind: 'access' })), 'bad_aud');
  assert.equal(await code(v.verify(await sign(K1, claims({ aud: 'other' })), { kind: 'access' })), 'bad_aud');
  assert.equal(await code(v.verify(await sign(K1, claims({ aud: undefined })), { kind: 'access' })), 'bad_aud');
  const listed = mk({ audiences: [CLIENT, `api://${CLIENT}`] }).v;
  assert.ok(await listed.verify(await sign(K1, claims({ aud: `api://${CLIENT}` })), { kind: 'access' }));
  assert.ok(await listed.verify(await sign(K1, claims({ aud: ['x', CLIENT] })), { kind: 'access' }));
});

test('time checks with 120 s skew: expired, not_yet_valid (nbf and iat)', async () => {
  const { v } = mk(); const s = NOW / 1000;
  assert.equal(await code(v.verify(await sign(K1, claims({ exp: s - 121 })), { kind: 'access' })), 'expired');
  assert.ok(await v.verify(await sign(K1, claims({ exp: s - 119 })), { kind: 'access' }));
  assert.equal(await code(v.verify(await sign(K1, claims({ nbf: s + 121 })), { kind: 'access' })), 'not_yet_valid');
  assert.ok(await v.verify(await sign(K1, claims({ nbf: s + 119 })), { kind: 'access' }));
  assert.equal(await code(v.verify(await sign(K1, claims({ iat: s + 121 })), { kind: 'access' })), 'not_yet_valid');
  assert.equal(await code(v.verify(await sign(K1, claims({ exp: undefined })), { kind: 'access' })), 'expired');
});

test('ver must be 2.0', async () => {
  const { v } = mk();
  for (const ver of ['1.0', undefined, 2]) assert.equal(await code(v.verify(await sign(K1, claims({ ver })), { kind: 'access' })), 'bad_version');
});

test('id token nonce must match; missing expected nonce also fails', async () => {
  const { v } = mk();
  assert.equal(await code(v.verify(await sign(K1, claims({ nonce: 'a' })), { kind: 'id', nonce: 'b' })), 'bad_nonce');
  assert.equal(await code(v.verify(await sign(K1, claims()), { kind: 'id', nonce: 'b' })), 'bad_nonce');
  assert.equal(await code(v.verify(await sign(K1, claims({ nonce: 'a' })), { kind: 'id' })), 'bad_nonce');
});

test('access token requiredRoles is any-of over the roles claim; scp and azp returned; delegated vs app-only', async () => {
  const { v } = mk();
  const del = await v.verify(await sign(K1, claims({ roles: undefined, scp: 'Interview.Run Read', azp: 'client-x', idtyp: 'user' })), { kind: 'access' });
  assert.equal(del.appOnly, false); assert.deepEqual(del.scp, ['Interview.Run', 'Read']); assert.equal(del.azp, 'client-x'); assert.deepEqual(del.roles, []);
  const app = await v.verify(await sign(K1, claims({ roles: ['ATLAS.Reviewer'], idtyp: 'app', azp: 'svc', sub: OID })), { kind: 'access', requiredRoles: ['ATLAS.Admin', 'ATLAS.Reviewer'] });
  assert.equal(app.appOnly, true); assert.deepEqual(app.scp, []);
  const inferredApp = await v.verify(await sign(K1, claims({ appid: 'legacy-app' })), { kind: 'access' });
  assert.equal(inferredApp.appOnly, true); assert.equal(inferredApp.azp, 'legacy-app');
  const inferredUser = await v.verify(await sign(K1, claims({ scp: 'x' })), { kind: 'access' });
  assert.equal(inferredUser.appOnly, false);
  assert.equal(await code(v.verify(await sign(K1, claims({ roles: ['Other'] })), { kind: 'access', requiredRoles: ['ATLAS.Admin'] })), 'missing_role');
  assert.equal(await code(v.verify(await sign(K1, claims({ roles: 'ATLAS.Admin' })), { kind: 'access', requiredRoles: ['ATLAS.Admin'] })), 'missing_role');
});

test('oid must be a UUID', async () => {
  const { v } = mk();
  assert.equal(await code(v.verify(await sign(K1, claims({ oid: 'nope' })), { kind: 'access' })), 'bad_claims');
});

test('JWKS is cached per tenant for cacheMs, then refetched', async () => {
  const { v, fetch, advance } = mk({ cacheMs: 1000 });
  const t = await sign(K1, claims({ exp: NOW / 1000 + 100000 }));
  await v.verify(t, { kind: 'access' }); await v.verify(t, { kind: 'access' });
  assert.equal(fetch.calls.length, 1);
  assert.equal(fetch.calls[0], `https://login.microsoftonline.com/${TID}/discovery/v2.0/keys`);
  advance(1500); await v.verify(t, { kind: 'access' });
  assert.equal(fetch.calls.length, 2);
});

test('key rotation: an unknown kid triggers exactly one refetch and then verifies', async () => {
  const sets = { [TID]: [K1] };
  const { v, fetch, advance } = mk({ minRefetchMs: 30000 }, sets);
  await v.verify(await sign(K1, claims()), { kind: 'access' });
  sets[TID] = [K1, K2]; advance(31000);
  assert.ok(await v.verify(await sign(K2, claims()), { kind: 'access' }));
  assert.equal(fetch.calls.length, 2);
});

test('kid flood: unknown kids cause at most one refetch per minRefetchMs window', async () => {
  const { v, fetch, advance } = mk({ minRefetchMs: 30000 });
  await v.verify(await sign(K1, claims()), { kind: 'access' });
  for (let i = 0; i < 50; i++) {
    const c = await code(v.verify(await sign(K1, claims(), { kid: 'bad-' + i }), { kind: 'access' }));
    assert.equal(c, 'unknown_kid');
  }
  assert.equal(fetch.calls.length, 1);
  advance(31000);
  await code(v.verify(await sign(K1, claims(), { kid: 'bad-x' }), { kind: 'access' }));
  assert.equal(fetch.calls.length, 2);
  for (let i = 0; i < 20; i++) await code(v.verify(await sign(K1, claims(), { kid: 'bad-y' + i }), { kind: 'access' }));
  assert.equal(fetch.calls.length, 2);
});

test('concurrent verifications share one JWKS fetch', async () => {
  const { v, fetch } = mk();
  const t = await sign(K1, claims());
  await Promise.all([1, 2, 3, 4, 5].map(() => v.verify(t, { kind: 'access' })));
  assert.equal(fetch.calls.length, 1);
});

test('JWKS unavailable gives jwks_unavailable; a failed refresh keeps the previous good keys', async () => {
  const down = entraVerifier({ fetch: fakeFetch({}, { fail: true }), now: () => NOW, tenants: [TID], audiences: [CLIENT] });
  assert.equal(await code(down.verify(await sign(K1, claims()), { kind: 'access' })), 'jwks_unavailable');
  let bad = false, t = NOW;
  const good = fakeFetch({ [TID]: [K1] });
  const fetch = async u => (bad ? { ok: false, status: 500, json: async () => ({}) } : good(u));
  const v = entraVerifier({ fetch, now: () => t, tenants: [TID], audiences: [CLIENT], cacheMs: 1000 });
  const tok = await sign(K1, claims({ exp: NOW / 1000 + 100000 }));
  await v.verify(tok, { kind: 'access' });
  bad = true; t += 5000;
  assert.ok(await v.verify(tok, { kind: 'access' }));
});

test('error messages carry no token, claim or key material', async () => {
  const { v } = mk();
  const tok = await sign(K1, claims({ aud: 'secret-audience-value', name: 'Sensitive Name' }));
  try { await v.verify(tok, { kind: 'access' }); assert.fail('should reject'); } catch (e) {
    for (const part of tok.split('.')) assert.ok(!e.message.includes(part) && !String(e.stack).includes(part));
    assert.ok(!/secret-audience-value|Sensitive Name|ada@example\.com/.test(e.message));
    assert.match(e.message, /^entra: [a-z_]+$/);
  }
});

test('audience: one client UUID in either case is the same audience; other spellings and URIs are not', async () => {
  const { v } = mk();
  const ok = async aud => code(v.verify(await sign(K1, claims({ aud })), { kind: 'access' }));
  assert.equal(await ok(CLIENT.toUpperCase()), 'none');
  assert.equal(await ok('{' + CLIENT + '}'), 'bad_aud');
  assert.equal(await ok('urn:uuid:' + CLIENT), 'bad_aud');
  assert.equal(await ok(CLIENT.replace(/-/g, '')), 'bad_aud');
  assert.equal(await ok(`API://${CLIENT}`), 'bad_aud');
});
