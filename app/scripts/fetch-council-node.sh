#!/usr/bin/env bash
set -euo pipefail

scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
output=${1:-"$scripts/../modules/council-host/android/build/generated/councilHost/jniLibs"}
base=${COUNCIL_TERMUX_BASE:-https://packages.termux.org/apt/termux-main}
# Termux is a rolling repository: its pool keeps one version per package, so a
# pinned .deb starts returning 404 the moment upstream rolls forward. The
# snapshot release holds a hash-verified copy of every pinned .deb and is the
# primary origin; the mirrors are only a fallback for pins not in it yet.
snapshot_repo=${COUNCIL_SNAPSHOT_REPO:-RYOITABASHI/matane}
snapshot_tag=${COUNCIL_TERMUX_SNAPSHOT_TAG:-termux-deb-snapshot-20261213}
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/tree" "$work/libs"

# COUNCIL_TERMUX_DEB_DIR can supply cached .debs by their original basename.
# Both cached downloads and network downloads go through the same hash check.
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
  dpkg-deb --extract "$work/$name" "$work/tree"
done < "$scripts/termux-node.lock"

prefix="$work/tree/data/data/com.termux/files/usr"
install -m 755 "$prefix/bin/node" "$work/libs/libcouncil_node.so"
# Android's APK extractor expects lib*.so. The service supplies the original
# linker names via symlinks in a directory private to the Node child.
for soname in libz.so.1 libcares.so libsqlite3.so libcrypto.so.3 libssl.so.3 \
  libicui18n.so.79 libicuuc.so.79 libicudata.so.79 libc++_shared.so; do
  install -m 755 "$prefix/lib/$soname" "$work/libs/libcouncil_${soname#lib}.so"
done

mkdir -p "$output/arm64-v8a"
install -m 755 "$work/libs/"*.so "$output/arm64-v8a/"
for library in "$work/libs/"*.so; do
  printf '%s %s bytes\n' "${library##*/}" "$(wc -c < "$library")"
done
