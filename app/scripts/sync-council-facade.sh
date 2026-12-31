#!/usr/bin/env bash
set -euo pipefail

scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
if [[ $# -gt 1 ]]; then
  printf 'usage: %s [backend-dist]\n' "$0" >&2
  exit 2
fi

args=()
if [[ $# -eq 1 ]]; then
  args+=(--source-dist "$1")
fi
node "$scripts/build-council-facade.mjs" "${args[@]}"
