// Test-only helpers for the Entra module: RSA keys, a fake JWKS fetch, token signing. No network.
const enc = new TextEncoder();
export const b64u = buf => { let s = ''; for (const b of new Uint8Array(buf)) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
export const TID = '11111111-1111-4111-8111-111111111111';
export const TID2 = '22222222-2222-4222-8222-222222222222';
export const OID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const CLIENT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
export const NOW = 1_800_000_000_000;

export async function makeKey(kid) {
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const jwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid, use: 'sig', alg: 'RS256' };
  return { kid, privateKey: pair.privateKey, jwk };
}

export async function sign(key, payload, header = {}) {
  const h = b64u(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: key.kid, ...header })));
  const p = b64u(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key.privateKey, enc.encode(h + '.' + p));
  return h + '.' + p + '.' + b64u(sig);
}

export const claims = (over = {}) => ({
  iss: `https://login.microsoftonline.com/${TID}/v2.0`, tid: TID, oid: OID, sub: 'pairwise-sub', aud: CLIENT, ver: '2.0',
  iat: NOW / 1000 - 10, nbf: NOW / 1000 - 10, exp: NOW / 1000 + 3600, name: 'Ada Lovelace', preferred_username: 'ada@example.com',
  roles: ['ATLAS.Reviewer'], ...over,
});

// Fake fetch serving per-tenant JWKS. `sets` maps tid -> array of keys; records every call.
export function fakeFetch(sets, { fail = false } = {}) {
  const f = async url => {
    f.calls.push(String(url));
    const m = /^https:\/\/login\.microsoftonline\.com\/([^/]+)\/discovery\/v2\.0\/keys$/.exec(String(url));
    if (fail || !m || !sets[m[1]]) return { ok: false, status: 503, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ keys: sets[m[1]].map(k => k.jwk) }) };
  };
  f.calls = [];
  return f;
}
