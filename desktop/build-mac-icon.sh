#!/usr/bin/env bash
# Release preparation only. End users install the two prebuilt resources.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
icons="$root/assets/icons/macos"
out="$(mktemp -d)"
cleanup() {
  rm -f "$out"/PUI.iconset/*.png "$out"/{Assets.car,PUI.icns,legacy.icns,icon.plist}
  rmdir "$out/PUI.iconset" "$out"
}
trap cleanup EXIT
mkdir "$out/PUI.iconset"
xcrun --sdk macosx swift "$root/desktop/MacIcon.swift" "$root/assets/icons/icon-512.png" "$out/PUI.iconset"
iconutil -c icns "$out/PUI.iconset" -o "$out/legacy.icns"
xcrun actool "$icons/PUI.icon" --compile "$out" --platform macosx --target-device mac \
  --minimum-deployment-target 15.0 --app-icon PUI --output-partial-info-plist "$out/icon.plist" \
  --output-format human-readable-text --notices --warnings
test -s "$out/Assets.car"
test "$(plutil -extract CFBundleIconName raw "$out/icon.plist")" = PUI
install -m 644 "$out/Assets.car" "$icons/Assets.car"
install -m 644 "$out/legacy.icns" "$icons/PUI.icns"
