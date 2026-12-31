#!/usr/bin/env bash
set -euo pipefail

scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
jni_output=${1:?jniLibs output directory}
asset_output=${2:?assets output directory}
base=${COUNCIL_TERMUX_BASE:-https://packages.termux.org/apt/termux-main}
# Termux is a rolling repository: its pool keeps one version per package, so a
# pinned .deb starts returning 404 the moment upstream rolls forward. The
# snapshot release holds a hash-verified copy of every pinned .deb and is the
# primary origin; the mirrors are only a fallback for pins not in it yet.
snapshot_repo=${COUNCIL_SNAPSHOT_REPO:-RYOITABASHI/matane}
snapshot_tag=${COUNCIL_TERMUX_SNAPSHOT_TAG:-termux-deb-snapshot-20261213}
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/tree" "$work/libs" "$work/assets/council-python"

while read -r sha path; do
  name=${path##*/}
  if [[ -n ${COUNCIL_TERMUX_DEB_DIR:-} && -f "$COUNCIL_TERMUX_DEB_DIR/$name" ]]; then
    cp -- "$COUNCIL_TERMUX_DEB_DIR/$name" "$work/$name"
  else
    # Release assets are flat and cannot hold the pool path, so the snapshot
    # keys them by the original basename with an epoch's colon turned into an
    # underscore: a colon needs escaping in a URL and cannot be a filename at
    # all on Windows. publish-termux-snapshot.sh applies the same rule.
    asset=${name//:/_}
    fetched=
    # The snapshot release belongs to a private repository, so its assets need
    # the same credentials the workflow's upload steps use and gh is what
    # resolves them. COUNCIL_TERMUX_SNAPSHOT_BASE serves a plain HTTP copy
    # instead, for a runner that cannot authenticate.
    if [[ -n ${COUNCIL_TERMUX_SNAPSHOT_BASE:-} ]] &&
      curl --fail --silent --location --retry 2 --connect-timeout 10 \
        "$COUNCIL_TERMUX_SNAPSHOT_BASE/$asset" -o "$work/$name"; then
      fetched=$COUNCIL_TERMUX_SNAPSHOT_BASE/$asset
    elif command -v gh >/dev/null 2>&1 && gh release download "$snapshot_tag" \
      --repo "$snapshot_repo" --pattern "$asset" --output "$work/$name" \
      --clobber >/dev/null 2>&1; then
      fetched=$snapshot_repo@$snapshot_tag/$asset
    else
      for origin in "$base/$path" \
        "https://termux.librehat.com/apt/termux-main/$path"; do
        if curl --fail --silent --location --retry 2 --connect-timeout 10 \
          "$origin" -o "$work/$name"; then
          fetched=$origin
          break
        fi
        printf 'origin did not serve %s: %s\n' "$name" "$origin" >&2
      done
      # Visible in the build log so a snapshot that is not reachable yet does
      # not look like it is doing its job.
      printf 'warning: %s came from the rolling mirror, not the snapshot\n' \
        "$name" >&2
    fi
    [[ -n $fetched ]] || { printf 'no origin served %s\n' "$name" >&2; exit 1; }
  fi
  (cd "$work" && printf '%s  %s\n' "$sha" "$name" | sha256sum --check)
  package="$work/package-${name%.deb}"
  node "$scripts/extract-deb.mjs" "$work/$name" "$package"
  data=$(find "$package" -maxdepth 1 -type f -name 'data.tar.*' -print -quit)
  [[ -n $data ]] || { echo "package has no data.tar.*: $name" >&2; exit 1; }
  tar -xf "$data" -C "$work/tree"
done < "$scripts/termux-python.lock"

prefix="$work/tree/data/data/com.termux/files/usr"
python_version=3.14
require_path() {
  local expected=$1 parent=$2
  [[ -e $expected ]] && return
  echo "missing expected Python package path: $expected" >&2
  echo "present under $parent:" >&2
  find "$parent" -maxdepth 2 -mindepth 1 -printf '  %P\n' 2>/dev/null | sort >&2 || true
  exit 1
}
require_path "$prefix/bin/python$python_version" "$prefix/bin"
require_path "$prefix/lib/python$python_version/lib-dynload" "$prefix/lib"
node "$scripts/bundle-python-runtime.mjs" "$prefix" "$work/libs" "$work/assets/council-python"

(cd "$prefix" && find "lib/python$python_version" -type f \
  ! -path "*/test/*" ! -path "*/tests/*" ! -path "*/idlelib/*" \
  ! -path "*/tkinter/*" ! -path "*/turtledemo/*" ! -path "*/ensurepip/*" \
  ! -path "*/lib2to3/*" ! -path "*/lib-dynload/*" ! -name '*.so' -print) \
  | (cd "$prefix" && zip -q -X "$work/assets/council-python/stdlib.zip" -@)
printf '%s\n' "python-$python_version" > "$work/assets/council-python/version.txt"

# bundle-python-runtime.mjs also copies Termux's bash (pinned in termux-python.lock) for
# Codex shell commands; the host links it as council-bin/bash next to python3.

mkdir -p "$jni_output/arm64-v8a" "$asset_output"
install -m 755 "$work/libs/"*.so "$jni_output/arm64-v8a/"
cp -R "$work/assets/council-python" "$asset_output/"
for library in "$work/libs/"*.so; do
  printf '%s %s bytes\n' "${library##*/}" "$(wc -c < "$library")"
done
