#!/bin/sh
# Write Info.plist for the version in package.json, and what a release build needs to find updates.
# Usage: sh macos/info.sh <app> [OWNER/NAME of the repository with the releases]
set -eu
app="$1"; repository="${2:-}"
mkdir -p "$app/Contents/Resources"
cp macos/Info.plist "$app/Contents/Info.plist"
version=$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $version" -c "Set :CFBundleVersion $version" "$app/Contents/Info.plist"
# Only release builds look for updates. A build you make yourself is never replaced by a release.
[ -n "$repository" ] || exit 0
grep -Eqx '[0-9A-F]{40}' macos/signing-certificates.sha1 || { echo "macos/signing-certificates.sha1 has no certificate" >&2; exit 1; }
/usr/libexec/PlistBuddy -c "Add :GHGateReleaseRepository string $repository" "$app/Contents/Info.plist"
cp macos/signing-certificates.sha1 "$app/Contents/Resources/"
