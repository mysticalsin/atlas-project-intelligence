// loadgen: open-loop load generator for ATLAS (library HTTP API plus the voice WebSocket). Local by default.
//
//	go run . --target http://127.0.0.1:8799 --users 100000 --rate 200 --steady 60s
//
// Read README.md first. It refuses any non-local target unless --i-have-authorization is given and the host name carries a
// staging or dev word, and it never enables voice (a paid model) off a local target.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

func main() { os.Exit(run()) }

func parseMix(s string, into map[string]float64) error {
	for _, part := range strings.Split(s, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		k, v, ok := strings.Cut(part, "=")
		f, err := strconv.ParseFloat(v, 64)
		if !ok || err != nil {
			return fmt.Errorf("bad mix entry %q (want name=weight)", part)
		}
		into[strings.TrimSpace(k)] = f
	}
	return nil
}

func run() int {
	var (
		scenarioFile = flag.String("scenario", "", "JSON scenario file (overrides the flags below that it sets)")
		target       = flag.String("target", "http://127.0.0.1:8799", "base URL of the target. Local only unless --i-have-authorization")
		authorized   = flag.Bool("i-have-authorization", false, "I am authorized to load the NON-LOCAL staging or dev host named in --target")
		authEnv      = flag.String("auth-env", "", "NAME of an environment variable holding an Access JWT for a staging run (the value is never read from a flag or file)")
		users        = flag.Int("users", 100000, "virtual identities")
		rate         = flag.Float64("rate", 100, "steady arrival rate, journeys per second")
		ramp         = flag.Duration("ramp", 20*time.Second, "ramp from 0 to --rate")
		steady       = flag.Duration("steady", 60*time.Second, "steady phase at --rate")
		spike        = flag.Duration("spike", 0, "deadline-day spike phase at --spike-mult times --rate (0 = none)")
		spikeMult    = flag.Float64("spike-mult", 10, "spike multiplier")
		mixFlag      = flag.String("mix", "", "journey weights, e.g. reader=62,author=25,admin=3,voice=10")
		thinkMin     = flag.Duration("think-min", 0, "minimum think time between actions (default 300ms)")
		thinkMax     = flag.Duration("think-max", 0, "maximum think time between actions (default 2s)")
		voiceDur     = flag.Duration("voice-duration", 0, "how long each voice session talks (default 25s)")
		voiceMax     = flag.Int("voice-max", 0, "generator-side cap on live voice sessions (default 2000)")
		bargeIn      = flag.Float64("barge-in", -1, "probability the consultant talks over a reply (default 0.25)")
		maxInflight  = flag.Int("max-inflight", 0, "generator-side cap on live journeys (default 30000)")
		seedStories  = flag.Int("seed-stories", 0, "stories written before the run so reads scan real data (not measured)")
		drain        = flag.Duration("drain", 0, "wait for live journeys after the last phase (default 45s)")
		seed         = flag.Int64("seed", 0, "random seed (default 1)")
		out          = flag.String("out", "", "directory for report.md and report.json (default: print only)")
		name         = flag.String("name", "", "run name")
		serverStats  = flag.Bool("server-stats", true, "poll the local dev server's /__loadgen/stats (local targets only)")
		planOnly     = flag.Bool("plan", false, "print the guard verdict and the scenario, send nothing")
	)
	flag.Parse()

	sc := DefaultScenario()
	if *scenarioFile != "" {
		f, err := os.Open(*scenarioFile)
		if err != nil {
			fmt.Fprintln(os.Stderr, "scenario:", err)
			return 2
		}
		sc, err = ParseScenario(f)
		f.Close()
		if err != nil {
			fmt.Fprintln(os.Stderr, "scenario:", err)
			return 2
		}
		if !flagSet("target") {
			*target = sc.Target
		}
	} else {
		sc.Users = *users
		sc.Phases = BuildPhases(*rate, *ramp, *steady, *spike, *spikeMult)
	}
	if *mixFlag != "" {
		sc.Mix = map[string]float64{}
		if err := parseMix(*mixFlag, sc.Mix); err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 2
		}
	}
	if *thinkMin > 0 {
		sc.ThinkMin = Duration(*thinkMin)
	}
	if *thinkMax > 0 {
		sc.ThinkMax = Duration(*thinkMax)
	}
	if *voiceDur > 0 {
		sc.Voice.Duration = Duration(*voiceDur)
	}
	if *voiceMax > 0 {
		sc.Voice.MaxConcurrent = *voiceMax
	}
	if *bargeIn >= 0 {
		sc.Voice.BargeInProb = *bargeIn
	}
	if *maxInflight > 0 {
		sc.MaxInflight = *maxInflight
	}
	if *seedStories > 0 {
		sc.SeedStories = *seedStories
	}
	if *drain > 0 {
		sc.Drain = Duration(*drain)
	}
	if *seed != 0 {
		sc.Seed = *seed
	}
	if *name != "" {
		sc.Name = *name
	}
	sc.Target = *target
	sc.normalize()

	// The guard runs before anything else, and before the scenario is even validated.
	dec := CheckTarget(*target, *authorized)
	if !dec.Allowed {
		fmt.Fprintf(os.Stderr, "REFUSED: %s\n", dec.Reason)
		return 3
	}
	if err := sc.Validate(); err != nil {
		fmt.Fprintln(os.Stderr, "scenario:", err)
		return 2
	}
	guardNote := "local target accepted"
	if !dec.Local {
		guardNote = dec.Reason
		if sc.Mix["voice"] > 0 {
			fmt.Fprintln(os.Stderr, "NOTE: voice sessions are disabled on a non-local target: staging runs the real Workers AI (a paid model).")
		}
		sc.DisableVoice()
		for _, p := range sc.Phases {
			if p.RateFrom > 50 || p.RateTo > 50 {
				fmt.Fprintf(os.Stderr, "REFUSED: phase %q asks for %.0f journeys/s. A staging run is capped at 50 journeys/s; raise the cap only by editing this tool, with Tony's approval.\n", p.Name, maxf(p.RateFrom, p.RateTo))
				return 3
			}
		}
		if sc.SeedStories > 200 {
			fmt.Fprintln(os.Stderr, "REFUSED: seeding more than 200 stories on a non-local target.")
			return 3
		}
	}
	token, err := tokenFromEnv(*authEnv)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 2
	}
	if !dec.Local && token == "" {
		fmt.Fprintln(os.Stderr, "REFUSED: a staging run needs --auth-env NAME naming an environment variable that holds an Access token.")
		return 3
	}
	u, _ := url.Parse(*target)
	if *planOnly {
		b, _ := json.MarshalIndent(sc, "", "  ")
		fmt.Printf("guard: allowed=%v local=%v host=%s\n%s\n", dec.Allowed, dec.Local, dec.Host, b)
		return 0
	}

	names := make([]string, len(sc.Phases))
	for i, p := range sc.Phases {
		names[i] = p.Name
	}
	m := NewMetrics(names, sc.Users)
	r := NewRunner(sc, u, dec.Local, token, m)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()

	rep := &Report{}
	if sc.SeedStories > 0 {
		fmt.Fprintf(os.Stderr, "seeding %d stories...\n", sc.SeedStories)
		d, n := r.Seed(ctx, sc.SeedStories)
		rep.Seed = map[string]any{"stories": n, "seconds": fmt.Sprintf("%.1f", d.Seconds())}
		fmt.Fprintf(os.Stderr, "seeded %d stories in %.1fs (%.0f/s)\n", n, d.Seconds(), float64(n)/d.Seconds())
	}

	poller := &StatsPoller{}
	pctx, pcancel := context.WithCancel(ctx)
	started := time.Now()
	if dec.Local && *serverStats {
		go poller.Run(pctx, r.origin, started)
	}
	fmt.Fprintf(os.Stderr, "running %q against %s: %d users, %d phases, %.0fs of arrivals\n", sc.Name, *target, sc.Users, len(sc.Phases), sc.Total().Seconds())
	prog := time.NewTicker(10 * time.Second)
	go func() {
		for {
			select {
			case <-pctx.Done():
				return
			case <-prog.C:
				c := m.Counters()
				fmt.Fprintf(os.Stderr, "  t=%3.0fs journeys=%d dropped=%d voice_started=%d\n", time.Since(started).Seconds(), c["journeys_started"], c["dropped_by_generator_at_max_inflight"], c["voice_started"])
			}
		}
	}()
	r.Run(ctx)
	elapsed := time.Since(started)
	prog.Stop()
	time.Sleep(1200 * time.Millisecond) // one last server sample
	pcancel()

	built := BuildReport(sc, m, started, elapsed, poller.Snapshot(), dec.Local)
	built.Seed, built.GuardNote = rep.Seed, guardNote
	if poller.Err != "" && len(poller.Samples) == 0 {
		built.ServerErr = poller.Err
	}
	md := built.Markdown()
	fmt.Println(md)
	if *out != "" {
		if err := os.MkdirAll(*out, 0o755); err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
		b, _ := json.MarshalIndent(built, "", "  ")
		_ = os.WriteFile(filepath.Join(*out, "report.json"), b, 0o644)
		_ = os.WriteFile(filepath.Join(*out, "report.md"), []byte(md), 0o644)
		fmt.Fprintln(os.Stderr, "wrote", filepath.Join(*out, "report.md"), "and report.json")
	}
	return 0
}

func flagSet(name string) bool {
	set := false
	flag.Visit(func(f *flag.Flag) {
		if f.Name == name {
			set = true
		}
	})
	return set
}
