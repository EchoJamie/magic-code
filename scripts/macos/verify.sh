#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
OUTPUT="$ROOT/.artifacts/macos"
APP="${1:?请指定待验证的 App 路径，完整检查使用 bun run check:macos}"
LEAK_SNAP="$(mktemp "${TMPDIR:-/tmp}/magic-verify-leaks.XXXXXX")"
python3 -B scripts/macos/verify.py --snapshot "$LEAK_SNAP" --scope "$ROOT"
LEAK_CHECKED=false
cleanup() {
  if [[ "$LEAK_CHECKED" != true && -f "$LEAK_SNAP" ]]; then
    python3 -B scripts/macos/verify.py --check-leaks "$LEAK_SNAP" --scope "$ROOT" || true
  fi
  rm -f "$LEAK_SNAP"
}
trap cleanup EXIT
codesign --verify --deep --strict --verbose=2 "$APP"
python3 -B scripts/macos/probe.py "$APP"
LEAK_CHECKED=true
python3 -B scripts/macos/verify.py --check-leaks "$LEAK_SNAP" --scope "$ROOT"
VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$APP/Contents/Info.plist")"
BUILD="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$APP/Contents/Info.plist")"
DMG="$OUTPUT/Magic Code-$VERSION-$BUILD-arm64.dmg"
if [[ -f "$DMG" ]]; then hdiutil verify "$DMG"; fi
echo '签名、编译 Engine 与模型/工具检查完成；系统托管及 App 界面验证使用独立验证入口。'
