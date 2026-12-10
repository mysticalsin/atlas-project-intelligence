package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math"
	"math/rand"
	"net/http"
	"sync"
	"time"
)

// One synthetic voice interview, behaving as the ATLAS browser does: 24 kHz PCM16 mono in 20 ms frames (960 bytes) at real time,
// playback acknowledgements for the agent audio it has "played", and a consultant who talks, waits for the reply, sometimes talks
// over it, and finally ends the interview. All audio is a synthetic tone: no real voice and no customer content ever leaves here.
const (
	frameMs    = 20
	frameBytes = 24000 * 2 * frameMs / 1000 // 960
)

var loudFrame, quietFrame = makeFrames()

// A 300 Hz tone at about 0.2 RMS (well above the server's speech threshold, also while the agent is audible), and silence.
func makeFrames() ([]byte, []byte) {
	loud := make([]byte, frameBytes)
	for i := 0; i < frameBytes/2; i++ {
		v := int16(math.Sin(2*math.Pi*300*float64(i)/24000) * 0.28 * 32767)
		binary.LittleEndian.PutUint16(loud[2*i:], uint16(v))
	}
	return loud, make([]byte, frameBytes)
}

type voiceState int

const (
	stWaitReady voiceState = iota
	stAgent                // the agent is talking (or about to): the consultant listens
	stPause                // the agent finished: a short natural pause before answering
	stSpeak                // the consultant answers
	stBarge                // the consultant talks over the agent
	stAwait                // the consultant finished: waiting for the reply
)

type voiceSession struct {
	r   *Runner
	j   *journey
	cfg VoiceCfg
	ws  *wsConn
	mu  sync.Mutex

	state    voiceState
	readyAt  time.Time
	startAt  time.Time
	gotReady chan struct{}
	done     chan struct{} // reader finished
	readErr  error

	// playback model: what the browser would have buffered and played
	item       string
	buffered   float64 // ms of agent audio received but not yet "played"
	played     float64 // ms played of the current item
	recv       float64 // ms received of the current item
	itemFrames int
	lastAdv    time.Time
	emptySince time.Time
	lastFrame  time.Time
	lastAck    float64

	// conversation
	greeted       bool
	firstAudioAt  time.Time
	awaiting      bool
	endSpeechAt   time.Time
	replyDeadline time.Time
	replyStart    time.Time
	replies       int
	bargeAt       time.Time
	bargeStart    time.Time
	bargeAcked    bool
	pauseUntil    time.Time
	speakUntil    time.Time

	endedSeen bool
	errCode   string
	endSent   bool
	phase     func() int
}

func (v *voiceSession) obs(name string, d time.Duration) { v.r.m.Obs(v.phase(), name, d) }

// advance moves the playback clock to now: the buffered audio plays in real time. Caller holds mu.
func (v *voiceSession) advance(now time.Time) {
	if v.lastAdv.IsZero() {
		v.lastAdv = now
		return
	}
	dt := float64(now.Sub(v.lastAdv)) / float64(time.Millisecond)
	if dt > 0 && v.buffered > 0 {
		p := math.Min(v.buffered, dt)
		v.buffered -= p
		v.played += p
		if v.buffered <= 0 {
			v.buffered = 0
			v.emptySince = v.lastAdv.Add(time.Duration(p * float64(time.Millisecond)))
		}
	}
	v.lastAdv = now
}

func (v *voiceSession) agentTalking(now time.Time) bool {
	return v.buffered > 0 || now.Sub(v.lastFrame) < 400*time.Millisecond
}

type voiceEvent struct {
	Type   string `json:"type"`
	ItemID string `json:"item_id"`
	Code   string `json:"code"`
}

func (v *voiceSession) reader() {
	defer close(v.done)
	for {
		msg, err := v.ws.Read()
		if err != nil {
			v.mu.Lock()
			v.readErr = err
			v.mu.Unlock()
			return
		}
		now := time.Now()
		if msg.Binary {
			v.onAudio(now, len(msg.Data))
			continue
		}
		var e voiceEvent
		if json.Unmarshal(msg.Data, &e) != nil {
			continue
		}
		v.mu.Lock()
		v.advance(now)
		switch e.Type {
		case "ready":
			v.readyAt = now
			if v.gotReady != nil {
				close(v.gotReady)
				v.gotReady = nil
			}
		case "audio_turn":
			v.item, v.buffered, v.played, v.recv, v.itemFrames, v.lastAck = e.ItemID, 0, 0, 0, 0, 0
		case "clear_audio", "audio_stopped":
			v.buffered = 0
		case "user_speaking":
			if !v.bargeStart.IsZero() && !v.bargeAcked {
				v.bargeAcked = true
				v.obs("voice_bargein_detect", now.Sub(v.bargeStart))
			}
		case "error":
			v.errCode = e.Code
			v.r.m.Count("voice_error_event_"+e.Code, 1)
		case "ended", "notes":
			v.endedSeen = true
		}
		v.mu.Unlock()
	}
}

func (v *voiceSession) onAudio(now time.Time, n int) {
	ms := float64(n) / 48.0
	v.mu.Lock()
	defer v.mu.Unlock()
	v.advance(now)
	if v.firstAudioAt.IsZero() {
		v.firstAudioAt = now
		v.obs("voice_first_audio", now.Sub(v.readyAt))
	}
	if v.awaiting {
		v.awaiting = false
		v.replies++
		v.replyStart = now
		v.obs("voice_turn_latency", now.Sub(v.endSpeechAt))
	}
	// An underrun inside one reply: the browser ran out of audio and the next piece had not arrived yet.
	if v.itemFrames > 0 && v.buffered == 0 && !v.emptySince.IsZero() {
		if gap := now.Sub(v.emptySince); gap > 0 {
			v.obs("voice_reply_gap", gap)
			if gap > time.Duration(v.cfg.StallAfter) {
				v.r.m.Count("voice_stalls", 1)
			}
		}
	}
	v.buffered += ms
	v.recv += ms
	v.itemFrames++
	v.lastFrame = now
	v.r.m.Count("voice_audio_ms_received", uint64(ms))
}

func (r *Runner) runVoice(ctx context.Context, j *journey) {
	cfg := r.sc.Voice
	v := &voiceSession{r: r, j: j, cfg: cfg, gotReady: make(chan struct{}), done: make(chan struct{}), phase: r.phaseNow}
	m := r.m
	hdr := http.Header{}
	r.headers(hdr, j.id)
	t0 := time.Now()
	ws, err := dialWS(ctx, r.target, "/api/voice", hdr)
	if err != nil {
		code := classify(err)
		if re, ok := err.(*wsRefused); ok {
			code = fmt.Sprintf("http_%d", re.Status)
		}
		if code == "net_canceled" {
			return
		}
		m.Op(v.phase(), "ws_connect", time.Since(t0), code, false)
		m.Count("voice_dropped_connect", 1)
		return
	}
	m.Op(v.phase(), "ws_connect", time.Since(t0), "101", true)
	v.ws = ws
	m.Count("voice_started", 1)
	defer ws.Abort()
	go v.reader()

	start := fmt.Sprintf(`{"type":"start","consent":true,"csrf":%q,"voice":"atlas","capture":true,"memory":false,"project":{"title":"Project Falcon (synthetic)","role":"Designer","sector":"Insurance","stage":"Pilot","answers":[]}}`, j.csrf)
	v.startAt = time.Now()
	if err := ws.SendText(start); err != nil {
		m.Count("voice_dropped_start", 1)
		return
	}
	select {
	case <-v.gotReady:
	case <-v.done:
		v.drop("before_ready")
		return
	case <-time.After(30 * time.Second):
		m.Count("voice_dropped_ready_timeout", 1)
		return
	case <-ctx.Done():
		return
	}
	v.mu.Lock()
	v.obs("voice_ready", v.readyAt.Sub(v.startAt))
	v.state = stAgent
	v.mu.Unlock()

	rng := j.rng
	n := 0
	tick0 := time.Now()
	deadline := tick0.Add(time.Duration(cfg.Duration))
	ackEvery := 5
	for {
		due := tick0.Add(time.Duration(n) * frameMs * time.Millisecond)
		if d := time.Until(due); d > 0 {
			select {
			case <-time.After(d):
			case <-v.done:
				v.drop("")
				return
			case <-ctx.Done():
				return
			}
		}
		now := time.Now()
		if late := now.Sub(due); late > 0 {
			v.obs("mic_tick_lag", late)
		}
		if now.After(deadline) {
			break
		}
		var frame []byte
		var ack string
		v.mu.Lock()
		v.advance(now)
		frame = v.step(now, rng)
		if n%ackEvery == 0 && v.item != "" && v.played-v.lastAck >= 1 {
			p := math.Min(v.played, v.recv)
			ack = fmt.Sprintf(`{"type":"playback","item_id":%q,"played_ms":%d}`, v.item, int(p))
			v.lastAck = v.played
		}
		v.mu.Unlock()
		if ack != "" {
			if ws.SendText(ack) != nil {
				v.drop("ack_write")
				return
			}
		}
		if ws.SendBinary(frame) != nil {
			v.drop("mic_write")
			return
		}
		n++
	}

	// The consultant ends the interview.
	v.mu.Lock()
	v.endSent = true
	v.mu.Unlock()
	tEnd := time.Now()
	if ws.SendText(`{"type":"end"}`) != nil {
		v.drop("end_write")
		return
	}
	select {
	case <-v.done:
	case <-time.After(20 * time.Second):
		m.Count("voice_end_timeout", 1)
		return
	case <-ctx.Done():
		return
	}
	v.mu.Lock()
	clean := v.endedSeen && v.errCode == ""
	v.mu.Unlock()
	v.obs("voice_end", time.Since(tEnd))
	if clean {
		m.Count("voice_completed", 1)
	} else {
		m.Count("voice_ended_without_notes", 1)
	}
}

// drop records a session the server or the network ended before the consultant did.
func (v *voiceSession) drop(why string) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.endSent {
		return
	}
	reason := why
	if v.errCode != "" {
		reason = "error_" + v.errCode
	} else if v.readErr != nil && reason == "" {
		reason = classify(v.readErr)
		if v.readErr == errWSClosed {
			reason = "closed_by_server"
		}
	}
	v.r.m.Count("voice_dropped", 1)
	v.r.m.Count("voice_dropped_"+reason, 1)
}

// step advances the consultant's behaviour for one 20 ms frame and returns the frame to send. Caller holds mu.
func (v *voiceSession) step(now time.Time, rng *rand.Rand) []byte {
	cfg := v.cfg
	rd := func(lo, hi time.Duration) time.Duration { return lo + time.Duration(rng.Int63n(int64(hi-lo)+1)) }
	switch v.state {
	case stAgent:
		if v.firstAudioAt.IsZero() && now.Sub(v.readyAt) > 15*time.Second {
			v.r.m.Count("voice_no_greeting", 1)
			v.firstAudioAt = now // stop waiting, start talking
			v.state, v.pauseUntil = stPause, now
			break
		}
		if !v.firstAudioAt.IsZero() && !v.agentTalking(now) && now.Sub(v.lastFrame) > 500*time.Millisecond {
			v.state, v.pauseUntil = stPause, now.Add(rd(500*time.Millisecond, time.Second))
			v.greeted = true
			break
		}
		if v.replies >= 1 && v.agentTalking(now) {
			if v.bargeAt.IsZero() && !v.replyStart.IsZero() && rng.Float64() < cfg.BargeInProb {
				v.bargeAt = now.Add(rd(800*time.Millisecond, 2*time.Second))
			} else if v.bargeAt.IsZero() && !v.replyStart.IsZero() {
				v.bargeAt = now.Add(24 * time.Hour) // decided: no barge-in on this reply
			}
			if !v.bargeAt.IsZero() && now.After(v.bargeAt) && v.buffered > 600 {
				v.state, v.bargeStart, v.bargeAcked, v.speakUntil = stBarge, now, false, now.Add(rd(1100*time.Millisecond, 1600*time.Millisecond))
				v.r.m.Count("voice_bargeins_sent", 1)
				v.bargeAt = time.Time{}
				v.replyStart = time.Time{}
			}
		}
	case stPause:
		if v.agentTalking(now) {
			v.state = stAgent
		} else if now.After(v.pauseUntil) {
			v.state, v.speakUntil = stSpeak, now.Add(rd(time.Duration(cfg.SpeakMin), time.Duration(cfg.SpeakMax)))
		}
	case stSpeak, stBarge:
		if now.After(v.speakUntil) {
			v.state, v.awaiting, v.endSpeechAt, v.replyDeadline = stAwait, true, now, now.Add(time.Duration(cfg.NoReplyAfter))
			v.bargeAt, v.replyStart = time.Time{}, time.Time{}
		} else {
			return loudFrame
		}
	case stAwait:
		if !v.awaiting {
			v.state = stAgent
			v.bargeAt = time.Time{}
		} else if now.After(v.replyDeadline) {
			v.r.m.Count("voice_no_reply", 1)
			v.awaiting = false
			v.state, v.pauseUntil = stPause, now.Add(rd(500*time.Millisecond, time.Second))
		}
	}
	if v.state == stSpeak || v.state == stBarge {
		return loudFrame
	}
	return quietFrame
}
