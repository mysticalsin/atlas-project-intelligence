// Operator kill switches (handoff/SECURITY_RUNBOOK.md §3). Each is an environment variable AND, since ATL-46, a value an admin can set from storage in the admin panel
// (src/switches.js): the effective value is env OR stored, merged by effectiveEnv below, so every synchronous helper in this file works on either unchanged.
// Storage can only add containment: an environment switch that is on stays on whatever storage says, so a deploy (`wrangler deploy --var NAME:value` or the dashboard) is
// the break-glass that survives a broken store. A stored change takes effect on the isolate that handled it at once and on the others within 15 s, with no deploy.
// Entry points hand every reader the effective env: Worker fetch and scheduled (switchedEnv), the Interview and LibraryStore objects (liveEnv as this.env, refreshed on every
// fetch and alarm), and the ai-live poll. A new reader of these variables must read them through the helpers below from an env that came from one of those.
//   ATLAS_READ_ONLY=1       every mutating request (anything but GET/HEAD) and every new interview answers 503
//   ATLAS_AI_OFF=1          no model call anywhere (talker, analyst, STT/TTS, sheet, JEV, rating, review); interviews refused politely. Since ATL-15 every
//                           outbound HTTP client enforces it in one place: src/egress.js refuses an `ai`-group target (TypeSafe JEV, Hindsight, ElevenLabs, the voice
//                           providers, the s2s upgrade, the ai-keys probe) before any request leaves. The Workers AI binding is not HTTP and keeps assertAiOn
//   ATLAS_BLOCKED_SUBS=a,b  subject keys (the pseudonymous `subj` of the security log, at least 12 hex characters) answer 403
//   ATLAS_EXTERNAL_OFF=1    the external-confirmer role and /confirm, /api/library/confirmations/* answer 403. An INBOUND door for external people. It is NOT an outbound
//                           switch: it does not stop Teams, the CRM connectors, Graph or the DNA pull (ATL-15 decision note)
//   ATLAS_EGRESS_OFF=a,b    ATL-15: the named outbound targets answer EGRESS_OFF with no request sent: hindsight, typesafe, elevenlabs, ai-keys, s2s, voice-provider, dna,
//                           teams, graph, crm (every CRM connector), or one connector (dynamics, salesforce, hubspot, odoo, rest). Auth targets (entra, teams-openid) ignore it
//   ATLAS_INBOUND_OFF=1     the bearer-secret integrations (triggers, DNA push, Teams bot and tab) answer 503 before any secret is checked
const on = v => /^(1|true|on|yes)$/i.test(String(v ?? '').trim());
export const isOn = on; // ATL-46: the admin switch view reads the environment's own flags
export const readOnly = env => on(env?.ATLAS_READ_ONLY);
export const aiOff = env => on(env?.ATLAS_AI_OFF);
// X1 (red M2): the ONE guard every model or third-party client consults before anything leaves the Worker (TypeSafe JEV ranker, rating, classify, ask and bid rankers, Hindsight
// memory, Workers AI and ElevenLabs). The clients return null / unavailable or throw this coded error; none calls out while ATLAS_AI_OFF is on.
export const aiOffError = () => Object.assign(new Error('AI is switched off by the operator.'), { status: 503, code: 'AI_OFF' });
export const assertAiOn = env => { if (aiOff(env)) throw aiOffError(); };
export const externalOff = env => on(env?.ATLAS_EXTERNAL_OFF);
export const inboundOff = env => on(env?.ATLAS_INBOUND_OFF);
// ATL-15: ATLAS_EGRESS_OFF=hindsight,teams,crm stops the named outbound targets (src/egress.js TARGETS; a family name such as crm covers its members).
// Read per request. Auth targets (Entra, Teams signing keys) are never stopped by it.
export const egressOffNames = env => new Set(String(env?.ATLAS_EGRESS_OFF || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean));
const blockedList = env => String(env?.ATLAS_BLOCKED_SUBS || '').toLowerCase().split(',').map(s => s.trim()).filter(s => /^[0-9a-f]{12,64}$/.test(s));
// Prefix match so the 16-character `subj` of a log line works as well as the full 32-character key.
// A longer entry, such as the 64-character HMAC before that cut, still blocks the same key.
// The shared prefix has to be at least 12 characters, so a one-character subject matches nothing.
export const blockedSubject = (env, subjectKey) => {
  const k = String(subjectKey || '').toLowerCase();
  if (!k) return false;
  return blockedList(env).some(b => {
    const n = Math.min(k.length, b.length);
    return n >= 12 && (k.startsWith(b) || b.startsWith(k));
  });
};
// ATL-46: the switches an admin can also set from storage (src/switches.js). The stored key on the left, the variable on the right. Effective = env OR stored: storage can only
// add containment, so a switch that is on in the environment stays on whatever storage says (the environment is the break-glass that survives a broken store).
export const SWITCHES = Object.freeze({ read_only: 'ATLAS_READ_ONLY', ai_off: 'ATLAS_AI_OFF', external_off: 'ATLAS_EXTERNAL_OFF', inbound_off: 'ATLAS_INBOUND_OFF',
  egress_off: 'ATLAS_EGRESS_OFF', blocked_subs: 'ATLAS_BLOCKED_SUBS' });
export const SWITCH_LISTS = Object.freeze(['egress_off', 'blocked_subs']);
const tokens = v => String(v ?? '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
// The value one switch variable has once storage is merged in. A flag: the environment's own spelling when it is on, else '1' when stored on, else untouched.
// A list: the union (environment entries first), or the environment's value untouched when storage adds nothing.
export function effectiveValue(env, key, stored) {
  const base = env?.[SWITCHES[key]], s = stored?.[key];
  if (SWITCH_LISTS.includes(key)) {
    const add = Array.isArray(s) ? tokens(s.join(',')) : [];
    return add.length ? [...new Set([...tokens(base), ...add])].join(',') : base;
  }
  return on(base) || s !== true ? base : '1';
}
// A frozen copy of env with the six switch variables merged, so every synchronous helper above works on it unchanged.
export function effectiveEnv(env, stored) {
  const out = { ...env };
  for (const key of Object.keys(SWITCHES)) { const v = effectiveValue(env, key, stored); if (v !== undefined) out[SWITCHES[key]] = v; }
  return Object.freeze(out);
}
// Names of the switches that are on (no values), for the once-per-isolate flag_state log line.
export const activeSwitches = env => [['ATLAS_READ_ONLY', readOnly], ['ATLAS_AI_OFF', aiOff], ['ATLAS_EXTERNAL_OFF', externalOff], ['ATLAS_INBOUND_OFF', inboundOff], ['ATLAS_EGRESS_OFF', e => egressOffNames(e).size > 0]]
  .filter(([, f]) => f(env)).map(([n]) => n).concat(blockedList(env).length ? ['ATLAS_BLOCKED_SUBS'] : []);

// X1 (red L2): every security-relevant NON-DEFAULT setting, by name (never a value), so an operator and the admin readiness view see it: the kill switches, the CSP rollout switch
// (report-only puts the legacy policy back), the CSRF binding rollback, the reply-guard rollback, and any destination adapters that are not off. Written once per isolate as a
// flag_state event (security-log.js announceFlags) and listed in an admin's /api/bootstrap.
const lc = v => String(v ?? '').trim().toLowerCase();
export const securityFlags = env => {
  const out = [...activeSwitches(env)];
  if (lc(env?.ATLAS_CSP) === 'report-only') out.push('ATLAS_CSP:report-only');
  if (lc(env?.ATLAS_CSRF_BIND) === 'sub') out.push('ATLAS_CSRF_BIND:sub');
  if (lc(env?.ATLAS_REPLY_GUARD) === 'off') out.push('ATLAS_REPLY_GUARD:off');
  if (['live', 'mock'].includes(lc(env?.ATLAS_ADAPTERS))) out.push('ATLAS_ADAPTERS:' + lc(env.ATLAS_ADAPTERS));
  return out;
};

export const READ_ONLY_MESSAGE = 'ATLAS is in read-only mode for maintenance. Nothing was saved or changed. Please try again later.';
export const AI_OFF_MESSAGE = 'The AI features are paused by the ATLAS owner for now. Your notes are safe, and you can still read and edit them. Please try again later.';
export const INTERVIEW_PAUSED_MESSAGE = 'Interviews are paused for a short while. Nothing you wrote has been lost. Please come back a little later.';
export const BLOCKED_MESSAGE = 'Access to ATLAS is suspended for this account. Please contact the ATLAS owner.';
export const EXTERNAL_OFF_MESSAGE = 'External confirmations are switched off for now.';
export const INBOUND_OFF_MESSAGE = 'This integration is switched off.';
