#!/bin/sh
# Sign an unpacked gh-gate.app and make the release files.
# Usage: sign.sh <app> <version> <output folder>
# Needs GH_GATE_SIGN_IDENTITY (the certificate's SHA-1) and, when it is not on the search list,
# GH_GATE_SIGN_KEYCHAIN. Runs nothing from inside the app.
set -eu
app="$1"; version="$2"; out="$3"
: "${GH_GATE_SIGN_IDENTITY:?Set the SHA-1 of the signing certificate}"
certificates="$(dirname "$0")/../signing-certificates.sha1"
grep -qx "$GH_GATE_SIGN_IDENTITY" "$certificates" || { echo "::error::Certificate $GH_GATE_SIGN_IDENTITY is not in macos/signing-certificates.sha1, so installed apps would refuse this release." >&2; exit 1; }
# The app's own list decides which later updates it accepts, so it must be the reviewed one.
cmp "$certificates" "$app/Contents/Resources/signing-certificates.sha1"
plist() { /usr/libexec/PlistBuddy -c "Print :$1" "$app/Contents/Info.plist"; }
[ "$(plist CFBundleShortVersionString)" = "$version" ] || { echo "::error::The app is not version $version." >&2; exit 1; }
[ "$(plist CFBundleIdentifier)" = com.alldeploy.gh-gate-macos ] || { echo "::error::The app has another identifier." >&2; exit 1; }
[ "$(plist GHGateReleaseRepository)" = "${GITHUB_REPOSITORY:-$(plist GHGateReleaseRepository)}" ] || { echo "::error::The app looks for updates in another repository." >&2; exit 1; }
# Node.js keeps the signature of the Node.js Foundation.
/usr/bin/codesign --verify --strict -R='anchor apple generic and identifier "node" and certificate leaf[subject.OU] = "HX7739G8FX"' "$app/Contents/Helpers/node"
/usr/bin/codesign --force --timestamp=none ${GH_GATE_SIGN_KEYCHAIN:+--keychain "$GH_GATE_SIGN_KEYCHAIN"} --sign "$GH_GATE_SIGN_IDENTITY" "$app"
/usr/bin/codesign --verify --deep --strict -R="identifier \"com.alldeploy.gh-gate-macos\" and certificate leaf = H\"$GH_GATE_SIGN_IDENTITY\"" "$app"
mkdir -p "$out"
/usr/bin/ditto -c -k --norsrc --noextattr --keepParent "$app" "$out/gh-gate-$version.zip"
(cd "$out" && /usr/bin/shasum -a 256 "gh-gate-$version.zip" | tee "gh-gate-$version.zip.sha256")
