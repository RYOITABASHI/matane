#!/usr/bin/env bash
# Runs scripts/e2e-vessel.mjs against the facade of an installed debuggable build.
# Usage: [E2E_WEB=historical|living] scripts/e2e-vessel.sh <codex> <materials-dir or -> <evidence-dir>
# Reads the running facade's port and session token from its process environment with run-as
# (same uid as the app), forwards the port over adb, and never prints the token.
set -euo pipefail
kind=$1 materials=$2 evidence=$3
pkg=${E2E_PACKAGE:-com.rebuildfactoryz.matane.dbg}
here=$(cd "$(dirname "$0")/.." && pwd)

facade_env=$(adb shell "run-as $pkg sh -c 'for d in /proc/[0-9]*; do c=\$(tr \"\\0\" \" \" < \$d/cmdline 2>/dev/null); case \"\$c\" in *start-executor*) ;; *council-facade/start.mjs*) tr \"\\0\" \"\\n\" < \$d/environ; exit 0;; esac; done 2>/dev/null'" | tr -d '\r')
port=$(printf '%s\n' "$facade_env" | sed -n 's/^COUNCIL_HTTP_PORT=//p')
token=$(printf '%s\n' "$facade_env" | sed -n 's/^COUNCIL_HTTP_TOKEN=//p')
[ -n "$port" ] && [ -n "$token" ] || { echo "facade process of $pkg is not running" >&2; exit 2; }
# A fixed local port would let a parallel run's exit trap tear down this run's forward;
# by default adb allocates a free port for each run.
if [ -n "${E2E_LOCAL_PORT:-}" ]; then
  local_port=$E2E_LOCAL_PORT
  adb forward "tcp:$local_port" "tcp:$port" >/dev/null
else
  local_port=$(adb forward tcp:0 "tcp:$port" | tr -d '\r')
fi
trap 'adb forward --remove "tcp:$local_port" >/dev/null 2>&1 || true' EXIT
echo "facade of $pkg on device port $port -> localhost:$local_port"

cd "$here"
E2E_BASE_URL="http://127.0.0.1:$local_port" E2E_TOKEN="$token" E2E_KIND="$kind" \
  E2E_MATERIALS="$materials" E2E_EVIDENCE="$evidence" \
  node --experimental-transform-types --experimental-loader ./test/loader.mjs "${E2E_SCRIPT:-scripts/e2e-vessel.mjs}"
