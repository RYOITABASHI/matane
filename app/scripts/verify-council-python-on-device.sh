#!/usr/bin/env bash
# Run from the development machine with adb connected to the debuggable APK.
set -euo pipefail

package=com.rebuildfactoryz.matane.dbg
data=/data/user/0/$package
nuwa=${1:?usage: verify-council-python-on-device.sh /data/user/0/com.rebuildfactoryz.matane.dbg/<NUWA-root>}
native_lib=$(adb shell dumpsys package "$package" | tr -d '\r' |
  sed -nE 's/.*nativeLibraryDir=([^ ]+).*/\1/p' | head -n 1)
[[ -n $native_lib ]] || { echo "Could not find nativeLibraryDir for $package" >&2; exit 1; }

adb shell run-as "$package" sh -ceu '
  data=$1
  native_lib=$2
  nuwa=$3
  export HOME="$data/council-home"
  export TMPDIR="$data/cache"
  export PATH="$data/council-bin:/system/bin"
  export COUNCIL_PYTHON_LD_LIBRARY_PATH="$data/council-python-linker"
  export LD_LIBRARY_PATH="$COUNCIL_PYTHON_LD_LIBRARY_PATH:$data/council-facade/linker"
  export COUNCIL_HOME="$data/council-home"
  export COUNCIL_CLI_HOME="$data/council-cli"
  export COUNCIL_NATIVE_LIB_DIR="$native_lib"
  export COUNCIL_PYTHON_BIN_DIR="$data/council-bin"
  export PYTHONHOME="$data/council-python"
  export PYTHONDONTWRITEBYTECODE=1
  export PYTHONIOENCODING=utf-8
  if [ -f "$data/council-ca/ca-certificates.crt" ]; then
    export COUNCIL_CA_BUNDLE="$data/council-ca/ca-certificates.crt"
  fi
  sample="$data/python-self-check"
  mkdir -p "$sample"
  printf "tiny sample\n" > "$sample/sample.txt"
  "$data/council-bin/python3" -c "import sys, re, pathlib; print(sys.executable); print(sys.prefix); print(re.__file__); print(pathlib.__file__)"
  "$data/council-bin/python3" "$nuwa/scripts/quality_check.py" "$sample"
' sh "$data" "$native_lib" "$nuwa"
