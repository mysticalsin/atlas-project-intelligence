# ATLAS load generator (ATL-81)

An open-loop load generator in Go (standard library only, no module downloads) plus a local target that needs no paid provider. It exists to prove or disprove ATLAS at 100,000 users, and to say where it stops.

Rules it enforces (CLAUDE.md work rule 5):

- The default and only unattended target is a LOCAL server (`127.0.0.1`, `::1`, `localhost`).
- A non-local target is refused unless `--i-have-authorization` is given AND the host name carries a whole-word `staging` or `dev` token (the public suffix does not count, so a production `*.workers.dev` URL is refused). Production-looking names (`prod`, `production`, `prd`, `live`), IP addresses, `http`/`ws` (not https), userinfo in the URL, and paid-provider hosts (OpenAI, ElevenLabs, Google, `api.cloudflare.com`, Anthropic) are refused with the reason printed.
- Off a local target voice sessions are disabled, because the staging voice path runs the real Workers AI (a paid model). Staging runs are also capped at 50 journeys per second and 200 seeded stories.
- Redirects are never followed, so a redirect cannot move load to another host.
- No secrets in files. A staging Access token is read from an environment variable by NAME (`--auth-env`).

## Run it locally

Needs Go 1.24+ and Node 22+ (the repo already needs Node for the edge tests). From the repo root:

```sh
# 1. unit tests of the tool
(cd tools/loadgen && go vet ./... && go test ./...)

# 2. start the local target, run, stop it again (one command)
tools/loadgen/run-local.sh --users 1000 --rate 5 --ramp 20s --steady 60s --spike 15s --spike-mult 10 \
    --seed-stories 200 --out "$TMPDIR/atlas-smoke"
```

`run-local.sh` starts `deploy/cloudflare-edge/dev/local-server.mjs` (real edge `handle()`, real `Library` on a file-backed `node:sqlite` database in `$TMPDIR`, real voice `Session` behind a WebSocket, fake AI with realistic latencies), runs the generator, and stops the server. Scenario files take absolute paths there: `--scenario $PWD/tools/loadgen/scenarios/ladder-library.json`. In a sandbox set `GOCACHE` somewhere writable (the script defaults it to `$TMPDIR`).

Or run the pieces yourself: `node deploy/cloudflare-edge/dev/local-server.mjs --port 8801`, then `cd tools/loadgen && go run . --target http://127.0.0.1:8801 ...`. `--plan` prints the guard verdict and the scenario and sends nothing.

Output: a Markdown report and `report.json` (with `--out DIR`). Per operation and per phase: count, per second, error percent, p50, p95, p99, max, status and error code tally. Voice: time to ready, time to first agent audio, turn latency, reply gaps (playback underruns), barge-in detection, stalls, dropped sessions. The report also carries generator health (arrival lag, 20 ms microphone tick lag, drops at the generator's own caps) and, for local runs, the server's gauges (CPU, event-loop delay, memory, open sockets) so a finding can say whether the generator or the server was the limit.

### Local target (`dev/local-server.mjs`): what it is and is not

- DEV ONLY. Identity comes from `x-atlas-dev-user` / `x-atlas-dev-role` headers, trusted nowhere else; the server signs a local Access token for it and then runs the real Worker `handle()`, so JWT verification, Origin and CSRF checks run for every request. Bound to `127.0.0.1`; refuses to start otherwise.
- Two modes. **Default: `local-synthetic`** (no verified tenant, blank tenant everywhere). Library then cannot take the indexed ATL-103/104 paths (they need `tenantEnforced: true` and a verified tenant id) and every list and search is the old whole-library scan, so a run measures the fallback, not the production path. **Tenant mode: `SERVER_ARGS="--tenant <uuid>"`** (optionally `--tenants N`, `LIBRARY_ROUTING=tenant`) configures the Worker env like an Entra deployment (`ATLAS_TENANT_ISOLATION` is not `local-synthetic`, `ATLAS_SYSTEM_TENANT` is set) and signs the local Access token with `sub = <tid>:<oid>`, so `handle()` derives the tenant through the real token verification (`authz.tenantOf`); a tenant header from the caller is never read. The tenant is chosen on the server from the user's email (stable hash), so the generator, the seeding and the scenarios are unchanged: seeded stories land in the user's tenant and reads hit the indexed path. `/__loadgen/stats` reports `mode` and `library: { statements, rows }` (rows the Library handed back since the last `?reset=1`): in tenant mode a list is about 50 rows at 2,000 stories, in synthetic mode about 4,000. Example: `SERVER_ARGS="--tenant 11111111-1111-4111-8111-111111111111" tools/loadgen/run-local.sh --scenario ...`.
- Every outbound `fetch` except the local key directory is refused and the Workers AI binding throws: nothing can reach a paid provider.
- One `Library` (one SQLite file) like the one LibraryStore Durable Object, so every library call is serialized on one thread, plus one Interview object (with the real `SessionSlot`) per person.
- It is a Node process, not the Cloudflare runtime. A local number is a per-request cost and a single-store serialization ceiling, not the Cloudflare number. `wrangler dev` was not used: it needs a Cloudflare login for several bindings and would run the real AI bindings unless every one were stubbed.
- The WebSocket server is a small RFC 6455 implementation inside the dev server (no `ws` package is installed in this repo).

## Scenario model

Flags or JSON (`--scenario`; unknown fields are an error). Key fields:

| field | meaning |
|---|---|
| `users` | virtual identities (default 100000). Arrivals walk a full-cycle permutation, so N arrivals touch N distinct users; the report says how many were used. |
| `phases` | `name`, `duration`, `rate` (or `rate_from`/`rate_to`): journeys per second, Poisson arrivals, linear ramps. `--ramp/--steady/--spike/--spike-mult` build ramp, steady and a deadline-day spike (default x10). |
| `mix` | journey weights: `reader` (list, search, get), `author` (list, upsert story, get, profile read, profile consent write, upsert, search), `admin` (admin metrics and analytics views), `voice` (WebSocket interview). |
| `op_mix` | reader action weights. |
| `think_min`, `think_max`, `actions_min/max` | think time and actions per reader journey. |
| `voice` | `duration`, `barge_in_prob`, `max_concurrent`, `speak_min/max`, `stall_after`, `no_reply_after`. |
| `max_inflight`, `timeout`, `drain` | generator-side limits. Arrivals dropped at `max_inflight` are counted and reported as a generator limit. |
| `seed_stories` | stories written before the run so reads scan real data (not measured, its rate is reported). |

Every journey starts with `GET /api/bootstrap` (the CSRF token, as the page does). Writes carry `X-Atlas-CSRF` and `Origin`. Voice: `GET /api/voice` upgrade, `start` message with consent, 24 kHz PCM16 mono in 20 ms frames (960 bytes) at real time (a synthetic tone when the consultant speaks, silence otherwise), `playback` acknowledgements computed from a simulated play-out buffer, talk-over (barge-in) with the configured probability, then `end`.

Open loop: arrivals fire on schedule whether or not earlier journeys have finished, so a slow server does not slow the offered load. Latency is measured from the request send to the last body byte. `sched_lag` (arrival later than planned) and `mic_tick_lag` expose generator trouble.

## How Tony authorizes a staging run

Nothing here ever runs against staging by itself. To authorize one:

1. Pick a host that is clearly staging or dev, with https, for example `https://atlas-staging.<yourdomain>`. A bare production URL, a `*.workers.dev` production Worker, or an IP is refused.
2. Obtain a short-lived Access token for a test identity yourself and export it under a name of your choice (`export ATLAS_STAGING_TOKEN=...`). It is read by name; it is never printed or written to a report. One token means one identity, so a staging run measures a single user's traffic pattern, not 100,000 identities. Many identities on staging need a token minted per identity, which is Tony's decision and is not built.
3. Run with both flags:
   `go run . --target https://atlas-staging.example.com --i-have-authorization --auth-env ATLAS_STAGING_TOKEN --users 100 --rate 5 --steady 60s --ramp 10s`
4. The tool prints why it accepted, disables voice, and caps the rate. Raising those caps means editing `main.go` and `guard.go` with Tony's approval.

Do not point it at production. The guard is a safety net, not a substitute for judgment.

## Files

`main.go` flags and guard wiring, `guard.go` target guard, `scenario.go` model and scheduler, `runner.go` open-loop runner and HTTP journeys, `voice.go` and `ws.go` voice session and WebSocket client, `hist.go` histogram (HDR-style, about 1.6 percent resolution), `metrics.go`, `report.go`, `serverstats.go`, `run-local.sh`, `scenarios/`.
