// HTTP surface of the reference library, run inside the LibraryStore Durable Object. Identity arrives only in
// headers the Worker overwrites after verifying the sign-in (x-atlas-user, x-atlas-role, x-atlas-email); CSRF and
// Origin are checked by the Worker before forwarding. Feature words go through the READY-gated registry
// (features.js) before the generic /:id routes; `env` is the LibraryStore DO's own env (vars and bindings).
import { featureRoutes } from './features.js';
import * as outreach from './outreach.js';
import * as profile from './profile.js';
import * as scim from './scim.js';
import { adminRoutes, journeyRoutes, privacyRoutes, deny } from './operate.js';
import { studioRoutes } from './studio.js';
import { insertRun } from './voice-runs.js';
import { libraryScale } from './scale-telemetry.js';
import { internalRoutes as privacyInternal } from './privacy-routes.js';
import { sweep as retentionSweep } from './retention.js';
import { holdRoutes } from './subject-rights.js';
import { secEvent, errorReason, errorFingerprint } from './security-log.js';
import { productionDemoConflict, resolveTenantEnforcement } from './authz.js';
import { sha256Hex } from './audit-chain.js';
import { obj } from './util.js';
import * as maintenance from './maintenance.js';
import * as inboundKeys from './inbound-keys.js'; // ATL-23
import { reportChain } from './maintenance.js';
import { registryRoutes } from './registry-routes.js';
import { migrationAdminRoutes, migrationSystemRoutes } from './migration-routes.js';
import { restoreRoutes } from './restore.js';
import { frozen } from './migration-plan.js';
import { rightsSystemRoutes } from './sealed-rights.js';
export const SYSTEM = { email: 'atlas', role: 'admin' }; // automatic review after a save
function scopedReviewer(user = {}) {
  return { email: 'atlas', role: 'admin', tenant: String(user.tenant || '').toLowerCase(), tenantEnforced: user.tenantEnforced === true };
}
// A rating engine exists: the review agent, or JEV with a key (docs/JEV_RATING.md §6.5).
const canRate = lib => !!(lib.complete || lib.rater?.available());
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

// Segments the library routes on. The platform URL parser has already resolved "." and "..", including "%2e".
// It keeps a trailing slash, a repeated slash, and "%2F". Empty segments are dropped here, and the words stay case-sensitive.
export function libraryParts(pathname) {
  return String(pathname || '').replace(/^\/api\/library\/?/, '').split('/').filter(Boolean);
}

// The same match the handlers use. privacyRoutes treats any later segment as POST privacy/delete.
// profile routes reject a third segment before delete, so only the two-segment form is a profile delete.
export function acceptedSubjectDelete(method, pathname) {
  if (method !== 'POST') return false;
  const parts = libraryParts(pathname);
  if (parts[0] === 'privacy' && parts[1] === 'delete') return true;
  return parts[0] === 'profile' && parts[1] === 'delete' && parts.length === 2;
}

// Errors with a status are the caller's refusals (answered as is). Anything else is logged as internal_error: its class and a stack
// fingerprint only, never the message (it can hold client data). `e` may be null or undefined (`throw null`).
// SQLite throws these with no HTTP status. A lock is temporary and a unique key is a conflict: neither is an internal error.
// ERR_SQLITE_ERROR is both, so the message and errcode decide. Anything else stays 500.
function sqliteRefusal(e) {
  const message = String(e?.message || ''), code = String(e?.code || ''), errcode = Number(e?.errcode);
  if (/database is locked/i.test(message) || code === 'SQLITE_BUSY' || code === 'ERR_SQLITE_BUSY' || errcode === 5) return { status: 503, body: { error: 'The library is temporarily unavailable.', code: 'SQLITE_BUSY' } };
  if (/unique constraint failed/i.test(message) || code === 'SQLITE_CONSTRAINT_UNIQUE' || errcode === 2067) return { status: 409, body: { error: 'That reference conflicts with one already stored.', code: 'SQLITE_CONSTRAINT' } };
  return null;
}
// ATL-23: the Idempotency-Key the Worker forwarded with a system call, with the hash of the body this object received. null when there is no key.
async function inboundIdentity(request, user, source, bodyHash) {
  const key = request.headers.get('idempotency-key');
  if (key === null) return null;
  const id = await inboundKeys.identify({ tenant: user.tenant, source, key, bodyHash });
  return id ?? { refuse: json({ error: 'The Idempotency-Key or the body hash was not accepted.', code: 'IDEMPOTENCY_KEY_INVALID' }, 400) };
}
async function failed(e, request, url, env, log) {
  if (e?.status) return json({ error: e.message, ...(e.code ? { code: e.code } : {}) }, e.status);
  const refused = sqliteRefusal(e);
  if (refused) return json(refused.body, refused.status);
  await secEvent(env, 'internal_error', { route: url.pathname, method: request.method, status: 500, reason: errorReason(e), fp: errorFingerprint(e), ray: request.headers.get('cf-ray') || '' }, log);
  return json({ error: 'The library could not complete that request.' }, 500);
}
export async function libraryRoutes(request, lib, options = {}) {
  const response = await routeLibrary(request, lib, options);
  // ATL-104: a write that succeeded may have queued a vector; push it after the response (one drain at a time, handed to waitUntil).
  if (request.method !== 'GET' && response.status < 400) { lib.wakeVectors?.(); await wakeOutbox(lib, request, options); }
  return response;
}
// ATL-20: a committed write that queued an outbox row makes the drain job due now and sets the alarm, so delivery does not wait for the daily cron.
// Without alarms (Node tests, dev/local-edge.mjs) the full maintenance pass drains it instead. Never fails the request.
async function wakeOutbox(lib, request, { storage = null, env = {} } = {}) {
  if (!lib.outboxDirty) return;
  lib.outboxDirty = false;
  if (!maintenance.alarmCapable(storage)) return;
  try {
    const user = { tenant: request.headers.get('x-atlas-tenant') || '', tenantEnforced: resolveTenantEnforcement(env, request.headers.get('x-atlas-tenant-enforced')) };
    maintenance.kick(lib, 'outbox-drain', user);
    await maintenance.ensureAlarm(storage, { at: maintenance.nextDue(lib, env) ?? 0 });
  } catch { /* the cron and the next alarm still run the job */ }
}
async function routeLibrary(request, lib, { waitUntil = p => p, env = {}, storage = null, log = line => console.log(line), chat = null, abort = null } = {}) {
  const demoConflict = productionDemoConflict(env);
  if (demoConflict) return json(demoConflict, 503);
  const url = new URL(request.url);
  // ATL-108: a source object frozen by the migration refuses every write (reads still work). Exempt: the migration's own routes, the lift of the flag,
  // and an erasure (the subject's right reaches the sealed copy too).
  // Review F5/F6: the delete-only rights routes are exempt too. Privacy delete and profile delete remove rows, a DPO's resolve of an erasure hold removes
  // content or records a decision, and rights/* are the system calls of the same fan-out and of the retention (none of them adds a story or a profile).
  const rightsRoute = acceptedSubjectDelete(request.method, url.pathname) || /^\/api\/library\/(erasure-holds\/[^/]+\/resolve|rights\/(targets|retention))\/?$/.test(url.pathname);
  if (request.method !== 'GET' && request.method !== 'HEAD' && frozen(lib) && !rightsRoute && !/^\/api\/(library\/(admin\/)?migration(\/|$)|privacy\/erase$)/.test(url.pathname)) {
    return json({ error: 'The library is read-only while it moves to its tenant store. Nothing was saved.', code: 'LIBRARY_READ_ONLY' }, 503);
  }
  if (url.pathname.startsWith('/api/privacy/')) {
    const user = { email: request.headers.get('x-atlas-user') || '', mail: (request.headers.get('x-atlas-email') || '').toLowerCase(), role: request.headers.get('x-atlas-role') || 'user',
      tenant: request.headers.get('x-atlas-tenant') || '', tenantEnforced: resolveTenantEnforcement(env, request.headers.get('x-atlas-tenant-enforced')), subj: request.headers.get('x-atlas-subj') || '' };
    if (!user.email) return json({ error: 'Sign in first.' }, 401);
    let body = {};
    if (request.method === 'POST') { try { body = await request.json(); } catch { return json({ error: 'Invalid JSON.' }, 400); } }
    try {
      const r = await privacyInternal({ lib, user, method: request.method, url, body, env, storage });
      if (r?.response) return r.response;
      return json(r.body, r.status || 200);
    } catch (e) {
      return failed(e, request, url, env, log);
    }
  }
  // idp: the sign-in name claims (x-atlas-idp, always written by the Worker from the verified token; WOW_ZERO_CONFIG §5.5).
  const user = { email: request.headers.get('x-atlas-user') || '', mail: (request.headers.get('x-atlas-email') || '').toLowerCase(), role: request.headers.get('x-atlas-role') || 'user',
    tenant: request.headers.get('x-atlas-tenant') || '', tenantEnforced: resolveTenantEnforcement(env, request.headers.get('x-atlas-tenant-enforced')), idp: profile.idpClaims(request.headers.get('x-atlas-idp')) };
  if (!user.email) return json({ error: 'Sign in first.' }, 401);
  const parts = libraryParts(url.pathname), method = request.method;
  if (method === 'POST' && parts[0] === 'insights' && !['admin', 'reviewer'].includes(user.role)) {
    return json({ error: 'Commercial insights are for reviewers.' }, 403);
  }
  let body = {};
  // Insights and reinstate equate an empty body with {}. Reinstate does not read the
  // body; the role check stays in reinstate() so a missing row is still 404.
  // Every other POST still rejects an empty body as invalid JSON.
  // ATL-23: a system call carrying an Idempotency-Key is identified by a hash of the bytes this object received, never by a header the caller sent.
  const bodyHash = method === 'POST' && user.role === 'system' && request.headers.has('idempotency-key') ? await inboundKeys.sha256Hex(await request.clone().arrayBuffer()) : null;
  if (method === 'POST' && (parts[0] === 'insights' || parts[1] === 'reinstate')) {
    const raw = await request.text();
    if (!String(raw || '').trim()) body = {};
    else { try { body = JSON.parse(raw); } catch { return json({ error: 'Invalid JSON.' }, 400); } }
  } else if (method === 'POST') { try { body = await request.json(); } catch { return json({ error: 'Invalid JSON.' }, 400); } }
  // The JSON text null parses to null; handlers default only an absent body to {} and would read null.<field> (a TypeError, answered 500).
  if (body === null) body = {};
  const ctx = { request, url, method, parts, body, user, lib, env, waitUntil, chat };
  try {
    // External confirmers reach feature words only (the registry limits them to `confirmations`); nothing else.
    if (user.role === 'external') { const r = await featureRoutes(ctx); return r ? json(r.body, r.status || 200) : json({ error: 'Not found.' }, 404); }
    if (!parts.length && method === 'GET') return json(lib.list(user, Object.fromEntries(url.searchParams)));
    if (!parts.length && method === 'POST') {
      const saved = await lib.upsert(user, body);
      if (!saved.unchanged && canRate(lib)) waitUntil(lib.review(scopedReviewer(user), saved.id, { budget: 'background', waitUntil }).catch(() => {})); // automatic quality review of this tenant only
      return json(saved, saved.unchanged ? 200 : 201);
    }
    const [id, action, arg] = parts;
    // System calls (set only by the Worker's trigger endpoint or its daily cron).
    if (user.role === 'system') {
      if (user.tenantEnforced === true && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(user.tenant || ''))) {
        return json({ error: 'ATLAS_SYSTEM_TENANT is not a verified tenant id. Maintenance was not run.' }, 403);
      }
      if (method === 'POST' && id === 'trigger') { // ATL-125b review fix: a SCIM-deprovisioned person gets no invitation (200, scimSuppressed)
        // Lazy schema (the outreach tables, the profile indexes the suppressor builds) is created BEFORE the transaction: a failed trigger rolls its
        // transaction back, and a table created inside it would be gone while the module still believes it exists.
        outreach.ensure(lib);
        const skip = scim.invitationSuppressor(lib, env, user.tenantEnforced === true ? user.tenant : '');
        const run = () => { const out = outreach.onTrigger(lib, user, body, undefined, { skip }); return { status: out?.scimSuppressed ? 200 : 201, body: out }; };
        const idem = await inboundIdentity(request, user, 'trigger', bodyHash); // ATL-23: the Worker requires the key; a call inside the object without one runs as before
        if (idem?.refuse) return idem.refuse;
        const r = idem ? inboundKeys.atomic(lib, idem, run) : run();
        return json(r.body, r.status);
      }
      // ATL-105: with a Durable Object alarm the system routes only enqueue the jobs and make sure the alarm is set; the work runs
      // in small slices from alarm(). Without one (Node tests, dev/local-edge.mjs) the same jobs are drained in this call.
      const alarmed = maintenance.alarmCapable(storage);
      if (method === 'POST' && id === 'verify-chain') {
        if (alarmed) {
          maintenance.kick(lib, 'chain-verify', user);
          await maintenance.ensureAlarm(storage, { at: maintenance.nextDue(lib, env) ?? 0 });
          return json({ queued: true, jobs: maintenance.status(lib), chain: lib.chainStatus() });
        }
        const r = await reportChain(lib, env, user.tenant);
        // brokenSeq: where the nightly pass found the damage (the row, or the checkpoint's seq). done: false means more slices remain.
        return json({ verified: r.ok === true && r.done !== false && r.ackRequired !== true, done: r.done !== false, reason: r.reason || (r.ok ? 'CHAIN_VERIFIED' : 'VERIFY_FAILED'), n: r.checked, head: String(r.head || '').slice(0, 16),
          ...(r.ackRequired ? { ackRequired: true } : {}), ...(r.ok ? {} : { brokenSeq: r.brokenSeq ?? null }) });
      }
      // ATL-104: one bounded unit of Vectorize work (queue a backfill slice, push a batch, flip finished tenants to ready). Counts only.
      if (method === 'POST' && id === 'vector-slice') return json(await lib.vectorRun({}));
      if (method === 'POST' && id === 'scan-stale') {
        if (alarmed) {
          maintenance.ensureAll(lib, user);
          await maintenance.ensureAlarm(storage, { at: maintenance.nextDue(lib, env) ?? 0 });
          return json({ queued: true, jobs: maintenance.status(lib) });
        }
        // The response is the same object main returns: scanStale, then the two dailies. Retention runs after that
        // count is taken, so an old draft is still counted as invited, and its keys are not added to the body.
        const { outs, errors } = await maintenance.drain(lib, user, { env });
        const payload = { invited: outs['scan-stale']?.invited ?? 0, ...outs['outreach-daily'], ...outs['profile-daily'] };
        const failed = errors.find(e => e.name === 'profile-daily');
        if (failed) throw failed.thrown ?? new Error('profile daily failed');
        return json(payload);
      }
      if (id === 'migration') { const r = await migrationSystemRoutes(ctx, { storage }); return json(r.body, r.status || 200); } // ATL-108: the tenant object's side of the copy
      if (id === 'rights') { const r = await rightsSystemRoutes(ctx, { storage }); return json(r.body, r.status || 200); } // ATL-108 review: which objects hold a subject, retention of the sealed object
      if (id === 'registry') { const r = await registryRoutes(ctx, { storage }); return json(r.body, r.status || 200); } // ATL-107: tenant list, self registration, the daily walk
      if (id === 'studio') { const r = await studioRoutes(ctx, parts.slice(1), 'plain'); return json(r.body, r.status || 200); } // the Interview object reads the active config here
      if (id === 'scim') { const r = scim.storeRoutes(ctx); return json(r.body, r.status || 200); } // ATL-125b: the SCIM user table of this tenant (the Worker's /scim/v2 and its lockout check)
      if (method === 'POST' && id === 'voice-runs' && parts.length === 1) return json(insertRun(lib, user, body), 201); // the Interview object's one summary per session
      const idem = method === 'POST' && id === 'directory' && action === 'import' ? await inboundIdentity(request, user, 'directory', bodyHash) : null;
      if (idem?.refuse) return idem.refuse;
      const run = async () => { const sys = await featureRoutes(ctx); return sys ? { status: sys.status || 200, body: sys.body } : { status: 404, body: { error: 'Not found.' } }; };
      const r = idem ? await inboundKeys.staged(lib, idem, run) : await run();
      return json(r.body, r.status);
    }
    const f = await featureRoutes(ctx);
    if (f) return json(f.body, f.status || 200);
    if (id === 'voice-runs') return json({ error: 'Voice runs are written by the interview service only.' }, 403);
    if (id === 'admin' && action === 'scale' && method === 'GET' && parts.length === 2) { deny(user); return json(libraryScale(lib, { storage, env })); } // ATL-113: bounded scale signals (voice_runs window, store probes, request ring)
    if (id === 'admin' && action === 'chain' && method === 'POST' && arg === 'acknowledge' && parts.length === 3) {
      // ATL-105: the only way to clear a sticky damaged chain. Admin role (the Worker checked the CSRF token); the reason is audited, the security line has numbers and hashes only.
      deny(user);
      const r = lib.acknowledgeChain(user, obj(body).reason);
      await secEvent(env, 'audit_chain_ok', { reason: 'CHAIN_ACKNOWLEDGED', n: r.was?.seq ?? r.seq, head: String(r.head || '').slice(0, 16) });
      return json({ acknowledged: true, was: r.was, seq: r.seq });
    }
    if (id === 'admin' && action === 'chain' && method === 'GET' && parts.length === 2) { deny(user); return json(lib.chainStatus()); } // ATL-101: checkpoint, verified_through, and where a damaged chain broke
    if (id === 'admin' && action === 'vectors' && method === 'GET' && parts.length === 2) { deny(user); return json(lib.vectorStatus()); } // ATL-104: backfill, outbox and dead-letter counts per tenant hash
    if (id === 'admin' && action === 'outbox' && method === 'GET' && parts.length === 2) { deny(user); return json(lib.outboxStatus(user)); } // ATL-20: counts by target and status, dead letters (ids and codes)
    if (id === 'outbox' && method === 'POST' && arg === 'replay' && parts.length === 3) { deny(user); return json(lib.outboxReplay(user, action)); } // ATL-20: admin only; origin, CSRF and the hourly budget are spent at the Worker
    if (id === 'admin' && action === 'restore') { const r = await restoreRoutes(ctx, { storage, abort, log }); return json(r.body, r.status || 200); } // ATL-112: point-in-time restore of this one object, dry run first
    if (id === 'admin' && action === 'migration') { const r = await migrationAdminRoutes(ctx, { storage }); return json(r.body, r.status || 200); } // ATL-108: start, inspect, restart, lift read-only
    if (id === 'admin') { const r = await adminRoutes(ctx); return json(r.body, r.status || 200); }
    if (id === 'studio') { deny(user); const r = await studioRoutes(ctx, parts.slice(1), 'plain'); return json(r.body, r.status || 200); }
    if (id === 'journey') { const r = await journeyRoutes(ctx); return json(r.body, r.status || 200); }
    if (id === 'erasure-holds') { const r = holdRoutes(ctx); return json(r.body, r.status || 200); }
    if (id === 'privacy') { const r = await privacyRoutes(ctx); return json(r.body, r.status || 200); }
    if (method === 'POST' && id === 'recommend') return json(await lib.recommend(user, body));
    if (method === 'POST' && id === 'merge') { const saved = await lib.merge(user, body); if (canRate(lib)) waitUntil(lib.review(scopedReviewer(user), saved.id, { budget: 'background', waitUntil }).catch(() => {})); return json(saved); }
    if (method === 'GET' && id === 'analytics') return json(lib.analytics(user));
    if (method === 'POST' && id === 'insights') return json(await lib.insights(user));
    if (method === 'GET' && id === 'export') return json(lib.exportAll(user));
    if (method === 'POST' && id === 'import') { const out = await lib.importAll(user, body); return json(out); }
    if (id === 'invitations') {
      if (method === 'GET' && !action) return json({ items: lib.invitations({ ...user, all: url.searchParams.get('all') === '1' }) });
      if (method === 'POST' && !action) { if (!['admin', 'reviewer'].includes(user.role)) return json({ error: 'Only a reviewer can schedule interviews for others.' }, 403); return json(lib.invite(user.email, body, user), 201); }
      if (method === 'POST' && action) return json(lib.updateInvitation(user, action, body));
    }
    if (method === 'POST' && action === 'slides') return json(await lib.slides(user, id, body));
    if (method === 'GET' && !action) return json(lib.get(user, id));
    if (method === 'GET' && action === 'revisions' && arg) return json(lib.revision(user, id, arg));
    // "Rate again" (and the consent "Allow"): a person is waiting; a second opinion continues in waitUntil.
    if (method === 'POST' && action === 'review') return json(await lib.review(user, id, { budget: 'interactive', waitUntil }));
    if (method === 'POST' && action === 'validate') return json(lib.validate(user, id, body));
    if (method === 'POST' && action === 'withdraw') return json(lib.withdraw(user, id, body));
    if (method === 'POST' && action === 'reinstate') return json(lib.reinstate(user, id));
    return json({ error: 'Not found.' }, 404);
  } catch (e) {
    return failed(e, request, url, env, log);
  }
}
