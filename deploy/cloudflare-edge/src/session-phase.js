// The lifecycle of one interview session as a single phase. Pure transitions, no I/O.
// Replaces the booleans starting / started / ending / finished, which could combine into impossible pairs (audio accepted before the
// opening was requested; a closing session treated as still running). `wrapped` and `timeUp` stay on the session as labels, not phases.
//   new: connected, no start message yet.  resolving: start accepted, waiting for a gap request or private memory; microphone audio ignored.
//   open: the opening was requested; audio is accepted.  closing: the end has begun (the last words and notes are still being written).
//   closed: finished; nothing more is sent.
export const PHASE_ID = 'interview-session';
export const PHASES = Object.freeze(['new', 'resolving', 'open', 'closing', 'closed']);
export const PHASE_EVENTS = Object.freeze(['begin', 'open', 'end', 'finish']);

const NEXT = { 'new:begin': 'resolving', 'new:end': 'closing', 'resolving:open': 'open', 'resolving:end': 'closing', 'open:end': 'closing', 'closing:finish': 'closed' };

export function phaseTransition(phase, event) {
  const type = event?.type, next = NEXT[phase + ':' + type];
  if (!PHASES.includes(phase) || next === undefined) {
    return { ok: false, illegal: true, phase, rejection: { id: PHASE_ID, phase: PHASES.includes(phase) ? phase : 'unknown', event: PHASE_EVENTS.includes(type) ? type : 'unknown' } };
  }
  return { ok: true, illegal: false, phase: next };
}

export const acceptsAudio = phase => phase === 'open';
export const isLive = phase => phase === 'new' || phase === 'resolving' || phase === 'open';
