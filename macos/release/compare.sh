#!/bin/sh
# Check the unpacked app of the build job against this checkout, before the signing key is here.
# Usage: compare.sh <app> <work folder>
#
# Builds the parts that need no compiler again: Node.js, the approval service, the CLI, the
# licenses, Info.plist and the list of trusted certificates. They must be identical. What is left
# is the compiled app itself and its icon, which come from the build job.
set -eu
cd "$(dirname "$0")/../.."
app="$1"; work="$2"
again="$work/gh-gate.app"
rm -rf "$again"; mkdir -p "$again/Contents/Resources"
sh macos/bundle.sh "$again" "$work"
sh macos/info.sh "$again" "${GH_GATE_RELEASE_REPOSITORY:?Set the repository of the release}"
for part in Contents/Helpers Contents/Resources/gate Contents/Resources/licenses Contents/Resources/signing-certificates.sha1 Contents/Info.plist; do
  /usr/bin/diff -r "$again/$part" "$app/$part" || { echo "::error::$part of the built app is not what this checkout makes." >&2; exit 1; }
done
others=$(cd "$app" && find . ! -type d ! -path './Contents/Helpers/*' ! -path './Contents/Resources/gate/*' ! -path './Contents/Resources/licenses/*' | LC_ALL=C sort)
[ "$others" = './Contents/Info.plist
./Contents/MacOS/gh-gate-app
./Contents/Resources/AppIcon.icns
./Contents/Resources/signing-certificates.sha1
./Contents/_CodeSignature/CodeResources' ] || { printf '::error::The built app has unexpected files:\n%s\n' "$others" >&2; exit 1; }
