// ATLAS edge deployment entry: Cloudflare Worker + one Durable Object per signed-in person.
import { DurableObject } from 'cloudflare:workers';
import page from './atlas.html';
import { handle, scheduled, workersAI } from './app.js';
import { jevRanker } from './jev.js';
import { Session } from './session.js';
import { SessionSlot } from './session-slot.js';
import { storyRater } from './rating.js';
import { breakerStore } from './egress.js';
import { libraryRoutes } from './library-routes.js';
import { alarm as maintenanceAlarm } from './maintenance.js';
import { hindsight, recallQuery, memoryNote, jevRelevant } from './memory.js';
import { memoryRoutes } from './memory-routes.js';
import { resolveForInterview } from './gaps.js';
import { fetchWinHint } from './winloop.js';
import { teamsClient } from './teams.js';
import { openDurableLibrary } from './library-store.js';
import { limitRoute } from './ratelimit.js';
import { loadState, memoryAllowed, recordConsent } from './privacy.js';
import { auditKey } from './audit-chain.js';
import { postRun } from './voice-runs.js';
import { resolveInteraction, resolveSandbox } from './interaction-runtime.js';
import { HEARTBEAT_MS } from './voice-gate-core.js';
import { REQUEST_RING, newMeter, metricLine, sampled } from './scale-telemetry.js';
import { routeTemplate } from './security-log.js';
import { maybeRegister } from './tenant-registry.js';
import { lockoutWatch } from './scim.js';
import { liveEnv, loadSwitches, switchesStale, operatorLocal } from './switches.js';
import { BLOCKED_MESSAGE } from './kill-switches.js';
import { secEvent } from './security-log.js';
export { VoiceGate } from './voice-gate.js'; // ATL-109: the global admission gate (one instance, idFromName('gate'))

// Same project-tag rule as jevRelevant. A failed check does not answer, so another
// project's memory is not kept. Untagged text is not treated as this project.
export function memoriesAfterFailedRelevance(found, project) {
  const current = 'project:' + String(project?.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  const rows = Array.isArray(found) ? found : [];
  const kept = [];
  for (let i = 0; i < rows.length; i++) {
    const tags = rows[i] && Array.isArray(rows[i].tags) ? rows[i].tags : null;
    if (tags && tags.includes(current)) kept.push(rows[i]);
  }
  return kept;
}

export default {
  fetch: (request, env, ctx) => handle(request, env, page, { waitUntil: p => ctx.waitUntil(p), log: line => console.log(line) }),
  // Daily: references not updated for six months get an update invitation for their owner (never auto-sent).
  scheduled,
};

export class Interview extends DurableObject {
  // ATL-46: this.env is the live env: its six switch variables follow the isolate's cache of the stored kill switches, so the session, its model adapter and the clients built from
  // it see a stored change as soon as the cache is refreshed. Every request of this object refreshes it first (one bounded read per TTL, never a failure).
  constructor(ctx, env) { super(ctx, env); this.env = liveEnv(env); this.slot = new SessionSlot(); this.hs = hindsight(this.env); }

  async fetch(request) {
    await loadSwitches(this.env, { waitUntil: p => this.ctx.waitUntil(p) });
    const url = new URL(request.url);
    if (url.pathname === '/api/limit') return limitRoute(request, this.ctx.storage);
    if (url.pathname === '/api/consent' && request.method === 'POST') {
      let wanted; try { wanted = await request.json(); } catch { return new Response(JSON.stringify({ error: 'Invalid JSON.' }), { status: 400, headers: { 'Content-Type': 'application/json' } }); }
      const who = { user: request.headers.get('x-atlas-user') || '', role: request.headers.get('x-atlas-role') || 'user', mail: request.headers.get('x-atlas-email') || '', subj: request.headers.get('x-atlas-subj') || '', tenant: request.headers.get('x-atlas-tenant') || '' };
      try {
        const state = await recordConsent(this.ctx.storage, this.env, who, wanted);
        return new Response(JSON.stringify(state), { headers: { 'Content-Type': 'application/json' } });
      } catch (e) { return new Response(JSON.stringify({ error: e.message || 'Consent was not recorded.' }), { status: 400, headers: { 'Content-Type': 'application/json' } }); }
    }
    if (url.pathname.startsWith('/api/memory')) return memoryRoutes(request, { storage: this.ctx.storage, hs: this.hs, env: this.env });
    // Private memory for this person's interview: recall before the opening, JEV relevance check when configured.
    // Recall stays off until this object has a granted memory purpose (privacy.js). The memoryOff flag still wins.
    const bank = request.headers.get('x-atlas-bank') || '', metric = (name, values) => console.log(JSON.stringify({ atlas_metric: name, ...values }));
    const consent = await loadState(this.ctx.storage);
    const memory = this.hs && bank && memoryAllowed(consent) && (await this.ctx.storage.get('memoryOff')) !== true ? async project => {
      const t0 = Date.now(); let found = await this.hs.recall(bank, recallQuery(project), { tags: project?.id && project.id !== 'new' ? ['project:' + project.id] : undefined });
      const n = found.length; let checked = 0;
      try {
        const j = await jevRelevant(this.env, found, project);
        found = j.memories;
        checked = j.checked;
      } catch {
        metric('memory_jev_error', {});
        found = memoriesAfterFailedRelevance(found, project);
      }
      metric('memory_recall', { ms: Date.now() - t0, found: n, kept: found.length, jev_checked: checked });
      return memoryNote(found);
    } : null;
    // The verified identity the Worker forwarded (always overwritten there), for gap requests, the win hint and the interaction config.
    const identity = { user: request.headers.get('x-atlas-user') || '', role: request.headers.get('x-atlas-role') || 'user', mail: request.headers.get('x-atlas-email') || '', tenant: request.headers.get('x-atlas-tenant') || '', tenantEnforced: request.headers.get('x-atlas-tenant-enforced') === '1' };
    // ATL-66: the interaction config is resolved once, here, before the socket is accepted (so no client message can arrive before the listener
    // exists), within 1,500 ms and never failing: published, else this object's last-known-good copy, else compiled v0. The Session pins it.
    // ATL-68: a Studio sandbox start (the Worker set the draft header for a verified admin only; the role is checked again here) loads that one draft
    // instead, as the verified admin, never touching last-known-good. A draft that cannot be loaded refuses the session below: it never runs the
    // published config or v0, because the run would then be recorded as a test of something it was not.
    const studioDraft = request.headers.get('x-atlas-studio-draft') || '';
    const interaction = studioDraft ? await resolveSandbox({ env: this.env, identity, draft: studioDraft }) : await resolveInteraction({ env: this.env, identity, storage: this.ctx.storage });
    const pair = new WebSocketPair(), [client, server] = Object.values(pair);
    server.accept();
    // Still one live interview per signed-in person, but the newest window wins: a forgotten tab or a stale session must never block
    // the person from starting again. Replacement is serialised (session-slot.js): two connects can never both install a session.
    const REPLACED = 'This interview continued in another window. Nothing was approved.';
    // ATL-109: the lease the Worker took from the voice gate. Heartbeat every HEARTBEAT_MS while the session lives; give it back once
    // when the session ends or the socket closes. A replaced window holds a stale token, so its release and heartbeats change nothing.
    const lease = request.headers.get('x-atlas-lease') || '', leaseId = request.headers.get('x-atlas-lease-id') || '';
    const gateCall = op => this.env.VOICE_GATE.get(this.env.VOICE_GATE.idFromName('gate')).fetch(new Request('https://atlas.internal/' + op, { method: 'POST', body: JSON.stringify({ id: leaseId, token: lease }), headers: { 'content-type': 'application/json' } }));
    let beat = null, given = false;
    const giveBack = () => { clearInterval(beat); if (given || !lease || !this.env.VOICE_GATE) return; given = true; this.ctx.waitUntil(gateCall('release').catch(() => {})); };
    // A connect whose token the gate no longer accepts was superseded by a newer window of this person that reached this object first:
    // it is refused, never installed over the window that holds the lease (that window's close would give the lease back while this one
    // ran uncounted). A gate that cannot be reached does not refuse it: the Worker admitted it a moment ago.
    const current = lease && this.env.VOICE_GATE ? () => gateCall('heartbeat').then(r => r.json()).then(b => b?.ok !== false, () => true) : null;
    if (studioDraft && !interaction.ok) { // refused before the slot: a live interview of this person is untouched
      giveBack();
      try { server.send(JSON.stringify({ type: 'error', message: interaction.message, code: 'voice-contract' })); server.close(1000, 'ended'); } catch { /* closed */ }
      return new Response(null, { status: 101, webSocket: client });
    }
    const session = await this.slot.install(() => new Session({
      io: { send: e => { try { server.send(JSON.stringify(e)); } catch { /* closed */ } }, sendBytes: b => { try { server.send(b); } catch { /* closed */ } },
        close: () => { try { server.close(1000, 'ended'); } catch { /* closed */ } } },
      ai: Object.assign(workersAI(this.env), jevRanker(this.env) ? { rankProbe: jevRanker(this.env) } : {}), csrf: request.headers.get('x-atlas-csrf') || '', voice: 'atlas', captureRequired: true, model: this.env.TALKER_MODEL, admin: studioDraft ? request.headers.get('x-atlas-studio-consultant') !== '1' : request.headers.get('x-atlas-admin') === '1', memory: studioDraft ? null : memory, interaction, sandbox: !!studioDraft,
      metric: (name, values) => console.log(JSON.stringify({ atlas_metric: name, ...values })),
      // A Studio sandbox interview is about a synthetic project: it never reads the tenant's real win-loop library (gaps, win hint).
      gaps: this.env.LIBRARY && !studioDraft ? id => resolveForInterview(this.env, identity, id) : null,
      winHint: this.env.LIBRARY && !studioDraft ? () => fetchWinHint(this.env, identity) : null,
      // One numbers-only summary per session to the library as the system role: best effort after the end, never blocking or failing it.
      sttModel: this.env.STT_MODEL || '', onRun: this.env.LIBRARY ? summary => this.ctx.waitUntil(postRun(this.env, identity, summary)) : null,
    }), REPLACED, current);
    if (!session) { // a newer window connected while this one waited: this one is refused, never a second live interview
      giveBack();
      try { server.send(JSON.stringify({ type: 'error', message: REPLACED, code: 'voice-contract' })); server.close(1000, 'ended'); } catch { /* closed */ }
      return new Response(null, { status: 101, webSocket: client });
    }
    // ATL-125b follow-up: a person SCIM deprovisioned during the interview is stopped at a later message (src/scim.js lockoutWatch).
    const watch = lockoutWatch({ env: this.env, sub: identity.user, onBlocked: () => session.fail(BLOCKED_MESSAGE, 'voice-contract', 'subject_blocked'),
      slog: { log: (event, reason, status) => this.ctx.waitUntil(secEvent(this.env, event, { reason, status }).catch(() => {})) } });
    server.addEventListener('message', e => {
      const check = watch.poke(); if (check) this.ctx.waitUntil(check);
      if (switchesStale(this.env)) this.ctx.waitUntil(loadSwitches(this.env)); // ATL-46: a running interview has no request of its own; a frame refreshes a stale switch cache in the background
      try {
        if (typeof e.data === 'string') session.onText(e.data);
        else session.onBinary(new Uint8Array(e.data));
      } catch { session.fail('The session stopped safely. No story was approved.', 'voice-failed', 'exception'); }
    });
    if (lease && this.env.VOICE_GATE) beat = setInterval(() => { if (session.finished) giveBack(); else this.ctx.waitUntil(gateCall('heartbeat').catch(() => {})); }, HEARTBEAT_MS);
    server.addEventListener('close', () => { giveBack(); if (!session.finished) session.end(false, 'socket_close'); });
    server.addEventListener('error', () => { giveBack(); if (!session.finished) session.end(false, 'socket_error'); });
    return new Response(null, { status: 101, webSocket: client });
  }
}

// The central reference library: one SQLite-backed instance for the pilot (see handoff/SCALE_PLAN.md to shard).
export class LibraryStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    env = liveEnv(env); // ATL-46: the live env (see Interview); every client built below follows the stored switches
    this.env = env;
    const ai = workersAI(env);
    this.meter = newMeter(); // ATL-113: statements and rows read by the current request
    this.regMemo = { day: '' }; // ATL-107: the UTC day this object last told the registry about itself
    this.lib = openDurableLibrary(ctx, env, { complete: messages => ai.complete(messages), embed: text => ai.embed(text),
      readyScore: Number(env.READY_SCORE) || undefined, model: env.ANALYST_MODEL, services: { teams: teamsClient(env) }, rater: storyRater(env, undefined, { breakers: breakerStore(ctx.storage) }), auditKey: auditKey(env),
      vectors: env.VECTORS || null, vectorDimensions: Number(env.EMBED_DIMENSIONS) || 1024, vectorWake: p => ctx.waitUntil(p) }); // JEV only with TYPESAFE_API_KEY; ATL-104 Vectorize binding (absent: scan path)
    this.lib.observe(this.meter);
    this.switchLocal = operatorLocal(ctx, env, this.lib); // ATL-46: the operator store reads its own table; the others call it
  }
  // ATL-113: every request lands in the in-memory ring (duration, rows read); a sampled one (TELEMETRY_SAMPLE, default 1%) also writes one metric line.
  async fetch(request) {
    const t0 = Date.now(); this.meter.statements = 0; this.meter.rows = 0;
    await loadSwitches(this.env, { local: this.switchLocal, waitUntil: p => this.ctx.waitUntil(p) });
    maybeRegister(this.env, request, this.regMemo, p => this.ctx.waitUntil(p)); // ATL-107: tenant routing only; once a day per object; best effort
    try { return await libraryRoutes(request, this.lib, { waitUntil: p => this.ctx.waitUntil(p), env: this.env, storage: this.ctx.storage, abort: () => this.ctx.abort('ATL-112 point-in-time restore') }); }
    finally {
      try {
        const path = new URL(request.url).pathname, ms = Date.now() - t0;
        REQUEST_RING.record(routeTemplate(path), ms, this.meter.rows);
        if (sampled(this.env)) console.log(JSON.stringify(metricLine({ method: request.method, path, ms, rows: this.meter.rows, statements: this.meter.statements })));
      } catch { /* telemetry never breaks a request */ }
    }
  }
  // ATL-105: the periodic jobs run here in small resumable slices (maintenance.js). The daily cron only makes sure the alarm is set.
  async alarm() { await loadSwitches(this.env, { local: this.switchLocal }); await maintenanceAlarm({ lib: this.lib, storage: this.ctx.storage, env: this.env }); }
}
