package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"sync"
	"time"
)

// ServerSample is one reading of the local dev server's own gauges (dev/local-server.mjs, GET /__loadgen/stats). It is what lets a
// report say whether the server's single thread or the generator was the limit: event-loop delay and CPU of the server process.
type ServerSample struct {
	At     time.Duration `json:"at_ms_since_start"`
	CPUPct float64       `json:"cpuPct"`
	LoopMs struct {
		P50 float64 `json:"p50"`
		P99 float64 `json:"p99"`
		Max float64 `json:"max"`
	} `json:"loopMs"`
	RSSMB  int     `json:"rssMB"`
	HeapMB int     `json:"heapMB"`
	DBMB   float64 `json:"dbMB"`
	WS     struct {
		Open   int `json:"open"`
		Opened int `json:"opened"`
	} `json:"ws"`
	Interviews int `json:"interviewObjects"`
}

type StatsPoller struct {
	mu      sync.Mutex
	Samples []ServerSample
	Err     string
}

func (p *StatsPoller) Run(ctx context.Context, origin string, start time.Time) {
	c := &http.Client{Timeout: 5 * time.Second}
	t := time.NewTicker(time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		resp, err := c.Get(origin + "/__loadgen/stats?reset=1")
		if err != nil {
			p.mu.Lock()
			p.Err = err.Error()
			p.mu.Unlock()
			continue
		}
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		resp.Body.Close()
		var s ServerSample
		if json.Unmarshal(b, &s) == nil {
			s.At = time.Since(start)
			p.mu.Lock()
			p.Samples = append(p.Samples, s)
			p.mu.Unlock()
		}
	}
}

func (p *StatsPoller) Snapshot() []ServerSample {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]ServerSample(nil), p.Samples...)
}
