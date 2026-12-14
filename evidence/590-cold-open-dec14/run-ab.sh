#!/bin/bash
set -euo pipefail
B="$(cd "$(dirname "$0")" && pwd)"
baseline="$(realpath "${1:?supply base checkout}")"
candidate="$(realpath "${2:?supply candidate checkout}")"
F="$(realpath -m "${3:?supply a new result directory}")"
if [[ -e "$F" ]]; then echo 'Result directory must not exist' >&2; exit 1; fi
: "${BENCH_PYTHON:?supply a Python environment with OpenDirector test dependencies}"
: "${PLAYWRIGHT_MODULE:?supply an absolute playwright-core/index.mjs path}"
: "${BROWSER_PATH:?supply the browser binary path}"
mkdir -p "$F/tmp" "$F/results"
api_port=8021; web_port=5181
export CREATION_API_URL="http://127.0.0.1:$api_port" CREATION_WEB_URL="http://127.0.0.1:$web_port"
export TMPDIR="$F/tmp" OPENDIRECTOR_API_URL="$CREATION_API_URL"
export OPENCODE_DISABLE_MODELS_FETCH=1 OPENCODE_DISABLE_AUTOUPDATE=1
flags=(--empty-models --assistant-fixture)
bench_seed="$(mktemp -d "$TMPDIR/opendirector-creation-bench.XXXXXX")"
export BENCH_FIXTURES="$F/fixtures.json"
PYTHONPATH="$baseline/packages/core/src:$baseline/apps/api/src" "$BENCH_PYTHON" "$B/seed.py" "$bench_seed" "$F" > "$F/seed.log"
function launch {
  local flavor="$1" target="$2" log="$3"
  if [[ "$flavor" == baseline ]]; then checkout="$baseline"; else checkout="$candidate"; fi
  cd "$checkout"
  export PYTHONPATH="$checkout/packages/core/src:$checkout/apps/api/src"
  "$BENCH_PYTHON" tests/browser/creation_server.py --root "$target" --port "$api_port" "${flags[@]}" >"$log-api.log" 2>&1 &
  api_pid=$!
  node node_modules/vite/bin/vite.js preview --host 127.0.0.1 --port "$web_port" --strictPort > "$log-web.log" 2>&1 &
  web_pid=$!
  for _ in {1..80}; do
    if curl --fail --silent -H 'X-OpenDirector-Request: 1' "$CREATION_API_URL/api/creation-test-health" >/dev/null &&
       curl --fail --silent "$CREATION_WEB_URL/" >/dev/null; then return; fi
    if ! kill -0 "$api_pid" "$web_pid" 2>/dev/null; then break; fi
    sleep .2
  done
  tail -40 "$log-api.log" "$log-web.log"; return 1
}
function finish {
  if [[ -n "${api_pid:-}" ]]; then
    kill "$api_pid" "$web_pid" 2>/dev/null || true
    wait "$api_pid" 2>/dev/null || true
    wait "$web_pid" 2>/dev/null || true
    unset api_pid web_pid
  fi
  if [[ -n "${working:-}" && "$working" == "$TMPDIR"/opendirector-creation-check.* ]]; then
    rm -rf -- "$working"; unset working
  fi
}
trap finish EXIT
function sample {
  local flavor="$1" moves="$2" rep="$3"
  local log="$F/results/$moves-$rep-$flavor"
  working="$(mktemp -d "$TMPDIR/opendirector-creation-check.XXXXXX")"
  cp -a --reflink=auto "$bench_seed/." "$working/"
  launch "$flavor" "$working" "$log"
  SAVE_AFTER="${SAVE_AFTER:-}" node "$B/measure.mjs" "$moves" both "$log" "$flavor"
  finish
}
for cohort in 300 600; do
  for rep in 1 2 3; do
    if (( rep==2 )); then order=(candidate baseline); else order=(baseline candidate); fi
    for label in "${order[@]}"; do
      if (( rep==1 )); then SAVE_AFTER=1 sample "$label" "$cohort" "$rep"; else sample "$label" "$cohort" "$rep"; fi
    done
  done
done

"$BENCH_PYTHON" "$B/summarize.py" "$F/results" > "$F/benchmark.json"
