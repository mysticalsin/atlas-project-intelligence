// ATL-109: the voice admission gate, as a pure module over a storage object (a SQLite-backed Durable Object in production, a fake in
// tests). Workers AI limits are per ACCOUNT, so one gate object serves every tenant. A person is admitted only while a lease is free;
// otherwise they wait in a FIFO queue and are told their position and an honest estimate. Nobody is cut mid-interview: lowering the cap
// never revokes a lease. Plan: handoff/SCALE_PLAN_100K.md section 6.3.
export const LEASE_TTL_MS = 20 * 60e3; // a lease nobody heartbeats for this long is reclaimed
export const HEARTBEAT_MS = 60e3; // the Interview object heartbeats this often while its session is alive
export const QUEUE_TTL_MS = 2 * 60e3; // a waiting client asks again about this often; a silent one drops out of the line
export const SHARE = 0.6; // while another tenant waits, no tenant holds more than this part of the cap
export const AVG_SESSION_MIN = 15; // the interview limit (INTERVIEW_LIMIT_S 900); an upper bound used for the estimate
const KEY = 'gate';

// The frame the browser reads before the socket closes. 1013 is "try again later".
export const queuedFrame = ({ position, etaMinutes }) => ({ message: { type: 'queued', position, etaMinutes }, code: 1013, reason: 'queued' });

const token = () => { const b = new Uint8Array(12); crypto.getRandomValues(b); return Array.from(b, x => x.toString(16).padStart(2, '0')).join(''); };

export class VoiceGateCore {
  constructor(storage, { now = Date.now } = {}) { this.storage = storage; this.now = now; }

  async load() {
    const s = await this.storage.get(KEY);
    return s && typeof s === 'object' ? { leases: s.leases || {}, queue: Array.isArray(s.queue) ? s.queue : [] } : { leases: {}, queue: [] };
  }
  save(state) { return this.storage.put({ [KEY]: JSON.parse(JSON.stringify(state)) }); }

  // Drops expired leases and queue entries that stopped asking. Returns whether anything changed.
  reap(state) {
    const t = this.now(); let changed = false;
    for (const [id, l] of Object.entries(state.leases)) if (t - l.beat >= LEASE_TTL_MS) { delete state.leases[id]; changed = true; }
    const kept = state.queue.filter(q => t - q.seen < QUEUE_TTL_MS);
    if (kept.length !== state.queue.length) { state.queue = kept; changed = true; }
    return changed;
  }

  // Who the queue would admit now, in order: the free slots go to the first waiters, except that a tenant at its share is skipped while a
  // waiter of another tenant is in the line. Returns the ids that would be admitted.
  plan(state, cap) {
    let free = Math.max(0, cap - Object.keys(state.leases).length);
    const counts = {}; for (const l of Object.values(state.leases)) counts[l.tenant] = (counts[l.tenant] || 0) + 1;
    const max = Math.max(1, Math.floor(cap * SHARE)), picked = [];
    for (const q of state.queue) {
      if (!free) break;
      const others = state.queue.some(o => o.tenant !== q.tenant && !picked.includes(o.id));
      if (others && (counts[q.tenant] || 0) >= max) continue;
      picked.push(q.id); counts[q.tenant] = (counts[q.tenant] || 0) + 1; free--;
    }
    return picked;
  }

  // { id, tenant, sandbox } -> { admitted: true, token } or { admitted: false, queued: true, position, etaMinutes }.
  // The same person asking again while holding a lease gets a new token (the newest window wins); the old token stops working.
  async acquire({ id, tenant = '', sandbox = false }, cap) {
    id = String(id); tenant = String(tenant);
    const state = await this.load(), t = this.now();
    this.reap(state);
    const held = state.leases[id];
    if (held) { state.leases[id] = { ...held, beat: t, token: token(), sandbox: !!sandbox }; await this.save(state); return { admitted: true, token: state.leases[id].token }; }
    let entry = state.queue.find(q => q.id === id);
    if (entry) entry.seen = t; else state.queue.push(entry = { id, tenant, at: t, seen: t, sandbox: !!sandbox });
    if (this.plan(state, cap).includes(id)) {
      state.queue = state.queue.filter(q => q.id !== id);
      state.leases[id] = { tenant, issuedAt: t, beat: t, token: token(), sandbox: !!sandbox };
      await this.save(state);
      return { admitted: true, token: state.leases[id].token };
    }
    await this.save(state);
    const position = state.queue.findIndex(q => q.id === id) + 1;
    return { admitted: false, queued: true, position, etaMinutes: Math.max(1, Math.ceil(position * AVG_SESSION_MIN / Math.max(1, cap))) };
  }

  async heartbeat(id, tok) {
    const state = await this.load(); const changed = this.reap(state);
    const l = state.leases[String(id)];
    if (!l || l.token !== tok) { if (changed) await this.save(state); return { ok: false }; }
    l.beat = this.now(); await this.save(state);
    return { ok: true };
  }

  // Idempotent. A token that is not the current one (a replaced window) frees nothing; without a token the queue entry is dropped only.
  async release(id, tok) {
    const state = await this.load(); id = String(id);
    const l = state.leases[id]; let released = false;
    if (l && l.token === tok) { delete state.leases[id]; released = true; }
    if (!l) { const n = state.queue.length; state.queue = state.queue.filter(q => q.id !== id); if (state.queue.length !== n) released = true; }
    this.reap(state); await this.save(state);
    return { released };
  }

  async status(cap) {
    const state = await this.load(); if (this.reap(state)) await this.save(state);
    return { leases: Object.keys(state.leases).length, queue: state.queue.length, cap };
  }
}
