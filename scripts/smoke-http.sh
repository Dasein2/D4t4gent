#!/usr/bin/env bash
# Portable HTTP smoke test for the source or compiled service.
#
#   npm run smoke                 # source (tsx)
#   bash scripts/smoke-http.sh dist
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

NODE_BIN="${NODE_BIN:-node}"
CURL_BIN="${CURL:-curl}"
PORT="${DATA_AGENT_PORT:-8799}"
BASE="${DATA_AGENT_BASE:-http://127.0.0.1:${PORT}}"
TMP="$ROOT/.tmp/smoke-http-${BASHPID}"
mkdir -p "$TMP/data"
: > "$TMP/empty.env"

native_path() {
  if command -v cygpath >/dev/null 2>&1; then cygpath -aw "$1"; else printf '%s' "$1"; fi
}

APP_PID=""
cleanup() {
  if [[ -n "$APP_PID" ]]; then
    kill "$APP_PID" 2>/dev/null || true
    wait "$APP_PID" 2>/dev/null || true
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [[ "${1:-src}" == "dist" ]]; then
  [[ -f dist/server.js ]] || { echo "dist/server.js not found; run npm run build first" >&2; exit 1; }
  SERVER_ARGS=(dist/server.js)
else
  SERVER_ARGS=(node_modules/tsx/dist/cli.mjs src/server.ts)
fi

# Isolate this check from the developer's .env, credentials, model configuration and data directory.
DATA_AGENT_ENV_FILE="$(native_path "$TMP/empty.env")" \
DATA_AGENT_DATA_DIR="$(native_path "$TMP/data")" \
DATA_AGENT_HOST=127.0.0.1 \
DATA_AGENT_PORT="$PORT" \
DATA_AGENT_REQUIRE_AUTH=0 \
DATA_AGENT_API_TOKEN= \
DATA_AGENT_PI_IMPORT=0 \
"$NODE_BIN" "${SERVER_ARGS[@]}" > "$TMP/server.log" 2>&1 &
APP_PID=$!

fail() {
  echo "FAIL: $*" >&2
  if [[ -f "$TMP/server.log" ]]; then echo '--- server log ---' >&2; cat "$TMP/server.log" >&2; fi
  exit 1
}

request() {
  local label="$1" expected="$2" timeout_s="$3"; shift 3
  local body="$TMP/${label//[^a-zA-Z0-9_-]/_}.body" status
  if ! status=$("$CURL_BIN" -sS --max-time "$timeout_s" -o "$body" -w '%{http_code}' "$@"); then
    cat "$body" 2>/dev/null || true
    fail "$label: curl request failed"
  fi
  [[ "$status" == "$expected" ]] || { cat "$body"; fail "$label: expected HTTP $expected, got $status"; }
  printf '%-40s HTTP %s\n' "$label" "$status"
  head -c 240 "$body" 2>/dev/null || true
  printf '\n'
}

# Wait for startup instead of sleeping a fixed interval; also fail promptly if Node exits.
ready=0
for _ in $(seq 1 60); do
  if ! kill -0 "$APP_PID" 2>/dev/null; then fail "server exited during startup"; fi
  if "$CURL_BIN" -fsS --max-time 1 "$BASE/healthz" -o "$TMP/health.body" 2>/dev/null; then ready=1; break; fi
  sleep 1
done
[[ "$ready" == 1 ]] || fail "server did not become healthy at $BASE/healthz"

request 'health' 200 5 "$BASE/healthz"
grep -q '"ok":true' "$TMP/health.body" || fail 'health response is not ok'
request 'capabilities' 200 5 "$BASE/v1/capabilities"
grep -q '"tool_names"' "$TMP/capabilities.body" || fail 'capabilities response has no tool catalogue'
request 'empty session body' 400 10 -X POST -H 'content-type: application/json' -d '{}' "$BASE/v1/sessions"
request 'unreachable database connection' 422 25 -X POST -H 'content-type: application/json' \
  -d '{"connection":{"engine":"postgres","host":"127.0.0.1","port":5999,"database":"x","user":"y","password":"z"}}' \
  "$BASE/v1/connections/test"
request 'console html' 200 5 "$BASE/"
grep -qi '<!doctype html' "$TMP/console_html.body" || fail 'console response is not HTML'
request 'unknown result' 404 5 "$BASE/v1/results/res_doesnotexist1"
request 'unknown result csv' 404 5 "$BASE/v1/results/res_doesnotexist1/data.csv"
request 'unknown artifact' 404 5 "$BASE/v1/artifacts/art_doesnotexist1"
request 'unknown artifact csv' 404 5 "$BASE/v1/artifacts/art_doesnotexist1/data.csv"
request 'unknown task events' 404 5 "$BASE/v1/tasks/task_nope/events"
request 'unknown route' 404 5 "$BASE/v1/nope"

status=$("$CURL_BIN" -sS --max-time 10 -o "$TMP/echarts.min.js" -w '%{http_code}' "$BASE/vendor/echarts.min.js") || fail 'vendored ECharts request failed'
[[ "$status" == 200 ]] || fail "vendored ECharts: expected HTTP 200, got $status"
size=$(wc -c < "$TMP/echarts.min.js" | tr -d '[:space:]')
(( size > 500000 )) || fail "vendored ECharts unexpectedly small ($size bytes)"
printf '%-40s HTTP %s, %s bytes\n' 'vendored ECharts' "$status" "$size"

echo '=== server log ==='
cat "$TMP/server.log"
echo 'HTTP smoke test passed.'
