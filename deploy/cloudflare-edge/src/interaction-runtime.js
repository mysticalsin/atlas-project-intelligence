// Runtime resolution of the interaction config for one interview (ATL-60 decision section 2, ATL-66). Called by the Interview Durable Object
// at the WebSocket upgrade, before the Session exists, and never throws. The chain is:
//   published   GET studio/runtime from the LibraryStore as the system role, for the tenant the Worker verified (libraryStub, ATL-107),
//               with a 1,500 ms timeout. The answer is re-validated here (a library row is not trusted): a config that fails validation
//               for publishing, whose hash does not match its data, or that is malformed counts as a failure.
//   last-known-good  the copy this Durable Object kept from its last successful resolve (own storage, tagged with the tenant it came from).
//   v0          the compiled default, which is what production did before the Studio existed.
// The caller pins the result for the whole session: a publish or rollback only reaches the next interview.
import { DEFAULT_V0, VOICE_ALLOWLIST, validate, hashConfig, sandboxTalker } from './interaction.js';
import { libraryStub } from './library-stub.js';

export const RESOLVE_TIMEOUT_MS = 1500;
export const LKG_KEY = 'interaction:lkg';
const HASH = /^[0-9a-f]{64}$/;
let v0Hash = null;
const defaultHash = () => (v0Hash ||= hashConfig(DEFAULT_V0));
const clone = x => JSON.parse(JSON.stringify(x));
const tenantOf = identity => String(identity?.tenant || '').trim().toLowerCase();

// A runtime answer is usable only if it is a whole, valid, publishable config whose hash is the hash of its data (version 0: the compiled default).
async function accept(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const { version, hash, data } = body;
  if (!Number.isInteger(version) || version < 0 || typeof hash !== 'string' || !HASH.test(hash) || !data || typeof data !== 'object' || Array.isArray(data)) return null;
  try {
    if (validate(data, { forPublish: true }).errors.length) return null; // sandbox-only voices and talkers, reserved markers, bounds: all refused for a consultant
    if (await hashConfig(data) !== hash) return null;
    if (version === 0 && hash !== await defaultHash()) return null;
  } catch { return null; }
  return { version, hash, data };
}

async function fromLibrary(env, identity, timeoutMs) {
  if (!env?.LIBRARY) return null;
  let timer; const ctl = new AbortController();
  try {
    const request = new Request('https://atlas.internal/api/library/studio/runtime', { method: 'GET', signal: ctl.signal, headers: {
      'x-atlas-user': String(identity?.user || ''), 'x-atlas-role': 'system', 'x-atlas-email': '',
      'x-atlas-tenant': String(identity?.tenant || ''), 'x-atlas-tenant-enforced': identity?.tenantEnforced ? '1' : '0' } });
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => { ctl.abort(); reject(new Error('timeout')); }, timeoutMs); });
    const res = await Promise.race([libraryStub(env, identity?.tenant).fetch(request), timeout]);
    if (!res?.ok) return null;
    const body = await Promise.race([res.json(), timeout]);
    const found = await accept(body);
    return found ? { ...found, fallback: body.source === 'fallback' } : null; // a pointer at a missing row answers v0 with source "fallback"
  } catch { return null; } finally { clearTimeout(timer); }
}

async function fromKeptCopy(storage, tenant) {
  try {
    const kept = await storage?.get(LKG_KEY);
    if (!kept || typeof kept !== 'object' || kept.tenant !== tenant) return null; // never serve another tenant's copy
    return await accept(kept);
  } catch { return null; }
}

async function keep(storage, tenant, found) {
  try {
    const kept = await storage?.get(LKG_KEY);
    if (kept && kept.tenant === tenant && kept.version === found.version && kept.hash === found.hash) return;
    await storage?.put(LKG_KEY, { version: found.version, hash: found.hash, data: found.data, tenant });
  } catch { /* a failed write never fails an interview */ }
}

// -> { version, hash, data, source: 'published' | 'last-known-good' | 'v0', ms }. Never throws.
export async function resolveInteraction({ env, identity, storage, timeoutMs = RESOLVE_TIMEOUT_MS, now = () => Date.now() } = {}) {
  const t0 = now(), tenant = tenantOf(identity), done = (found, source) => ({ version: found.version, hash: found.hash, data: found.data, source, ms: Math.max(0, Math.round(now() - t0)) });
  try {
    const live = await fromLibrary(env, identity, timeoutMs);
    if (live && !live.fallback) { await keep(storage, tenant, live); return done(live, 'published'); }
    const kept = await fromKeptCopy(storage, tenant); // no usable answer (or a dangling pointer, which is the library's v0 fallback)
    if (kept) return done(kept, 'last-known-good');
  } catch { /* fall through to version 0 */ }
  return done({ version: 0, hash: await defaultHash(), data: clone(DEFAULT_V0) }, 'v0');
}

// The one metric line of a resolve: numbers and enum labels only. No tenant, no person, no text.
export const interactionMetric = r => ({ version: r.version, hash8: String(r.hash).slice(0, 8), source: r.source, ms: r.ms });

// ATL-68: the Studio sandbox. One draft's runtime, read as the verified admin (the library's draft route is admin-only and tenant-scoped),
// checked as a SANDBOX config (forPublish false: sandbox-only voices and talkers are allowed here and nowhere else) and against its own hash.
// It never touches last-known-good and never falls back: a draft that cannot be loaded refuses the session, because running the published
// config or v0 would record a test of something that was not the draft. -> { ok: true, version: 0, hash, data, source: 'draft', draft, ms } | { ok: false, message }.
export const SANDBOX_REFUSED = 'This Studio test cannot start: the draft could not be loaded for you. Nothing was run and no published setting was used. Reload the Studio and try again.';
const DRAFT_ID = /^[0-9a-f]{32}$/;
// What a draft names that the Session cannot actually run. validate(forPublish:false) also accepts the ATL-74 provider voices, but until
// ATL-74 is wired the Session runs only the Workers AI voices and the allowlisted talkers; swapping in the environment voice would record
// a test of this draft hash that the admin never heard. Returns a message or ''.
export function unrunnable(data) {
  for (const lang of ['en', 'es']) {
    const v = data.voice?.[lang];
    if (v !== undefined && !VOICE_ALLOWLIST[lang].includes(v)) return `This draft names the voice "${String(v).slice(0, 60)}", which a Studio test cannot run yet (provider voices wait for ATL-74). Nothing was run. Pick a Workers AI voice to test it live.`;
  }
  if (data.talker !== undefined && !sandboxTalker(data.talker)) return 'This draft names a talker model the Studio test cannot run. Nothing was run.';
  return '';
}
export async function resolveSandbox({ env, identity, draft, timeoutMs = RESOLVE_TIMEOUT_MS, now = () => Date.now() } = {}) {
  const t0 = now(), refused = { ok: false, message: SANDBOX_REFUSED };
  if (!env?.LIBRARY || identity?.role !== 'admin' || !DRAFT_ID.test(String(draft))) return refused;
  let timer; const ctl = new AbortController();
  try {
    const request = new Request(`https://atlas.internal/api/library/studio/drafts/${draft}/runtime`, { method: 'GET', signal: ctl.signal, headers: {
      'x-atlas-user': String(identity.user || ''), 'x-atlas-role': 'admin', 'x-atlas-email': String(identity.mail || ''),
      'x-atlas-tenant': String(identity.tenant || ''), 'x-atlas-tenant-enforced': identity.tenantEnforced ? '1' : '0' } });
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => { ctl.abort(); reject(new Error('timeout')); }, timeoutMs); });
    const res = await Promise.race([libraryStub(env, identity.tenant).fetch(request), timeout]);
    if (!res?.ok) return refused;
    const body = await Promise.race([res.json(), timeout]);
    if (!body || typeof body !== 'object' || Array.isArray(body) || body.version !== 'draft' || typeof body.hash !== 'string' || !HASH.test(body.hash)) return refused;
    const { hash, data } = body;
    if (!data || typeof data !== 'object' || Array.isArray(data) || validate(data, { forPublish: false }).errors.length || await hashConfig(data) !== hash) return refused;
    const why = unrunnable(data);
    if (why) return { ok: false, message: why };
    return { ok: true, version: 0, hash, data, source: 'draft', draft, ms: Math.max(0, Math.round(now() - t0)) };
  } catch { return refused; } finally { clearTimeout(timer); }
}
