// ATL-109: the Durable Object around VoiceGateCore. ONE global instance (idFromName('gate')): the Workers AI limits are per account.
// Only the Worker and the Interview object call it (internal URLs); the logic and its tests are in voice-gate-core.js.
import { DurableObject } from 'cloudflare:workers';
import { VoiceGateCore, gateLine } from './voice-gate-core.js';

const reply = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });

export class VoiceGate extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.core = new VoiceGateCore(ctx.storage); }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === '/status') return reply(await this.core.status(Number(new URL(request.url).searchParams.get('cap')) || 0));
    if (request.method !== 'POST') return reply({ error: 'Not found.' }, 404);
    let b; try { b = await request.json(); } catch { return reply({ error: 'Invalid JSON.' }, 400); }
    if (!b || typeof b !== 'object' || typeof b.id !== 'string' || !b.id) return reply({ error: 'An id is required.' }, 400);
    if (path === '/acquire') {
      const cap = Number(b.cap); if (!(Number.isInteger(cap) && cap > 0)) return reply({ error: 'A cap is required.' }, 400);
      const result = await this.core.acquire({ id: b.id, tenant: typeof b.tenant === 'string' ? b.tenant : '', sandbox: b.sandbox === true }, cap);
      try { const line = gateLine(result, cap); if (line) console.log(JSON.stringify(line)); } catch { /* a log line never fails an admission */ }
      return reply(result);
    }
    if (path === '/heartbeat') return reply(await this.core.heartbeat(b.id, String(b.token || '')));
    if (path === '/release') return reply(await this.core.release(b.id, String(b.token || '')));
    return reply({ error: 'Not found.' }, 404);
  }
}
