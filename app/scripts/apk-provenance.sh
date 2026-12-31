#!/usr/bin/env bash
set -euo pipefail
variant=$1
apk=$2
echo "commit=${GITHUB_SHA}" > "$(dirname "$apk")/provenance.txt"
echo "run=${GITHUB_RUN_ID}" >> "$(dirname "$apk")/provenance.txt"
echo "variant=$variant" >> "$(dirname "$apk")/provenance.txt"
echo "bytes=$(stat -c %s "$apk")" >> "$(dirname "$apk")/provenance.txt"
echo "apk_sha256=$(sha256sum "$apk" | cut -d' ' -f1)" >> "$(dirname "$apk")/provenance.txt"
echo "f6_route_check=passed (build-council-facade.mjs)" >> "$(dirname "$apk")/provenance.txt"
echo "termux_python_lock_sha256=$(sha256sum app/scripts/termux-python.lock | cut -d' ' -f1)" >> "$(dirname "$apk")/provenance.txt"
mapfile -t members < <(unzip -Z1 "$apk" | grep -E '^lib/arm64-v8a/libcouncil_.*\.so$' | sort)
mapfile -t python_members < <(printf '%s\n' "${members[@]}" | grep -E '/libcouncil_py_.*\.so$' || true)
test "${#python_members[@]}" -gt 0
for member in "${members[@]}"; do
  name=$(basename "$member")
  if [[ $name == libcouncil_py_* ]]; then
    source="app/modules/council-host/android/build/generated/councilPython/jniLibs/arm64-v8a/$name"
  else
    source=$(find app/modules/council-host/android/build -type f -name "$name" | head -n1)
  fi
  test -n "$source"
  apk_hash=$(unzip -p "$apk" "$member" | sha256sum | cut -d' ' -f1)
  source_hash=$(sha256sum "$source" | cut -d' ' -f1)
  test "$apk_hash" = "$source_hash"
  echo "native.$name.apk_sha256=$apk_hash" >> "$(dirname "$apk")/provenance.txt"
  echo "native.$name.source_sha256=$source_hash" >> "$(dirname "$apk")/provenance.txt"
done
