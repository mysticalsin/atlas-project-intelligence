package main

import (
	"encoding/json"
	"fmt"
	"io"
	"math"
	"sort"
	"time"
)

// Duration is a time.Duration that reads from JSON as "30s", "1m30s".
type Duration time.Duration

func (d *Duration) UnmarshalJSON(b []byte) error {
	var s string
	if err := json.Unmarshal(b, &s); err != nil {
		return fmt.Errorf("duration must be a string like \"30s\": %w", err)
	}
	v, err := time.ParseDuration(s)
	if err != nil {
		return err
	}
	*d = Duration(v)
	return nil
}
func (d Duration) MarshalJSON() ([]byte, error) { return json.Marshal(time.Duration(d).String()) }

// Phase is a stretch of the run with an arrival rate (journeys per second, one journey is one virtual user's visit) that moves
// linearly from RateFrom to RateTo. JSON may give "rate" instead of the pair.
type Phase struct {
	Name     string   `json:"name"`
	Duration Duration `json:"duration"`
	RateFrom float64  `json:"rate_from"`
	RateTo   float64  `json:"rate_to"`
	Rate     *float64 `json:"rate,omitempty"`
}

// VoiceCfg shapes one synthetic voice interview.
type VoiceCfg struct {
	Duration      Duration `json:"duration"`       // how long a session talks before the consultant ends it
	BargeInProb   float64  `json:"barge_in_prob"`  // chance, per agent reply after the greeting, that the consultant talks over it
	MaxConcurrent int      `json:"max_concurrent"` // generator-side cap on live sessions; arrivals over it are counted, not queued
	SpeakMin      Duration `json:"speak_min"`      // length of each consultant turn
	SpeakMax      Duration `json:"speak_max"`
	StallAfter    Duration `json:"stall_after"`    // a playback underrun longer than this counts as a stall
	NoReplyAfter  Duration `json:"no_reply_after"` // how long to wait for a reply after finishing a turn
}

// Scenario is the whole run. Everything has a default (DefaultScenario); a JSON file may override any field.
type Scenario struct {
	Name        string             `json:"name"`
	Target      string             `json:"target"`
	Users       int                `json:"users"` // virtual identities; arrivals walk a permutation of them so a long run touches every one
	Seed        int64              `json:"seed"`
	Phases      []Phase            `json:"phases"`
	Mix         map[string]float64 `json:"mix"`    // journey weights: reader, author, admin, voice
	OpMix       map[string]float64 `json:"op_mix"` // reader actions: list, search, get
	ActionsMin  int                `json:"actions_min"`
	ActionsMax  int                `json:"actions_max"`
	ThinkMin    Duration           `json:"think_min"`
	ThinkMax    Duration           `json:"think_max"`
	Voice       VoiceCfg           `json:"voice"`
	MaxInflight int                `json:"max_inflight"` // generator-side cap on live journeys; arrivals over it are counted as dropped by the generator
	Timeout     Duration           `json:"timeout"`      // per HTTP request
	Drain       Duration           `json:"drain"`        // how long to wait for live journeys after the last phase
	SeedStories int                `json:"seed_stories"` // stories written before the run starts (not measured)
	AdminUsers  int                `json:"admin_users"`
}

var journeyKinds = []string{"reader", "author", "admin", "voice"}
var opKinds = []string{"list", "search", "get"}

func defaultMix() map[string]float64 {
	return map[string]float64{"reader": 62, "author": 25, "admin": 3, "voice": 10}
}
func defaultOpMix() map[string]float64 {
	return map[string]float64{"list": 40, "search": 30, "get": 30}
}

func DefaultScenario() *Scenario {
	return &Scenario{
		Name: "default", Target: "http://127.0.0.1:8799", Users: 100000, Seed: 1,
		Mix: defaultMix(), OpMix: defaultOpMix(), ActionsMin: 3, ActionsMax: 7,
		ThinkMin: Duration(300 * time.Millisecond), ThinkMax: Duration(2 * time.Second),
		Voice:       VoiceCfg{Duration: Duration(25 * time.Second), BargeInProb: 0.25, MaxConcurrent: 2000, SpeakMin: Duration(3 * time.Second), SpeakMax: Duration(6 * time.Second), StallAfter: Duration(750 * time.Millisecond), NoReplyAfter: Duration(20 * time.Second)},
		MaxInflight: 30000, Timeout: Duration(15 * time.Second), Drain: Duration(45 * time.Second), AdminUsers: 20,
	}
}

// BuildPhases is the ramp, steady and spike shape: ramp 0 to rate, hold rate, then the deadline-day spike at spikeMult times rate.
func BuildPhases(rate float64, ramp, steady, spike time.Duration, spikeMult float64) []Phase {
	var p []Phase
	if ramp > 0 {
		p = append(p, Phase{Name: "ramp", Duration: Duration(ramp), RateFrom: 0, RateTo: rate})
	}
	if steady > 0 {
		p = append(p, Phase{Name: "steady", Duration: Duration(steady), RateFrom: rate, RateTo: rate})
	}
	if spike > 0 {
		p = append(p, Phase{Name: "spike", Duration: Duration(spike), RateFrom: rate * spikeMult, RateTo: rate * spikeMult})
	}
	return p
}

// ParseScenario reads a JSON scenario over the defaults. Unknown fields are an error.
func ParseScenario(r io.Reader) (*Scenario, error) {
	s := DefaultScenario()
	s.Phases, s.Mix, s.OpMix = nil, nil, nil
	dec := json.NewDecoder(r)
	dec.DisallowUnknownFields()
	if err := dec.Decode(s); err != nil {
		return nil, err
	}
	if s.Mix == nil {
		s.Mix = defaultMix()
	}
	if s.OpMix == nil {
		s.OpMix = defaultOpMix()
	}
	s.normalize()
	return s, nil
}

func (s *Scenario) normalize() {
	for i := range s.Phases {
		if s.Phases[i].Rate != nil {
			s.Phases[i].RateFrom, s.Phases[i].RateTo = *s.Phases[i].Rate, *s.Phases[i].Rate
			s.Phases[i].Rate = nil
		}
		if s.Phases[i].Name == "" {
			s.Phases[i].Name = fmt.Sprintf("phase%d", i+1)
		}
	}
}

func (s *Scenario) Validate() error {
	if s.Users < 1 {
		return fmt.Errorf("users must be at least 1")
	}
	if len(s.Phases) == 0 {
		return fmt.Errorf("a scenario needs at least one phase")
	}
	for _, p := range s.Phases {
		if p.Duration <= 0 {
			return fmt.Errorf("phase %q needs a positive duration", p.Name)
		}
		if p.RateFrom < 0 || p.RateTo < 0 || math.IsNaN(p.RateFrom) || math.IsNaN(p.RateTo) {
			return fmt.Errorf("phase %q has a negative or invalid rate", p.Name)
		}
	}
	if err := checkMix("mix", s.Mix, journeyKinds); err != nil {
		return err
	}
	if s.OpMix != nil {
		if err := checkMix("op_mix", s.OpMix, opKinds); err != nil {
			return err
		}
	}
	if s.ThinkMax < s.ThinkMin {
		return fmt.Errorf("think_max is below think_min")
	}
	if s.ActionsMax < s.ActionsMin {
		return fmt.Errorf("actions_max is below actions_min")
	}
	return nil
}

func checkMix(name string, m map[string]float64, allowed []string) error {
	sum := 0.0
	for k, v := range m {
		ok := false
		for _, a := range allowed {
			ok = ok || a == k
		}
		if !ok {
			return fmt.Errorf("%s has an unknown key %q (allowed: %v)", name, k, allowed)
		}
		if v < 0 {
			return fmt.Errorf("%s weight for %q is negative", name, k)
		}
		sum += v
	}
	if sum <= 0 {
		return fmt.Errorf("%s needs a positive total weight", name)
	}
	return nil
}

// DisableVoice zeroes the voice weight (a non-local target would run the real Workers AI, a paid model).
func (s *Scenario) DisableVoice() {
	if s.Mix != nil {
		s.Mix["voice"] = 0
	}
}

func (s *Scenario) Total() time.Duration {
	var t time.Duration
	for _, p := range s.Phases {
		t += time.Duration(p.Duration)
	}
	return t
}

// PhaseAt returns the phase index containing t, and false once the run is over.
func (s *Scenario) PhaseAt(t time.Duration) (int, bool) {
	var start time.Duration
	for i, p := range s.Phases {
		end := start + time.Duration(p.Duration)
		if t >= start && t < end {
			return i, true
		}
		start = end
	}
	return 0, false
}

// RateAt is the arrival rate (journeys per second) at run time t.
func (s *Scenario) RateAt(t time.Duration) float64 {
	var start time.Duration
	for _, p := range s.Phases {
		d := time.Duration(p.Duration)
		if t >= start && t < start+d {
			f := float64(t-start) / float64(d)
			return p.RateFrom + (p.RateTo-p.RateFrom)*f
		}
		start += d
	}
	return 0
}

// NextArrival is the intended time of the arrival after t: an exponential gap (Poisson arrivals) at the rate in force at t.
// u is a uniform draw in (0,1). A phase with no traffic jumps to the start of the next one. Open loop: the runner fires at these
// times whether or not earlier journeys have finished, so a slow server does not slow the offered load down.
func (s *Scenario) NextArrival(t time.Duration, u float64) time.Duration {
	if u <= 0 {
		u = 1e-12
	}
	rate := s.RateAt(t)
	if rate < 0.01 { // idle or the first instant of a ramp from zero: step to where the rate is real, or to the next phase
		var start time.Duration
		for _, p := range s.Phases {
			d := time.Duration(p.Duration)
			if t < start+d {
				if p.RateFrom < 0.01 && p.RateTo < 0.01 {
					return start + d
				}
				break
			}
			start += d
		}
		rate = 0.01
		if t+100*time.Millisecond > s.Total() {
			return s.Total()
		}
		// ramp from zero: the first arrival comes after the rate has had a moment to rise; use the rate 100 ms ahead
		if r := s.RateAt(t + 100*time.Millisecond); r > rate {
			rate = r
		}
	}
	return t + time.Duration(-math.Log(u)/rate*float64(time.Second))
}

// PickWeighted draws a key by weight using u in [0,1). Keys are sorted so a given u always gives the same answer.
func PickWeighted(m map[string]float64, u float64) string {
	keys := make([]string, 0, len(m))
	total := 0.0
	for k, v := range m {
		if v > 0 {
			keys = append(keys, k)
			total += v
		}
	}
	sort.Strings(keys)
	x := u * total
	for _, k := range keys {
		if x < m[k] {
			return k
		}
		x -= m[k]
	}
	if len(keys) > 0 {
		return keys[len(keys)-1]
	}
	return ""
}

// IdentityFor maps the i-th arrival to a virtual user through a full-cycle permutation (a stride coprime to n), so n arrivals
// touch n distinct identities and a bigger run revisits them evenly. The distinct identities touched are reported.
func IdentityFor(i uint64, n int) int {
	if n <= 1 {
		return 0
	}
	stride := uint64(n)*382/1000 | 1 // about 0.382 n (golden ratio), odd, then made coprime
	for gcd(stride, uint64(n)) != 1 {
		stride += 2
	}
	return int((i * stride) % uint64(n))
}

func gcd(a, b uint64) uint64 {
	for b != 0 {
		a, b = b, a%b
	}
	return a
}
