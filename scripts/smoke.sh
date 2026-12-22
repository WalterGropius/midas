#!/usr/bin/env bash
# Does the whole thing start? Publishes the module to a throwaway local
# SpacetimeDB, runs the engine against it with no provider keys for long enough
# that the scheduler ticks once (60 s), and fails unless the engine reached
# "engine up", logged no ERROR line and shut down cleanly.
#
#   scripts/smoke.sh            # needs `spacetime` on the PATH and `npm ci` done
#   SMOKE_SEC=20 scripts/smoke.sh
set -euo pipefail
cd "$(dirname "$0")/.."

port="${SMOKE_PORT:-3188}"
secs="${SMOKE_SEC:-75}"
dir="$(mktemp -d)"
log="$dir/engine.log"
server=""
cleanup() {
  if [ -n "$server" ]; then kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true; fi
  rm -rf "$dir"
}
trap cleanup EXIT

st() { spacetime --config-path "$dir/cli.toml" "$@"; }

spacetime --config-path "$dir/cli.toml" start --data-dir "$dir/data" --listen-addr "127.0.0.1:$port" >"$dir/server.log" 2>&1 &
server=$!
for _ in $(seq 60); do curl -fsS "http://127.0.0.1:$port/v1/ping" >/dev/null 2>&1 && break; sleep 0.5; done
st publish midas --module-path spacetimedb --server "http://127.0.0.1:$port" --yes
# The engine cannot give itself a role: mint its identity first and let the
# publisher, who is the admin, grant it.
identity="$(curl -fsS -X POST "http://127.0.0.1:$port/v1/identity" | node -e '
  const { identity, token } = JSON.parse(require("fs").readFileSync(0, "utf8"));
  require("fs").writeFileSync(process.argv[1], token, { mode: 0o600 });
  console.log(identity)' "$dir/token")"
st call --server "http://127.0.0.1:$port" midas grant_operator "\"0x$identity\"" '"engine"' --yes

# An empty environment, so a key in the caller's shell can never turn the smoke
# run into a real one. Only what node and the network need is passed through.
pass=()
for v in PATH HOME NODE_USE_ENV_PROXY HTTPS_PROXY HTTP_PROXY NO_PROXY NODE_EXTRA_CA_CERTS; do
  if [ -n "${!v:-}" ]; then pass+=("$v=${!v}"); fi
done
code=0
(cd apps/engine && exec env -i "${pass[@]}" \
  MIDAS_STDB_URI="ws://127.0.0.1:$port" MIDAS_STDB_DB=midas MIDAS_STDB_TOKEN_FILE="$dir/token" MIDAS_HTTP_PORT="${SMOKE_HTTP_PORT:-8188}" \
  timeout --preserve-status -k 10 "$secs" node --import tsx src/index.ts) >"$log" 2>&1 || code=$?

cat "$log"
fail=0
grep -q '\[engine\] engine up' "$log" || { echo 'SMOKE: the engine never reached "engine up"'; fail=1; }
if grep -E '^[^ ]+ ERROR ' "$log"; then echo 'SMOKE: ERROR lines above'; fail=1; fi
[ "$code" -eq 0 ] || { echo "SMOKE: engine exited with $code"; fail=1; }
[ "$fail" -eq 0 ] && echo "SMOKE: ok (${secs}s, $(grep -cE '^[^ ]+ WARN ' "$log" || true) warnings)"
exit "$fail"
