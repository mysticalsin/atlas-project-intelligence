package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

// Runner owns one run: the shared HTTP client, the arrival loop, and the journeys it launches.
type Runner struct {
	sc       *Scenario
	m        *Metrics
	target   *url.URL
	origin   string
	local    bool
	token    string // Access JWT for a staging run, read from an environment variable by name, never from a file or a flag value
	client   *http.Client
	start    time.Time
	inflight int64
	peak     int64 // the most journeys live at once (the virtual users actually reached), reported as peak_live_journeys
	voiceNow int64
	owned    [256]ownedShard
}

type ownedShard struct {
	mu  sync.Mutex
	ids map[int]string
}

// Identity is one virtual user. Local runs speak as x-atlas-dev-user; the dev server signs a local Access token for it.
type Identity struct {
	Idx   int
	Email string
	Admin bool
}

func userIdentity(i int) Identity {
	return Identity{Idx: i, Email: fmt.Sprintf("user-%06d@loadgen.test", i)}
}
func adminIdentity(k int) Identity {
	return Identity{Idx: -1 - k, Email: fmt.Sprintf("admin-%02d@loadgen.test", k), Admin: true}
}

func NewRunner(sc *Scenario, target *url.URL, local bool, token string, m *Metrics) *Runner {
	tr := &http.Transport{
		MaxIdleConns: 4096, MaxIdleConnsPerHost: 4096, IdleConnTimeout: 90 * time.Second,
		DialContext: (&net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
	}
	r := &Runner{sc: sc, m: m, target: target, local: local, token: token,
		origin: target.Scheme + "://" + target.Host,
		client: &http.Client{Transport: tr, Timeout: time.Duration(sc.Timeout),
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}} // a redirect could leave the validated host
	for i := range r.owned {
		r.owned[i].ids = map[int]string{}
	}
	return r
}

func (r *Runner) shard(user int) *ownedShard { return &r.owned[uint(user)%uint(len(r.owned))] }
func (r *Runner) ownedStory(user int) string {
	s := r.shard(user)
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ids[user]
}
func (r *Runner) setOwned(user int, id string) {
	s := r.shard(user)
	s.mu.Lock()
	s.ids[user] = id
	s.mu.Unlock()
}

// phaseNow is the phase in force now, used to file every measurement; after the last phase the last one keeps collecting the drain.
func (r *Runner) phaseNow() int {
	i, ok := r.sc.PhaseAt(time.Since(r.start))
	if !ok {
		return len(r.sc.Phases) - 1
	}
	return i
}

func (r *Runner) phaseNames() []string {
	names := make([]string, len(r.sc.Phases))
	for i, p := range r.sc.Phases {
		names[i] = p.Name
	}
	return names
}

func classify(err error) string {
	var ne net.Error
	switch {
	case err == nil:
		return ""
	case errors.Is(err, context.Canceled):
		return "net_canceled"
	case errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &ne) && ne.Timeout()):
		return "net_timeout"
	case errors.Is(err, syscall.ECONNREFUSED):
		return "net_refused"
	case errors.Is(err, syscall.ECONNRESET) || errors.Is(err, io.EOF) || errors.Is(err, syscall.EPIPE) || errors.Is(err, io.ErrUnexpectedEOF):
		return "net_reset"
	case strings.Contains(err.Error(), "too many open files"):
		return "net_fd_limit"
	case strings.Contains(err.Error(), "can't assign requested address"):
		return "net_ports"
	}
	return "net_other"
}

func (r *Runner) headers(h http.Header, id Identity) {
	h.Set("Origin", r.origin)
	if r.local {
		h.Set("x-atlas-dev-user", id.Email)
		if id.Admin {
			h.Set("x-atlas-dev-role", "admin")
		}
	} else if r.token != "" {
		h.Set("Cf-Access-Jwt-Assertion", r.token)
	}
}

// do sends one request and records it under op. A run cancelled during the drain is not recorded as an error.
func (r *Runner) do(ctx context.Context, id Identity, op, method, path string, body []byte, csrf string) (int, []byte, error) {
	var rd io.Reader
	if body != nil {
		rd = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, r.origin+path, rd)
	if err != nil {
		return 0, nil, err
	}
	r.headers(req.Header, id)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if csrf != "" {
		req.Header.Set("X-Atlas-CSRF", csrf)
	}
	if id.Idx >= 0 {
		r.m.Touch(id.Idx)
	}
	phase := r.phaseNow()
	t0 := time.Now()
	resp, err := r.client.Do(req)
	var data []byte
	if err == nil {
		data, err = io.ReadAll(io.LimitReader(resp.Body, 4<<20))
		resp.Body.Close()
	}
	d := time.Since(t0)
	if err != nil {
		c := classify(err)
		if c != "net_canceled" {
			r.m.Op(phase, op, d, c, false)
		}
		return 0, nil, err
	}
	r.m.Op(phase, op, d, strconv.Itoa(resp.StatusCode), resp.StatusCode >= 200 && resp.StatusCode < 300)
	return resp.StatusCode, data, nil
}

// firstValue pulls the string after key (for example `"csrf":"`) without decoding the whole body: list answers can be 100 KB.
func firstValue(b []byte, key string) string {
	i := bytes.Index(b, []byte(key))
	if i < 0 {
		return ""
	}
	rest := b[i+len(key):]
	j := bytes.IndexByte(rest, '"')
	if j < 0 {
		return ""
	}
	return string(rest[:j])
}

var searchTerms = []string{"claims", "routing", "insurance", "pilot", "queue", "dashboard", "france", "python", "triage", "model", "zebracorp", "fallback"}

type journey struct {
	r     *Runner
	id    Identity
	rng   *rand.Rand
	csrf  string
	ids   []string // story ids seen in the last list
	ctx   context.Context
	index uint64
}

func (j *journey) think() {
	lo, hi := time.Duration(j.r.sc.ThinkMin), time.Duration(j.r.sc.ThinkMax)
	d := lo
	if hi > lo {
		d += time.Duration(j.rng.Int63n(int64(hi - lo)))
	}
	t := time.NewTimer(d)
	select {
	case <-t.C:
	case <-j.ctx.Done():
		t.Stop()
	}
}

func (j *journey) bootstrap() bool {
	st, b, err := j.r.do(j.ctx, j.id, "bootstrap", "GET", "/api/bootstrap", nil, "")
	if err != nil || st != 200 {
		return false
	}
	j.csrf = firstValue(b, `"csrf":"`)
	return j.csrf != ""
}

func (j *journey) list() {
	st, b, err := j.r.do(j.ctx, j.id, "list", "GET", "/api/library", nil, "")
	if err != nil || st != 200 {
		return
	}
	j.ids = j.ids[:0]
	for rest := b; len(j.ids) < 8; {
		i := bytes.Index(rest, []byte(`"id":"`))
		if i < 0 {
			break
		}
		rest = rest[i+6:]
		if len(rest) >= 32 {
			j.ids = append(j.ids, string(rest[:32]))
		}
	}
}

func (j *journey) search() {
	q := searchTerms[j.rng.Intn(len(searchTerms))]
	j.r.do(j.ctx, j.id, "search", "GET", "/api/library?q="+q, nil, "")
}

func (j *journey) get() {
	id := j.r.ownedStory(j.id.Idx)
	if id == "" && len(j.ids) > 0 {
		id = j.ids[j.rng.Intn(len(j.ids))]
	}
	if id == "" { // a person opens the list, then a story
		j.list()
		if len(j.ids) == 0 {
			return
		}
		id = j.ids[0]
	}
	j.r.do(j.ctx, j.id, "get", "GET", "/api/library/"+id, nil, "")
}

func storyBody(rng *rand.Rand, local string) []byte {
	n := rng.Intn(1_000_000)
	ref := map[string]any{
		"title": "Claims triage " + strconv.Itoa(n), "stage": "Production", "sector": "Insurance",
		"consultant": map[string]any{"name": "Alex", "role": "Data engineer"},
		"client":     map[string]any{"name": "Zebracorp", "location": "Lyon", "contact": "Head of Claims"},
		"details": map[string]any{"projectId": "PRJ-" + strconv.Itoa(n), "country": "France", "start": "2024-03", "end": "2024-11", "teamSize": 6, "teamRoles": []string{"Data engineer"},
			"technologies": []string{"Python"}, "deliverables": []string{"Routing model"}, "serviceLines": []string{"Data & AI"}, "consultants": []string{}, "links": []string{}},
		"answers": []string{
			"Zebracorp had claims bouncing between three teams, slowing payouts for customers across the region. Case " + strconv.Itoa(n),
			"I designed and built the routing model and ran the pilot with two teams.",
			"We compared rules against a model, chose the model, and kept a manual fallback for edge cases.",
			"Triage fell from 40 to 12 minutes per claim according to the operations dashboard.",
			"Operations dashboard export v3, before and after quarters.",
			"Any insurer or service desk with manual routing and a measurable queue would benefit."},
		"validation": map[string]any{"manager": map[string]any{"name": "Sam", "email": "manager@mantu.com"}, "managerStaff": false},
	}
	b, _ := json.Marshal(map[string]any{"localId": local, "reference": ref})
	return b
}

func (j *journey) upsert() {
	body := storyBody(j.rng, "s"+strconv.Itoa(j.rng.Intn(3))) // up to three stories per person: some saves create, some revise
	st, b, err := j.r.do(j.ctx, j.id, "upsert", "POST", "/api/library", body, j.csrf)
	if err == nil && (st == 200 || st == 201) {
		if id := firstValue(b, `"id":"`); len(id) == 32 {
			j.r.setOwned(j.id.Idx, id)
		}
	}
}

func (j *journey) profileRead() {
	j.r.do(j.ctx, j.id, "profile_get", "GET", "/api/library/profile", nil, "")
}
func (j *journey) profileWrite() {
	body := fmt.Sprintf(`{"kind":"spokenAsk","version":1,"granted":%t}`, j.rng.Intn(2) == 0)
	j.r.do(j.ctx, j.id, "profile_write", "POST", "/api/library/profile/consent", []byte(body), j.csrf)
}

func (j *journey) live() bool { return j.ctx.Err() == nil }

func (j *journey) readerJourney() {
	n := j.r.sc.ActionsMin
	if span := j.r.sc.ActionsMax - j.r.sc.ActionsMin; span > 0 {
		n += j.rng.Intn(span + 1)
	}
	for i := 0; i < n && j.live(); i++ {
		j.think()
		switch PickWeighted(j.r.sc.OpMix, j.rng.Float64()) {
		case "list":
			j.list()
		case "search":
			j.search()
		default:
			j.get()
		}
	}
}

func (j *journey) authorJourney() {
	steps := []func(){j.list, j.upsert, j.get, j.profileRead, j.profileWrite, j.upsert, j.search}
	for _, f := range steps {
		if !j.live() {
			return
		}
		j.think()
		f()
	}
}

func (j *journey) adminJourney() {
	for i := 0; i < 2 && j.live(); i++ {
		j.think()
		j.r.do(j.ctx, j.id, "admin_metrics", "GET", "/api/library/admin/metrics", nil, "")
		j.think()
		j.r.do(j.ctx, j.id, "analytics", "GET", "/api/library/analytics", nil, "")
	}
}

func (r *Runner) runJourney(ctx context.Context, kind string, idx uint64, user int, seed int64) {
	defer atomic.AddInt64(&r.inflight, -1)
	j := &journey{r: r, rng: rand.New(rand.NewSource(seed)), ctx: ctx, index: idx}
	if kind == "admin" {
		j.id = adminIdentity(int(idx % uint64(max(1, r.sc.AdminUsers))))
	} else {
		j.id = userIdentity(user)
	}
	r.m.Count("journeys_started", 1)
	if !j.bootstrap() {
		r.m.Count("journeys_failed_bootstrap", 1)
		return
	}
	switch kind {
	case "reader":
		j.readerJourney()
	case "author":
		j.authorJourney()
	case "admin":
		j.adminJourney()
	case "voice":
		defer atomic.AddInt64(&r.voiceNow, -1)
		r.runVoice(ctx, j)
	}
	r.m.Count("journeys_done_"+kind, 1)
}

// Run is the open-loop arrival loop: journeys start at the scheduled times whether or not earlier ones have finished. When the
// generator itself cannot keep the schedule it says so (sched_lag, journeys dropped at max_inflight), so a generator limit is never
// mistaken for a server limit.
func (r *Runner) Run(ctx context.Context) {
	rng := rand.New(rand.NewSource(r.sc.Seed))
	r.start = time.Now()
	total := r.sc.Total()
	var wg sync.WaitGroup
	next := r.sc.NextArrival(0, rng.Float64())
	var i uint64
	for next < total && ctx.Err() == nil {
		if d := time.Until(r.start.Add(next)); d > 200*time.Microsecond {
			t := time.NewTimer(d)
			select {
			case <-t.C:
			case <-ctx.Done():
				t.Stop()
			}
		}
		if p, ok := r.sc.PhaseAt(next); ok {
			if lag := time.Since(r.start) - next; lag > 0 {
				r.m.Obs(p, "sched_lag", lag)
			}
		}
		kind := PickWeighted(r.sc.Mix, rng.Float64())
		user := IdentityFor(i, r.sc.Users)
		seed := r.sc.Seed*1_000_003 + int64(i)
		i++
		next = r.sc.NextArrival(next, rng.Float64())
		if kind == "voice" {
			if atomic.LoadInt64(&r.voiceNow) >= int64(r.sc.Voice.MaxConcurrent) {
				r.m.Count("voice_skipped_at_cap", 1)
				continue
			}
		}
		if atomic.LoadInt64(&r.inflight) >= int64(r.sc.MaxInflight) {
			r.m.Count("dropped_by_generator_at_max_inflight", 1)
			continue
		}
		raisePeak(&r.peak, atomic.AddInt64(&r.inflight, 1))
		if kind == "voice" {
			atomic.AddInt64(&r.voiceNow, 1)
		}
		wg.Add(1)
		go func(kind string, idx uint64, user int, seed int64) {
			defer wg.Done()
			r.runJourney(ctx, kind, idx, user, seed)
		}(kind, i-1, user, seed)
	}
	r.m.Count("arrivals_scheduled", i)
	r.m.Count("peak_live_journeys", uint64(atomic.LoadInt64(&r.peak)))
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(time.Duration(r.sc.Drain)):
		r.m.Count("journeys_aborted_at_drain_timeout", uint64(atomic.LoadInt64(&r.inflight)))
	case <-ctx.Done():
	}
	r.client.CloseIdleConnections()
}

// Seed writes n stories before the run (not measured) so reads have something to scan. Returns how long it took.
func (r *Runner) Seed(ctx context.Context, n int) (time.Duration, int) {
	if n <= 0 {
		return 0, 0
	}
	t0 := time.Now()
	var wg sync.WaitGroup
	var okN int64
	sem := make(chan struct{}, 32)
	m := NewMetrics(r.phaseNames(), r.sc.Users)
	r.start = time.Now().Add(-time.Hour) // phaseNow is only consulted for filing metrics, which seed discards
	saved := r.m
	r.m = m
	defer func() { r.m = saved }()
	for i := 0; i < n && ctx.Err() == nil; i++ {
		sem <- struct{}{}
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			defer func() { <-sem }()
			j := &journey{r: r, rng: rand.New(rand.NewSource(int64(i) + 99)), ctx: ctx, id: userIdentity(IdentityFor(uint64(i), r.sc.Users))}
			if !j.bootstrap() {
				return
			}
			j.upsert()
			atomic.AddInt64(&okN, 1)
		}(i)
	}
	wg.Wait()
	return time.Since(t0), int(okN)
}

func tokenFromEnv(name string) (string, error) {
	if name == "" {
		return "", nil
	}
	v := os.Getenv(name)
	if v == "" {
		return "", fmt.Errorf("environment variable %s is empty or not set", name)
	}
	return v, nil
}

// raisePeak stores v in *peak when it is larger (safe under concurrent callers).
func raisePeak(peak *int64, v int64) {
	for {
		old := atomic.LoadInt64(peak)
		if v <= old || atomic.CompareAndSwapInt64(peak, old, v) {
			return
		}
	}
}
