#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
DEVICES="$(xcrun simctl list devices available --json | python3 -c '
import json, sys
devices = json.load(sys.stdin)["devices"]
runtimes = [r for r in devices if ".iOS-" in r]
runtimes.sort(key=lambda r: tuple(map(int, r.split("-")[1:])), reverse=True)
for family in ("iPhone", "iPad"):
    device = next((d for r in runtimes for d in devices[r] if d["deviceTypeIdentifier"].startswith("com.apple.CoreSimulator.SimDeviceType." + family)), None)
    if not device:
        sys.exit("请在 Xcode 中添加可用的 " + family + " 模拟器")
    print(device["udid"])
')"
for device in $DEVICES; do
  xcodebuild -project apps/apple/MagicMobile.xcodeproj -scheme MagicMobile -configuration Debug \
    -derivedDataPath "$ROOT/.artifacts/ios/DerivedData" -disableAutomaticPackageResolution \
    -destination "platform=iOS Simulator,id=$device" -parallel-testing-enabled NO test
done
