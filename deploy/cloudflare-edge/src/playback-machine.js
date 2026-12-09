// The echo gate of one interview: could microphone speech that starts now be her own voice coming back? Pure transitions, no I/O.
// Replaces the loose flags acked / playbackDone / doneAt / resumedAt, which could combine into "playing forever": the browser stopped
// acknowledging (a throttled tab), her reply finished by wall-clock pacing, playbackDone stayed false, and every later answer that
// reused her words was dropped as echo (speech.js isEcho) with no tail limit.
//
// Positions are bytes of microphone audio received (the session's bytesIn): playback reports and the microphone share one ordered socket.
export const PLAYBACK_ID = 'echo-gate';
export const PLAYBACK_STATES = Object.freeze(['idle', 'playing_acked', 'playing_unacked', 'tail']);
export const PLAYBACK_EVENTS = Object.freeze(['send_audio', 'ack', 'ack_all_played', 'ack_stalled', 'wallclock_done', 'cut', 'tail_elapsed']);
export const ECHO_TAIL = 0.2; // seconds of microphone audio after her playback ended (room, echo canceller)
export const ECHO_WINDOW = 0.5; // without playback reports: after her last audio was sent (lead + tail)
const BPS = 48000; // microphone bytes per second (24 kHz PCM16)

// idle: nothing of hers is playing and no tail applies. playing_acked: she is sending and the browser reports what it played.
// playing_unacked: she is sending with no (or stalled) reports: the wall clock decides when it ends. tail: it just ended; echo may still arrive.
const LEGAL = new Set([
  'idle:send_audio', 'tail:send_audio', 'playing_acked:send_audio', 'playing_unacked:send_audio',
  'idle:ack', 'tail:ack', 'playing_acked:ack', 'playing_unacked:ack',
  'playing_acked:ack_all_played', 'playing_unacked:ack_all_played',
  'playing_acked:ack_stalled', 'playing_unacked:ack_stalled',
  'playing_unacked:wallclock_done',
  'idle:cut', 'tail:cut', 'playing_acked:cut', 'playing_unacked:cut',
  'tail:tail_elapsed',
]);
const PLAYING = new Set(['playing_acked', 'playing_unacked']);
export const isPlaying = state => PLAYING.has(state?.phase);

// everAcked: the browser has sent a playback report (it can acknowledge at all). doneAt: where in the microphone stream the last playback ended.
// tailS: how long after doneAt an onset can still be her echo. resumedAt: where in the microphone stream the current playback began.
export const initialPlayback = () => ({ phase: 'idle', everAcked: false, doneAt: 0, tailS: ECHO_TAIL, resumedAt: 0 });

function illegal(state, event) {
  const phase = PLAYBACK_STATES.includes(state?.phase) ? state.phase : 'unknown';
  const type = PLAYBACK_EVENTS.includes(event?.type) ? event.type : 'unknown';
  return { ok: false, illegal: true, state, rejection: { id: PLAYBACK_ID, phase, event: type } };
}
const ok = (state, next) => ({ ok: true, illegal: false, state: { ...state, ...next } });

// event: {type, at?, stalled?}. at: the microphone position (bytes) the event happened at. stalled: the session's acknowledgement pacing is stalled.
export function playbackTransition(state, event) {
  const type = event?.type;
  if (!PLAYBACK_STATES.includes(state?.phase) || !LEGAL.has(state.phase + ':' + type)) return illegal(state, event);
  const at = Number(event.at) || 0;
  switch (type) {
    case 'send_audio': // more of her audio goes out; a playback that was not under way begins here
      return PLAYING.has(state.phase) ? ok(state, {}) : ok(state, { phase: state.everAcked && !event.stalled ? 'playing_acked' : 'playing_unacked', resumedAt: at });
    case 'ack': // a playback report arrived; unacked becomes acked only once the pacing is level again (not stalled)
      return ok(state, { everAcked: true, ...(state.phase === 'playing_unacked' && !event.stalled ? { phase: 'playing_acked' } : {}) });
    case 'ack_stalled': return ok(state, { phase: 'playing_unacked' });
    case 'ack_all_played': return ok(state, { phase: 'tail', everAcked: true, doneAt: at, tailS: ECHO_TAIL });
    case 'wallclock_done': return ok(state, { phase: 'tail', doneAt: at, tailS: ECHO_WINDOW });
    case 'cut': return PLAYING.has(state.phase) ? ok(state, { phase: 'tail', doneAt: at, tailS: ECHO_TAIL }) : ok(state, {});
    default: return ok(state, { phase: 'idle' }); // tail_elapsed
  }
}

// Could speech that began at onsetBytes be her echo? audible: her audio is queued or went out a moment ago; sinceAudioS: seconds since she last sent audio.
export function echoable(state, { onsetBytes, audible = false, sinceAudioS = Infinity }) {
  switch (state.phase) {
    case 'playing_acked': return onsetBytes >= state.resumedAt || onsetBytes - state.doneAt < ECHO_TAIL * BPS;
    case 'playing_unacked': return audible || sinceAudioS < ECHO_WINDOW;
    case 'tail': return onsetBytes - state.doneAt < state.tailS * BPS;
    default: return false;
  }
}
