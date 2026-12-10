// ATL-110: what the Workers AI account limits allow, as pure functions (no I/O, loadable in Node tests).
// Limits are per ACCOUNT, so they bound the whole deployment, not one tenant (handoff/SCALE_PLAN_100K.md sections 3 and 6).
// Figures: Cloudflare Workers AI limits page, checked 2026-12-09. Text generation, non-paid models: 300 requests a minute.
// Paid models (DeepSeek V4.1 Flash): 20 a minute per account, 50 with prepaid AI Gateway credits (PREPAID_AI_GATEWAY=1).
// Calls per session per minute are ASSUMED (plan 6.1) until voice_runs counters measure them; override with the env vars below.
export const LLAMA = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
export const DEEPSEEK = '@cf/deepseek-ai/deepseek-v4.1-flash-1017';
export const ANALYST = '@cf/openai/gpt-oss-120b';
export const STT = '@cf/deepgram/nova-3';
export const CALLS_PER_SESSION = 2.2; // talker requests per session per minute
export const SAFETY = 0.8; // never plan above 80% of a documented limit

const LIMITS = Object.freeze({
  [LLAMA]: Object.freeze({ rpm: 300, pool: 'text' }), // the default text-generation pool, shared with the analyst
  [DEEPSEEK]: Object.freeze({ rpm: 20, prepaidRpm: 50 }),
});
// Other models on the path, for the default gate cap (plan 6.2). Workers AI default limits apply per TASK TYPE (limits page, checked
// 2026-12-09); only paid models (DeepSeek) get their own per-model limit. So a non-paid talker and the gpt-oss analyst share ONE 300 rpm
// text-generation pool and the cap divides it by their combined calls. VOICE_GATE_CAP is the override once ATL-111 measures it.
const OTHER = Object.freeze({ analyst: Object.freeze({ rpm: 300, calls: 2 }), stt: Object.freeze({ rpm: 720, calls: 2.5 }) });

const positive = v => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };

// -> { model, known, rpm, callsPerSession, sessions }. An unknown model has no documented limit: known false, rpm and sessions null.
export function talkerCapacity(model, env = {}) {
  const callsPerSession = positive(env?.TALKER_CALLS_PER_SESSION) ?? CALLS_PER_SESSION;
  const row = Object.hasOwn(LIMITS, String(model)) ? LIMITS[model] : null;
  if (!row) return { model: model ?? '', known: false, rpm: null, callsPerSession, sessions: null };
  const rpm = row.prepaidRpm && String(env?.PREPAID_AI_GATEWAY) === '1' ? row.prepaidRpm : row.rpm;
  return { model, known: true, rpm, callsPerSession, sessions: Math.floor(rpm * SAFETY / callsPerSession) };
}

const sessionsFor = ({ rpm, calls }) => Math.floor(rpm * SAFETY / calls);
// The concurrent interviews the account can serve: VOICE_GATE_CAP when set, else the minimum over talker, analyst and speech-to-text.
// A talker with no documented limit adds no bound here; the guard refuses it separately.
export function gateCap(env = {}) {
  const set = positive(env?.VOICE_GATE_CAP);
  if (set) return Math.floor(set) || 1;
  const t = talkerCapacity(env?.TALKER_MODEL || LLAMA, env);
  const bounds = [sessionsFor(OTHER.analyst), sessionsFor(OTHER.stt)];
  if (t.known && LIMITS[t.model].pool === 'text') bounds.push(Math.floor(t.rpm * SAFETY / (t.callsPerSession + OTHER.analyst.calls)));
  else if (t.known) bounds.push(t.sessions);
  return Math.min(...bounds);
}
export const GATE_CAP_FALLBACK = gateCap({});

export class TalkerCapacityError extends Error {
  constructor(model, capacity, cap) {
    super(capacity === null ? 'This talker has no documented account rate limit, so it cannot be the default.'
      : `This talker can carry about ${capacity} interviews at once and the voice gate admits ${cap}.`);
    Object.assign(this, { name: 'TalkerCapacityError', code: 'talker_capacity', model: model ?? '', capacity, cap });
  }
}
// Refuses a default talker whose limit x 0.8 / calls per session is below the gate cap (or whose limit is unknown). Returns the capacity.
export function assertTalkerCanCarry(model, env = {}) {
  const c = talkerCapacity(model, env), cap = gateCap(env);
  if (!c.known) throw new TalkerCapacityError(model, null, cap);
  if (c.sessions < cap) throw new TalkerCapacityError(model, c.sessions, cap);
  return c;
}
