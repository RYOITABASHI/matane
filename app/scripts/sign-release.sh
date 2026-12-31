#!/usr/bin/env bash
# Re-signs a CI-built release APK with the matane release key, which never leaves the
# signing machine (it is not in the repo or in CI). Usage: sign-release.sh <in.apk> <out.apk>
# Env: MATANE_KEY_DIR (default ~/.matane-release, holding matane-release.jks and store.pass),
#      APKSIGNER (default: newest apksigner under $ANDROID_HOME/build-tools).
set -euo pipefail
in=$1 out=$2
key_dir=${MATANE_KEY_DIR:-$HOME/.matane-release}
# On Git Bash, apksigner (a Windows program) cannot read /c/... inside "file:" arguments.
command -v cygpath >/dev/null && key_dir=$(cygpath -m "$key_dir")
expected=E93173E98B898DCF3D676C78F6530BE25E178129BE9C1D022C28EEDB8F7530D7
if [ -z "${APKSIGNER:-}" ]; then
  APKSIGNER=$(ls -d "${ANDROID_HOME:?set ANDROID_HOME or APKSIGNER}"/build-tools/* | sort -V | tail -1)/apksigner
  [ -x "$APKSIGNER" ] || APKSIGNER=$APKSIGNER.bat
fi
cp "$in" "$out"
"$APKSIGNER" sign --ks "$key_dir/matane-release.jks" --ks-key-alias matane \
  --ks-pass "file:$key_dir/store.pass" \
  --v1-signing-enabled false --v2-signing-enabled true --v3-signing-enabled true "$out"
actual=$("$APKSIGNER" verify --print-certs "$out" | awk -F': ' '/certificate SHA-256 digest:/ { print $NF }' | tr -d ': \r' | tr '[:lower:]' '[:upper:]' | sort -u)
[ "$actual" = "$expected" ] || { echo "signer mismatch: $actual" >&2; exit 1; }
echo "signed $out with the matane release key ($expected)"
