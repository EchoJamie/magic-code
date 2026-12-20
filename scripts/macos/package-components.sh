#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
bash "$ROOT/scripts/check-bun-version.sh"
PROFILE="${1:-terminal}"
[[ "$PROFILE" == engine || "$PROFILE" == terminal ]] || { echo '用法：package-components.sh engine|terminal' >&2; exit 1; }
OUTPUT="$ROOT/.artifacts/macos"
VERSION="$(python3 -c 'import json; print(json.load(open("package.json"))["version"])')"
BUILD="${MAGIC_BUILD_NUMBER:-$(date +%Y%m%d%H%M)}"
mkdir -p "$OUTPUT"
TEMP="$(mktemp -d "$OUTPUT/components.XXXXXX")"
trap 'rm -rf "$TEMP"' EXIT
bun run typecheck
MAGIC_BUILD_VERSION="$VERSION" MAGIC_BUILD_NUMBER="$BUILD" bash scripts/macos/build-components.sh "$TEMP/payload" "$PROFILE"
if [[ -d "$ROOT/skills" ]]; then
  while IFS= read -r -d '' skill_dir; do
    [[ -d "$skill_dir" ]] || continue
    mkdir -p "$TEMP/payload/skills"
    cp -R -L "$skill_dir" "$TEMP/payload/skills/$(basename "$skill_dir")"
  done < <(find "$ROOT/skills" -mindepth 1 -maxdepth 1 ! -name '.*' -print0)
fi
cat > "$TEMP/payload/install.sh" <<INSTALL
#!/bin/bash
set -euo pipefail
DIR="\$(cd "\$(dirname "\$0")" && pwd)"
exec "\$DIR/magic-engine" install --profile "$PROFILE" --payload "\$DIR" "\$@"
INSTALL
chmod 755 "$TEMP/payload/install.sh"
ARCHIVE="$OUTPUT/magic-$PROFILE-$VERSION-$BUILD-arm64.tar.gz"
tar -czf "$TEMP/package.tar.gz" -C "$TEMP/payload" .
mv "$TEMP/package.tar.gz" "$ARCHIVE"
printf '%s\n' "$ARCHIVE"
