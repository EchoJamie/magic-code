#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
source "$ROOT/scripts/apple/version.sh"
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
OUTPUT="$ROOT/.artifacts/ios"
CONFIGURATION="${MAGIC_CONFIGURATION:-Release}"
DEVICE="${MAGIC_IOS_DEVICE:-}"
INSTALL=false
PERSONAL=false
IPA=""
for option in "$@"; do
  case "$option" in
    --install) INSTALL=true ;;
    --personal) PERSONAL=true ;;
    *.ipa) IPA="$option" ;;
    *) echo "用法：$0 [--personal] [--install [已有.ipa]]" >&2; exit 1 ;;
  esac
done

if [[ "$INSTALL" == true && -z "$DEVICE" ]]; then
  DEVICE="$(xcrun xcdevice list --timeout 3 | python3 -c '
import json, sys
devices = [d["identifier"] for d in json.load(sys.stdin) if d["platform"] == "com.apple.platform.iphoneos" and d["available"] and not d["simulator"]]
if len(devices) != 1:
    sys.exit("请连接一台可用的 iPhone 或 iPad，或用 MAGIC_IOS_DEVICE 指定设备 UDID")
print(devices[0])
')"
fi

mkdir -p "$OUTPUT"
TEMP="$(mktemp -d "$OUTPUT/package.XXXXXX")"
trap 'rm -rf "$TEMP"' EXIT
if [[ -n "$IPA" ]]; then
  ditto -x -k "$IPA" "$TEMP"
  APP="$TEMP/Payload/MagicMobile.app"
else
  DESTINATION="generic/platform=iOS"
  if [[ -n "$DEVICE" ]]; then DESTINATION="platform=iOS,id=$DEVICE"; fi
  IDENTITY="${MAGIC_SIGN_IDENTITY:-Apple Development: echojamieee@outlook.com (9JHY98AJMC)}"
  TEAM="$(security find-certificate -c "$IDENTITY" -p | openssl x509 -noout -subject -nameopt multiline | awk '/organizationalUnitName/ {print $NF}')"
  PROJECT="$ROOT/apps/apple/MagicMobile.xcodeproj"
  if [[ "$PERSONAL" == true ]]; then
    # 自动签名根据工程声明申请能力，个人团队只在临时工程中去掉推送权限。
    cp -R "$PROJECT" "$TEMP/"
    ln -s "$ROOT/apps/apple/"{MagicCode,MagicKit,MagicMobile,MagicMobileTests} "$TEMP/"
    PROJECT="$TEMP/MagicMobile.xcodeproj"
    sed -i '' 's@CODE_SIGN_ENTITLEMENTS = MagicMobile/Resources/MagicMobile.entitlements;@@g' "$PROJECT/project.pbxproj"
  fi
  xcodebuild -project "$PROJECT" -scheme MagicMobile -configuration "$CONFIGURATION" \
    -derivedDataPath "$OUTPUT/DerivedData" -destination "$DESTINATION" -disableAutomaticPackageResolution \
    -allowProvisioningUpdates DEVELOPMENT_TEAM="$TEAM" MARKETING_VERSION="$VERSION" CURRENT_PROJECT_VERSION="$BUILD" build
  APP="$TEMP/Payload/MagicMobile.app"
  ditto "$OUTPUT/DerivedData/Build/Products/$CONFIGURATION-iphoneos/MagicMobile.app" "$APP"
  codesign --verify --deep --strict "$APP"
  IPA="$OUTPUT/magic-mobile-$VERSION-$BUILD.ipa"
  ditto -c -k --norsrc --keepParent "$TEMP/Payload" "$TEMP/mobile.ipa"
  mv "$TEMP/mobile.ipa" "$IPA"
  printf 'IPA: %s\n' "$IPA"
fi

if [[ "$INSTALL" == true ]]; then
  xcrun devicectl device install app --device "$DEVICE" "$APP"
  xcrun devicectl device process launch --device "$DEVICE" "$(plutil -extract CFBundleIdentifier raw "$APP/Info.plist")"
fi
