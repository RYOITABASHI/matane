#!/bin/sh
# hermesc launcher for Linux ARM64 build hosts.
#
# hermes-compiler (the Hermes pinned by React Native) ships hermesc only for
# linux64 (x86-64), macOS and win64, and the React Native Gradle plugin
# refuses to autodetect a command on Linux ARM64 ("OS not recognized").
# The x86-64 linux64-bin hermesc is statically linked, so it runs as-is
# under qemu-user; this wrapper keeps the compiler byte-identical to the
# pinned one, so the emitted bytecode always matches the bundled runtime.
set -e

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
hermesc="$script_dir/../node_modules/hermes-compiler/hermesc/linux64-bin/hermesc"

if [ "$(uname -m)" = "aarch64" ]; then
  if command -v qemu-x86_64-static >/dev/null 2>&1; then
    exec qemu-x86_64-static "$hermesc" "$@"
  fi
  if command -v qemu-x86_64 >/dev/null 2>&1; then
    exec qemu-x86_64 "$hermesc" "$@"
  fi
  echo "hermesc-linux-arm64: qemu-x86_64 is required on Linux ARM64 hosts" >&2
  exit 1
fi

exec "$hermesc" "$@"
