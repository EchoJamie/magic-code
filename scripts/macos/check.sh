#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
OUTPUT="$ROOT/.artifacts/macos"
mkdir -p "$OUTPUT"
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
swift test --package-path apps/apple/MagicKit --scratch-path "$OUTPUT/MagicKit"
# Native contract and true Process tests require the signed component payloads.
if [[ ! -x "$OUTPUT/Magic Code.app/Contents/Helpers/magic-engine" ]]; then bash scripts/macos/build.sh; fi
TEMP="$(mktemp -d "$OUTPUT/native-check.XXXXXX")"
LEAK_SNAP="$TEMP/leak-before.json"
python3 -B scripts/macos/verify.py --snapshot "$LEAK_SNAP" --scope "$ROOT"
PASSED=false
LEAK_CHECKED=false
cleanup() {
  if [[ "$PASSED" == true ]]; then
    rm -rf "$TEMP"
  else
    if [[ "$LEAK_CHECKED" != true && -f "$LEAK_SNAP" ]]; then
      python3 -B scripts/macos/verify.py --check-leaks "$LEAK_SNAP" --scope "$ROOT" || true
    fi
    printf "原生检查失败，诊断保留于 %s\n" "$TEMP"
  fi
}
trap cleanup EXIT
DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}" xcodebuild \
  -project apps/apple/MagicCode.xcodeproj -scheme MagicCode -configuration Debug \
  -derivedDataPath "$OUTPUT/DerivedData" -destination 'platform=macOS,arch=arm64' \
  -parallel-testing-enabled NO -resultBundlePath "$TEMP/NativeTests.xcresult" test CODE_SIGNING_ALLOWED=NO \
  > "$TEMP/xcode-test.log" 2>&1 || { tail -120 "$TEMP/xcode-test.log"; exit 1; }
tail -18 "$TEMP/xcode-test.log"
LEAK_CHECKED=true
python3 -B scripts/macos/verify.py --check-leaks "$LEAK_SNAP" --scope "$ROOT"
PASSED=true
