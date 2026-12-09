package main

import (
	"sort"
	"sync"
	"sync/atomic"
	"time"
)

// Series is one measured thing in one phase: a latency histogram plus an outcome tally.
type Series struct {
	Lat   Hist
	Total uint64
	Err   uint64
	codes sync.Map // string -> *uint64
}

func (s *Series) code(c string) { s.addCode(c, 1) }
func (s *Series) addCode(c string, n uint64) {
	if v, ok := s.codes.Load(c); ok {
		atomic.AddUint64(v.(*uint64), n)
		return
	}
	cnt := new(uint64)
	actual, _ := s.codes.LoadOrStore(c, cnt)
	atomic.AddUint64(actual.(*uint64), n)
}

func (s *Series) Codes() map[string]uint64 {
	out := map[string]uint64{}
	s.codes.Range(func(k, v any) bool { out[k.(string)] = atomic.LoadUint64(v.(*uint64)); return true })
	return out
}

// Metrics is the registry for the run. Series are created on first use under a lock; recording is then lock-free.
type Metrics struct {
	phases   []string
	mu       sync.RWMutex
	series   map[string]*Series // "phase\x00name"
	counters sync.Map           // string -> *uint64
	identity []uint64           // bitset of virtual users that sent at least one request
	distinct uint64
}

func NewMetrics(phases []string, users int) *Metrics {
	return &Metrics{phases: phases, series: map[string]*Series{}, identity: make([]uint64, (users+63)/64)}
}

func (m *Metrics) get(phase int, name string) *Series {
	key := m.phases[phase] + "\x00" + name
	m.mu.RLock()
	s := m.series[key]
	m.mu.RUnlock()
	if s != nil {
		return s
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if s = m.series[key]; s == nil {
		s = new(Series)
		m.series[key] = s
	}
	return s
}

// Op records one request: latency, outcome code ("200", "429", "net_timeout"...) and whether it counts as a success.
func (m *Metrics) Op(phase int, name string, d time.Duration, code string, ok bool) {
	s := m.get(phase, name)
	s.Lat.Record(d)
	atomic.AddUint64(&s.Total, 1)
	if !ok {
		atomic.AddUint64(&s.Err, 1)
	}
	s.code(code)
}

// Obs records a latency-only observation (voice timings, scheduling lag): no outcome.
func (m *Metrics) Obs(phase int, name string, d time.Duration) {
	s := m.get(phase, name)
	s.Lat.Record(d)
	atomic.AddUint64(&s.Total, 1)
}

func (m *Metrics) Count(name string, n uint64) {
	if v, ok := m.counters.Load(name); ok {
		atomic.AddUint64(v.(*uint64), n)
		return
	}
	c := new(uint64)
	actual, _ := m.counters.LoadOrStore(name, c)
	atomic.AddUint64(actual.(*uint64), n)
}

func (m *Metrics) Counters() map[string]uint64 {
	out := map[string]uint64{}
	m.counters.Range(func(k, v any) bool { out[k.(string)] = atomic.LoadUint64(v.(*uint64)); return true })
	return out
}

// Touch marks a virtual user as having been used; Distinct counts them.
func (m *Metrics) Touch(user int) {
	w, bit := user/64, uint64(1)<<(uint(user)%64)
	for {
		old := atomic.LoadUint64(&m.identity[w])
		if old&bit != 0 {
			return
		}
		if atomic.CompareAndSwapUint64(&m.identity[w], old, old|bit) {
			atomic.AddUint64(&m.distinct, 1)
			return
		}
	}
}
func (m *Metrics) Distinct() uint64 { return atomic.LoadUint64(&m.distinct) }

// Merged rolls one series name up across all phases (nil if it was never recorded).
func (m *Metrics) Merged(name string) *Series {
	out := new(Series)
	any := false
	for i := range m.phases {
		m.mu.RLock()
		s := m.series[m.phases[i]+"\x00"+name]
		m.mu.RUnlock()
		if s == nil {
			continue
		}
		any = true
		out.Lat.Merge(&s.Lat)
		atomic.AddUint64(&out.Total, atomic.LoadUint64(&s.Total))
		atomic.AddUint64(&out.Err, atomic.LoadUint64(&s.Err))
		for c, n := range s.Codes() {
			out.addCode(c, n)
		}
	}
	if !any {
		return nil
	}
	return out
}

func (m *Metrics) Phase(phase int, name string) *Series {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.series[m.phases[phase]+"\x00"+name]
}

// Names lists every series name that was recorded, sorted with HTTP operations first, voice after, generator health last.
func (m *Metrics) Names() []string {
	m.mu.RLock()
	set := map[string]bool{}
	for k := range m.series {
		for i := 0; i < len(k); i++ {
			if k[i] == 0 {
				set[k[i+1:]] = true
				break
			}
		}
	}
	m.mu.RUnlock()
	var names []string
	for n := range set {
		names = append(names, n)
	}
	rank := func(n string) int {
		switch {
		case len(n) > 6 && n[:6] == "voice_" || n == "ws_connect":
			return 1
		case n == "sched_lag" || n == "mic_tick_lag":
			return 2
		}
		return 0
	}
	sort.Slice(names, func(i, j int) bool {
		if ri, rj := rank(names[i]), rank(names[j]); ri != rj {
			return ri < rj
		}
		return names[i] < names[j]
	})
	return names
}
