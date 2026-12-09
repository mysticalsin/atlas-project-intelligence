#!/bin/bash
# Start the local dev target (dev/local-server.mjs, fake AI, loopback, file-backed SQLite), run the load generator against it,
# stop the server, and print where the report went. Everything after the script name is passed to loadgen.
#
#   tools/loadgen/run-local.sh --users 1000 --rate 50 --ramp 10s --steady 60s --out "$TMPDIR/atlas-smoke"
#
# Env: PORT (default 8801), NODE_ARGS (extra node flags, e.g. "--cpu-prof --cpu-prof-dir=$TMPDIR/prof"),
#      SERVER_ARGS (extra args for dev/local-server.mjs, e.g. "--tenant <uuid> --tenants 4": tenant-enforced mode, the production library path),
#      SERVER_HEAP_MB (default 4096), LOADGEN (path to a built binary; default builds one in $TMPDIR).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PORT="${PORT:-8801}"
TMP="${TMPDIR:-/tmp}"
BIN="${LOADGEN:-$TMP/atlas-loadgen-bin}"
export GOCACHE="${GOCACHE:-$TMP/atlas-gocache}" # a sandbox may not allow the default build cache
if [ -z "${LOADGEN:-}" ]; then (cd "$ROOT/tools/loadgen" && go build -o "$BIN" .); fi
ulimit -n 65535 2>/dev/null || true
DB="$TMP/atlas-loadgen-run-$$.sqlite"
cd "$ROOT/deploy/cloudflare-edge"
# shellcheck disable=SC2086
node --no-warnings --max-old-space-size="${SERVER_HEAP_MB:-4096}" ${NODE_ARGS:-} dev/local-server.mjs --port "$PORT" ${SERVER_ARGS:-} --db "$DB" --keep-db > "$TMP/atlas-loadgen-server-$$.log" 2>&1 &
SERVER=$!
stop() { curl -s -m 3 -X POST "http://127.0.0.1:$PORT/__loadgen/exit" >/dev/null 2>&1 || kill "$SERVER" 2>/dev/null || true; wait "$SERVER" 2>/dev/null || true; rm -f "$DB" "$DB-wal" "$DB-shm"; }
trap stop EXIT
for _ in $(seq 1 50); do curl -s -m 1 "http://127.0.0.1:$PORT/__loadgen/stats" >/dev/null 2>&1 && break; sleep 0.2; done
"$BIN" --target "http://127.0.0.1:$PORT" "$@"
