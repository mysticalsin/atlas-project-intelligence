package main

import (
	"math"
	"math/rand"
	"strings"
	"testing"
	"time"
)

func testScenario() *Scenario {
	return &Scenario{Users: 1000, Phases: []Phase{
		{Name: "ramp", Duration: Duration(10 * time.Second), RateFrom: 0, RateTo: 100},
		{Name: "steady", Duration: Duration(20 * time.Second), RateFrom: 100, RateTo: 100},
		{Name: "spike", Duration: Duration(5 * time.Second), RateFrom: 1000, RateTo: 1000},
	}}
}

func TestRateAndPhaseAt(t *testing.T) {
	s := testScenario()
	if s.Total() != 35*time.Second {
		t.Fatalf("total %v", s.Total())
	}
	if r := s.RateAt(5 * time.Second); math.Abs(r-50) > 1e-9 {
		t.Fatalf("mid-ramp rate %v", r)
	}
	if r := s.RateAt(15 * time.Second); r != 100 {
		t.Fatalf("steady rate %v", r)
	}
	if r := s.RateAt(31 * time.Second); r != 1000 {
		t.Fatalf("spike rate %v", r)
	}
	for _, c := range []struct {
		at   time.Duration
		want int
		ok   bool
	}{{0, 0, true}, {9999 * time.Millisecond, 0, true}, {10 * time.Second, 1, true}, {29999 * time.Millisecond, 1, true}, {30 * time.Second, 2, true}, {35 * time.Second, 0, false}} {
		i, ok := s.PhaseAt(c.at)
		if i != c.want || ok != c.ok {
			t.Errorf("PhaseAt(%v) = %d,%v want %d,%v", c.at, i, ok, c.want, c.ok)
		}
	}
}

// Walk the whole schedule the way the runner does and count arrivals per phase: they must match the integral of the rate.
func TestPoissonArrivalCountsMatchRate(t *testing.T) {
	s := testScenario()
	r := rand.New(rand.NewSource(42))
	counts := make([]int, 3)
	for at := s.NextArrival(0, r.Float64()); at < s.Total(); at = s.NextArrival(at, r.Float64()) {
		if i, ok := s.PhaseAt(at); ok {
			counts[i]++
		}
	}
	want := []float64{500, 2000, 5000} // 0.5*10*100, 20*100, 5*1000
	for i := range want {
		if math.Abs(float64(counts[i])-want[i]) > want[i]*0.12+10 {
			t.Errorf("phase %d arrivals %d, want about %v", i, counts[i], want[i])
		}
	}
}

func TestSpikeIsTenTimesSteady(t *testing.T) {
	s := BuildPhases(100, 30*time.Second, 60*time.Second, 20*time.Second, 10)
	if len(s) != 3 || s[0].Name != "ramp" || s[1].Name != "steady" || s[2].Name != "spike" {
		t.Fatalf("phases %+v", s)
	}
	if s[1].RateTo != 100 || s[2].RateFrom != 1000 || s[2].RateTo != 1000 || s[0].RateFrom != 0 || s[0].RateTo != 100 {
		t.Fatalf("rates %+v", s)
	}
}

func TestZeroRateDoesNotStall(t *testing.T) {
	s := &Scenario{Users: 10, Phases: []Phase{{Name: "idle", Duration: Duration(10 * time.Second)}, {Name: "go", Duration: Duration(10 * time.Second), RateFrom: 50, RateTo: 50}}}
	next := s.NextArrival(0, 0.5)
	if next < 10*time.Second || next > 11*time.Second {
		t.Fatalf("an idle phase must jump to the next one, got %v", next)
	}
}

func TestValidate(t *testing.T) {
	good := testScenario()
	good.Mix = defaultMix()
	if err := good.Validate(); err != nil {
		t.Fatal(err)
	}
	for name, mutate := range map[string]func(*Scenario){
		"no users":      func(s *Scenario) { s.Users = 0 },
		"no phases":     func(s *Scenario) { s.Phases = nil },
		"negative rate": func(s *Scenario) { s.Phases[0].RateFrom = -1 },
		"zero duration": func(s *Scenario) { s.Phases[0].Duration = 0 },
		"unknown mix":   func(s *Scenario) { s.Mix = map[string]float64{"banana": 1} },
		"empty mix":     func(s *Scenario) { s.Mix = map[string]float64{} },
		"think order":   func(s *Scenario) { s.ThinkMin, s.ThinkMax = Duration(time.Second), Duration(time.Millisecond) },
	} {
		s := testScenario()
		s.Mix = defaultMix()
		mutate(s)
		if err := s.Validate(); err == nil {
			t.Errorf("%s must be rejected", name)
		}
	}
}

func TestParseJSONDurationsAndRate(t *testing.T) {
	js := `{"users":50000,"phases":[{"name":"a","duration":"30s","rate":10},{"name":"b","duration":"1m","rate_from":10,"rate_to":20}],"mix":{"reader":1},"think_min":"100ms","think_max":"2s"}`
	s, err := ParseScenario(strings.NewReader(js))
	if err != nil {
		t.Fatal(err)
	}
	if s.Users != 50000 || s.Phases[0].RateFrom != 10 || s.Phases[0].RateTo != 10 || time.Duration(s.Phases[1].Duration) != time.Minute || time.Duration(s.ThinkMax) != 2*time.Second {
		t.Fatalf("%+v", s)
	}
	if _, err := ParseScenario(strings.NewReader(`{"users":1,"bogus":true}`)); err == nil {
		t.Fatal("unknown fields must be rejected so a typo cannot silently change a run")
	}
}

func TestPickJourneyFollowsWeights(t *testing.T) {
	mix := map[string]float64{"reader": 60, "author": 25, "admin": 5, "voice": 10}
	r := rand.New(rand.NewSource(1))
	got := map[string]int{}
	for i := 0; i < 100000; i++ {
		got[PickWeighted(mix, r.Float64())]++
	}
	for k, w := range mix {
		if math.Abs(float64(got[k])/1000-w) > 1.0 {
			t.Errorf("%s drawn %.1f percent, want %v", k, float64(got[k])/1000, w)
		}
	}
}

func TestIdentityPermutationCoversEveryUser(t *testing.T) {
	for _, n := range []int{1, 2, 1000, 100000} {
		seen := make([]bool, n)
		for i := 0; i < n; i++ {
			u := IdentityFor(uint64(i), n)
			if u < 0 || u >= n || seen[u] {
				t.Fatalf("n=%d: arrival %d mapped to %d (duplicate or out of range)", n, i, u)
			}
			seen[u] = true
		}
	}
}

func TestVoiceDisabledOffLocal(t *testing.T) {
	s := testScenario()
	s.Mix = map[string]float64{"reader": 50, "voice": 50}
	s.DisableVoice()
	if s.Mix["voice"] != 0 || s.Mix["reader"] != 50 {
		t.Fatalf("%+v", s.Mix)
	}
}
