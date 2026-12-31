#!/usr/bin/env bash
set -euo pipefail

# Stages every pinned Termux .deb into a release that outlives the rolling pool.
# Run this by hand whenever a lock changes, before the superseded pin drops out
# of packages.termux.org, then move the fetch scripts' snapshot_tag default to
# the new tag. Nothing uploads unless every .deb matches the SHA-256 in its lock.

scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
tag=${1:-${COUNCIL_TERMUX_SNAPSHOT_TAG:-termux-deb-snapshot-20261213}}
repo=${COUNCIL_SNAPSHOT_REPO:-RYOITABASHI/matane}
base=${COUNCIL_TERMUX_BASE:-https://packages.termux.org/apt/termux-main}
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT

for lock in termux-node.lock termux-python.lock; do
  while read -r sha path; do
    name=${path##*/}
    # Must match the asset name the fetch scripts ask for.
    asset=${name//:/_}
    # Both locks pin openssl, libsqlite and zlib at the same version, so the
    # second lock reuses the staged file but is still checked against its hash.
    if [[ ! -f "$stage/$asset" ]]; then
      for origin in "$base/$path" "https://termux.librehat.com/apt/termux-main/$path"; do
        if curl --fail --silent --location --retry 2 --connect-timeout 10 \
          "$origin" -o "$stage/$asset"; then
          break
        fi
        printf 'origin did not serve %s: %s\n' "$name" "$origin" >&2
      done
      [[ -s "$stage/$asset" ]] || { printf 'no origin served %s\n' "$name" >&2; exit 1; }
    fi
    (cd "$stage" && printf '%s  %s\n' "$sha" "$asset" | sha256sum --check)
  done < "$scripts/$lock"
done

if ! gh release view "$tag" --repo "$repo" >/dev/null 2>&1; then
  gh release create "$tag" --repo "$repo" --title "Termux .deb snapshot $tag" \
    --notes "Hash-verified copies of the .debs pinned by app/scripts/termux-*.lock. Termux's pool keeps only the current version, so these are the archival source for reproducible builds."
fi
gh release upload "$tag" --repo "$repo" --clobber "$stage"/*.deb

printf 'uploaded %s assets to %s\n' "$(ls -1 "$stage" | wc -l)" "$tag"
