#!/bin/sh
# Build and package the gh-gate app with its own Node.js, approval service and CLI.
# Never installs or launches anything. Needs Xcode and a network connection.
# Usage: sh macos/build.sh [output folder]   (default .tmp/macos-apps)
# GH_GATE_RELEASE_REPOSITORY=OWNER/NAME makes a release build, which finds updates there.
set -eu
cd "$(dirname "$0")/.."
out="${1:-.tmp/macos-apps}"
case "$out" in /*) ;; *) out="$PWD/$out" ;; esac
app="$out/gh-gate.app"
case "$(xcode-select -p 2>/dev/null)" in
  */CommandLineTools|"") echo "Building gh-gate needs Xcode: install it from the App Store, then run: sudo xcode-select -s /Applications/Xcode.app" >&2; exit 1 ;;
esac
rm -rf "$app" "$out/gh-gate.zip"
mkdir -p "$app/Contents/MacOS" "$out/swift-cache"
# SwiftUI's macros run in a plugin that cannot start inside a nono sandbox.
plugin_sandbox=""
[ -z "${NONO_CAP_FILE:-}" ] || plugin_sandbox="-disable-sandbox"
# One compiler process for the whole app: faster, and it does not start the macro plugin many times over.
# shellcheck disable=SC2086
xcrun swiftc -swift-version 5 -O -wmo $plugin_sandbox -module-cache-path "$out/swift-cache" \
  -target arm64-apple-macos26.0 macos/Core/*.swift macos/UI/*.swift macos/App/*.swift ${GH_GATE_APP_EXTRA_SOURCES:-} \
  -o "$app/Contents/MacOS/gh-gate-app" -framework AppKit -framework SwiftUI -framework ServiceManagement -framework UserNotifications
sh macos/info.sh "$app" "${GH_GATE_RELEASE_REPOSITORY:-}"
sh macos/icon.sh "$app" "$out"
sh macos/bundle.sh "$app" "$out"
/usr/bin/codesign --force --sign - "$app"
/usr/bin/plutil -lint "$app/Contents/Info.plist"
/usr/bin/codesign --verify --deep --strict "$app"
/usr/bin/ditto -c -k --norsrc --noextattr --keepParent "$app" "$out/gh-gate.zip"
printf 'App and ZIP: %s\n' "$out"
