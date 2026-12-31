#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
output=${1:-"$scripts/../modules/council-host/android/build/generated/councilCodex/jniLibs"}
read -r version sha url < "$scripts/codex.lock"
name=${url##*/}
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

# COUNCIL_CODEX_ARCHIVE_DIR can supply the pinned archive by its original basename.
if [[ -n ${COUNCIL_CODEX_ARCHIVE_DIR:-} && -f "$COUNCIL_CODEX_ARCHIVE_DIR/$name" ]]; then
  cp -- "$COUNCIL_CODEX_ARCHIVE_DIR/$name" "$work/$name"
else
  curl --fail --silent --show-error --location --retry 2 --connect-timeout 10 \
    "$url" -o "$work/$name"
fi
(cd "$work" && printf '%s  %s\n' "$sha" "$name" | sha256sum --check)

binary="$work/codex"
tar -xOzf "$work/$name" codex-aarch64-unknown-linux-musl > "$binary"
header=$(readelf -hW "$binary")
[[ "$header" == *AArch64* ]]
program_headers=$(readelf -lW "$binary")
if [[ "$program_headers" == *' INTERP '* ]]; then
  printf 'Codex %s requires an ELF interpreter\n' "$version" >&2
  exit 1
fi
mapfile -t alignments < <(awk '$1 == "LOAD" { print $NF }' <<< "$program_headers")
(( ${#alignments[@]} > 0 ))
for alignment in "${alignments[@]}"; do
  printf 'Codex %s PT_LOAD Align %s (%d bytes)\n' "$version" "$alignment" "$alignment"
  if (( alignment < 16384 )); then
    printf 'Codex requires PT_LOAD alignment of at least 16384 bytes\n' >&2
    exit 1
  fi
done

mkdir -p "$output/arm64-v8a"
install -m 755 "$binary" "$output/arm64-v8a/libcouncil_codex.so"
sha256sum "$output/arm64-v8a/libcouncil_codex.so"

# Also pin the model catalog for the same release. The bundled catalog in
# Codex 0.173 forces code_mode_only, which needs a code-mode host executable
# the Android bundle cannot ship; the fetch transforms the pinned upstream
# catalog (tool_mode stripped) and the facade passes it to every Codex run
# through model_catalog_json. See codex-catalog.mjs.
catalog_output=${2:-"$scripts/../modules/council-host/android/src/main/assets/council-facade/codex-models.json"}
read -r catalog_version catalog_sha catalog_url < "$scripts/codex-catalog.lock"
if [[ $catalog_version != "$version" ]]; then
  printf 'Codex catalog version %s does not match Codex version %s\n' "$catalog_version" "$version" >&2
  exit 1
fi
catalog_name=${catalog_url##*/}
if [[ -n ${COUNCIL_CODEX_ARCHIVE_DIR:-} && -f "$COUNCIL_CODEX_ARCHIVE_DIR/$catalog_name" ]]; then
  cp -- "$COUNCIL_CODEX_ARCHIVE_DIR/$catalog_name" "$work/$catalog_name"
else
  curl --fail --silent --show-error --location --retry 2 --connect-timeout 10 \
    "$catalog_url" -o "$work/$catalog_name"
fi
(cd "$work" && printf '%s  %s\n' "$catalog_sha" "$catalog_name" | sha256sum --check)

mkdir -p "$(dirname -- "$catalog_output")"
node "$scripts/codex-catalog.mjs" "$work/$catalog_name" "$catalog_output"
sha256sum "$catalog_output"
