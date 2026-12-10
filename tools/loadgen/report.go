package main

import (
	"fmt"
	"sort"
	"strings"
	"time"
)

type OpRow struct {
	Name      string            `json:"name"`
	Count     uint64            `json:"count"`
	Errors    uint64            `json:"errors"`
	ErrorRate float64           `json:"error_rate"`
	RPS       float64           `json:"per_second"`
	P50ms     float64           `json:"p50_ms"`
	P95ms     float64           `json:"p95_ms"`
	P99ms     float64           `json:"p99_ms"`
	Maxms     float64           `json:"max_ms"`
	Meanms    float64           `json:"mean_ms"`
	Codes     map[string]uint64 `json:"codes,omitempty"`
}

type PhaseReport struct {
	Name     string       `json:"name"`
	Seconds  float64      `json:"seconds"`
	RateFrom float64      `json:"rate_from"`
	RateTo   float64      `json:"rate_to"`
	Ops      []OpRow      `json:"ops"`
	Server   *ServerPhase `json:"server,omitempty"`
}

type ServerPhase struct {
	Samples    int     `json:"samples"`
	CPUMeanPct float64 `json:"cpu_mean_pct"`
	CPUMaxPct  float64 `json:"cpu_max_pct"`
	LoopP99Max float64 `json:"loop_p99_max_ms"`
	LoopMaxMs  float64 `json:"loop_max_ms"`
	RSSMaxMB   int     `json:"rss_max_mb"`
	WSOpenMax  int     `json:"ws_open_max"`
}

type Report struct {
	Scenario   *Scenario         `json:"scenario"`
	Target     string            `json:"target"`
	Local      bool              `json:"local"`
	GuardNote  string            `json:"guard_note,omitempty"`
	Started    time.Time         `json:"started"`
	Seconds    float64           `json:"seconds"`
	Seed       map[string]any    `json:"seed,omitempty"`
	Distinct   uint64            `json:"distinct_users_used"`
	Totals     OpRow             `json:"http_totals"`
	Ops        []OpRow           `json:"ops"`
	Phases     []PhaseReport     `json:"phases"`
	Counters   map[string]uint64 `json:"counters"`
	Findings   []string          `json:"findings"`
	ServerErr  string            `json:"server_stats_error,omitempty"`
	ServerLast *ServerSample     `json:"server_last,omitempty"`
}

func ms(d time.Duration) float64 { return float64(d) / float64(time.Millisecond) }

func rowOf(name string, s *Series, secs float64) OpRow {
	r := OpRow{Name: name, Count: s.Total, Errors: s.Err, Codes: s.Codes(),
		P50ms: ms(s.Lat.Quantile(0.5)), P95ms: ms(s.Lat.Quantile(0.95)), P99ms: ms(s.Lat.Quantile(0.99)), Maxms: ms(s.Lat.Max()), Meanms: ms(s.Lat.Mean())}
	if s.Total > 0 {
		r.ErrorRate = float64(s.Err) / float64(s.Total)
	}
	if secs > 0 {
		r.RPS = float64(s.Total) / secs
	}
	return r
}

func isHTTPOp(n string) bool {
	switch n {
	case "bootstrap", "list", "search", "get", "upsert", "profile_get", "profile_write", "admin_metrics", "analytics":
		return true
	}
	return false
}

// BuildReport turns the metrics into the report. samples may be empty (non-local runs have no server gauges).
func BuildReport(sc *Scenario, m *Metrics, started time.Time, elapsed time.Duration, samples []ServerSample, local bool) *Report {
	secs := elapsed.Seconds()
	rep := &Report{Scenario: sc, Target: sc.Target, Local: local, Started: started, Seconds: secs, Distinct: m.Distinct(), Counters: m.Counters()}
	var tot Series
	for _, n := range m.Names() {
		s := m.Merged(n)
		if s == nil {
			continue
		}
		rep.Ops = append(rep.Ops, rowOf(n, s, secs))
		if isHTTPOp(n) {
			tot.Lat.Merge(&s.Lat)
			tot.Total += s.Total
			tot.Err += s.Err
			for c, k := range s.Codes() {
				tot.addCode(c, k)
			}
		}
	}
	rep.Totals = rowOf("http_total", &tot, secs)
	var start time.Duration
	for i, p := range sc.Phases {
		d := time.Duration(p.Duration)
		pr := PhaseReport{Name: p.Name, Seconds: d.Seconds(), RateFrom: p.RateFrom, RateTo: p.RateTo}
		for _, n := range m.Names() {
			if s := m.Phase(i, n); s != nil {
				pr.Ops = append(pr.Ops, rowOf(n, s, d.Seconds()))
			}
		}
		end := start + d
		if i == len(sc.Phases)-1 {
			end = elapsed + time.Hour // the last phase also collects the drain
		}
		var sp ServerPhase
		var cpuSum float64
		for _, s := range samples {
			if s.At < start || s.At >= end {
				continue
			}
			sp.Samples++
			cpuSum += s.CPUPct
			sp.CPUMaxPct = maxf(sp.CPUMaxPct, s.CPUPct)
			sp.LoopP99Max = maxf(sp.LoopP99Max, s.LoopMs.P99)
			sp.LoopMaxMs = maxf(sp.LoopMaxMs, s.LoopMs.Max)
			if s.RSSMB > sp.RSSMaxMB {
				sp.RSSMaxMB = s.RSSMB
			}
			if s.WS.Open > sp.WSOpenMax {
				sp.WSOpenMax = s.WS.Open
			}
		}
		if sp.Samples > 0 {
			sp.CPUMeanPct = cpuSum / float64(sp.Samples)
			pr.Server = &sp
		}
		rep.Phases = append(rep.Phases, pr)
		start += d
	}
	if len(samples) > 0 {
		last := samples[len(samples)-1]
		rep.ServerLast = &last
	}
	rep.Findings = findings(rep)
	return rep
}

func maxf(a, b float64) float64 {
	if b > a {
		return b
	}
	return a
}

// findings states, from the numbers, where the run saturated. It never claims a cause the numbers do not show.
func findings(r *Report) []string {
	var f []string
	c := r.Counters
	if v := c["dropped_by_generator_at_max_inflight"]; v > 0 {
		f = append(f, fmt.Sprintf("GENERATOR LIMIT: %d journeys were dropped at max_inflight=%d. Raise it or lower the rate before reading the latencies as the server's.", v, r.Scenario.MaxInflight))
	}
	for _, o := range r.Ops {
		if o.Name == "sched_lag" && o.P99ms > 100 {
			f = append(f, fmt.Sprintf("GENERATOR BEHIND SCHEDULE: arrival lag p99 %.0f ms (max %.0f ms). The offered load was lower or later than planned.", o.P99ms, o.Maxms))
		}
		if o.Name == "mic_tick_lag" && o.P99ms > 40 {
			f = append(f, fmt.Sprintf("GENERATOR: voice microphone tick lag p99 %.0f ms (max %.0f ms): the generator could not keep 20 ms frames on time, so voice latencies are not clean.", o.P99ms, o.Maxms))
		}
	}
	if c["net_fd_limit"]+c["net_ports"] > 0 {
		f = append(f, "GENERATOR/OS LIMIT: file descriptors or ephemeral ports ran out.")
	}
	for _, p := range r.Phases {
		if p.Server == nil {
			continue
		}
		if p.Server.CPUMeanPct >= 85 {
			f = append(f, fmt.Sprintf("SERVER SATURATED in %q: the Node process averaged %.0f%% of one core (max %.0f%%), event-loop delay p99 up to %.0f ms. The single thread (every library call is serialized on one Library, like one Durable Object) is the limit.", p.Name, p.Server.CPUMeanPct, p.Server.CPUMaxPct, p.Server.LoopP99Max))
		} else if p.Server.LoopP99Max >= 100 {
			f = append(f, fmt.Sprintf("SERVER STALLS in %q: event-loop delay p99 reached %.0f ms (max %.0f ms) at %.0f%% mean CPU.", p.Name, p.Server.LoopP99Max, p.Server.LoopMaxMs, p.Server.CPUMeanPct))
		}
	}
	if len(f) == 0 {
		f = append(f, "No saturation signal in this run: no generator drops or lag, and the server stayed under 85% of a core with event-loop delay p99 under 100 ms.")
	}
	return f
}

func fmtMs(v float64) string {
	switch {
	case v >= 1000:
		return fmt.Sprintf("%.2f s", v/1000)
	case v >= 10:
		return fmt.Sprintf("%.0f ms", v)
	}
	return fmt.Sprintf("%.1f ms", v)
}

func codesText(m map[string]uint64) string {
	if len(m) == 0 {
		return ""
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var parts []string
	for _, k := range keys {
		parts = append(parts, fmt.Sprintf("%s:%d", k, m[k]))
	}
	return strings.Join(parts, " ")
}

func opTable(b *strings.Builder, rows []OpRow) {
	b.WriteString("| op | count | per s | err % | p50 | p95 | p99 | max | status / error codes |\n|---|---:|---:|---:|---:|---:|---:|---:|---|\n")
	for _, o := range rows {
		fmt.Fprintf(b, "| %s | %d | %.1f | %.2f | %s | %s | %s | %s | %s |\n", o.Name, o.Count, o.RPS, o.ErrorRate*100, fmtMs(o.P50ms), fmtMs(o.P95ms), fmtMs(o.P99ms), fmtMs(o.Maxms), codesText(o.Codes))
	}
}

func (r *Report) Markdown() string {
	var b strings.Builder
	fmt.Fprintf(&b, "# ATLAS load run: %s\n\n", r.Scenario.Name)
	fmt.Fprintf(&b, "- Target: `%s` (%s)\n", r.Target, map[bool]string{true: "LOCAL dev server, fake AI", false: "NON-LOCAL, authorized staging or dev"}[r.Local])
	if r.GuardNote != "" {
		fmt.Fprintf(&b, "- Guard: %s\n", r.GuardNote)
	}
	fmt.Fprintf(&b, "- Virtual identities: %d configured, %d used. Wall time %.0f s. Seed %d.\n", r.Scenario.Users, r.Distinct, r.Seconds, r.Scenario.Seed)
	if r.Seed != nil {
		fmt.Fprintf(&b, "- Pre-run seed: %v stories in %v s\n", r.Seed["stories"], r.Seed["seconds"])
	}
	fmt.Fprintf(&b, "- HTTP total: %d requests, %.1f per second, %.2f%% errors, p50 %s, p95 %s, p99 %s, max %s\n\n", r.Totals.Count, r.Totals.RPS, r.Totals.ErrorRate*100, fmtMs(r.Totals.P50ms), fmtMs(r.Totals.P95ms), fmtMs(r.Totals.P99ms), fmtMs(r.Totals.Maxms))
	b.WriteString("## Findings\n\n")
	for _, f := range r.Findings {
		fmt.Fprintf(&b, "- %s\n", f)
	}
	b.WriteString("\n## Per operation (whole run)\n\n")
	var http, voice, gen []OpRow
	for _, o := range r.Ops {
		switch {
		case isHTTPOp(o.Name):
			http = append(http, o)
		case o.Name == "sched_lag" || o.Name == "mic_tick_lag":
			gen = append(gen, o)
		default:
			voice = append(voice, o)
		}
	}
	opTable(&b, http)
	if len(voice) > 0 {
		b.WriteString("\n## Voice (WebSocket)\n\nTimes: `ws_connect` dial to 101; `voice_ready` start sent to ready; `voice_first_audio` ready to the first greeting audio; `voice_turn_latency` end of the consultant's speech to the first reply audio (includes the server's end-of-turn silence wait); `voice_reply_gap` playback underruns inside one reply; `voice_bargein_detect` first loud frame of a talk-over to the server's user_speaking event; `voice_end` end sent to close.\n\n")
		opTable(&b, voice)
	}
	if len(gen) > 0 {
		b.WriteString("\n## Generator health\n\n")
		opTable(&b, gen)
	}
	b.WriteString("\n## Counters\n\n| counter | value |\n|---|---:|\n")
	keys := make([]string, 0, len(r.Counters))
	for k := range r.Counters {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		fmt.Fprintf(&b, "| %s | %d |\n", k, r.Counters[k])
	}
	b.WriteString("\n## Phases\n\n")
	for _, p := range r.Phases {
		fmt.Fprintf(&b, "### %s (%.0f s, arrival rate %.1f to %.1f journeys/s)\n\n", p.Name, p.Seconds, p.RateFrom, p.RateTo)
		if p.Server != nil {
			fmt.Fprintf(&b, "Server: CPU mean %.0f%% (max %.0f%%), event-loop delay p99 max %s (max %s), RSS max %d MB, open sockets max %d (%d samples)\n\n", p.Server.CPUMeanPct, p.Server.CPUMaxPct, fmtMs(p.Server.LoopP99Max), fmtMs(p.Server.LoopMaxMs), p.Server.RSSMaxMB, p.Server.WSOpenMax, p.Server.Samples)
		}
		var rows []OpRow
		for _, o := range p.Ops {
			if isHTTPOp(o.Name) || strings.HasPrefix(o.Name, "voice_turn") || o.Name == "ws_connect" || o.Name == "voice_ready" || o.Name == "sched_lag" {
				rows = append(rows, o)
			}
		}
		opTable(&b, rows)
		b.WriteString("\n")
	}
	if r.ServerLast != nil {
		fmt.Fprintf(&b, "Server at the end: RSS %d MB, heap %d MB, database %.1f MB, %d interview objects.\n", r.ServerLast.RSSMB, r.ServerLast.HeapMB, r.ServerLast.DBMB, r.ServerLast.Interviews)
	}
	if r.Local {
		b.WriteString("\nThis is a LOCAL number (one Node process, one SQLite file, fake AI, loopback). It is not the Cloudflare number: it shows the per-request cost and the single-store serialization ceiling only.\n")
	}
	return b.String()
}
