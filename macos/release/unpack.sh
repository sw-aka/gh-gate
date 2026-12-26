#!/bin/sh
# Unpack the unsigned gh-gate.app from the build job.
# Usage: unpack.sh <zip> <empty folder>
#
# The build job runs dependencies' code, so its archive is not trusted. Refuse any entry outside
# gh-gate.app, any "." or ".." in a path, and any link, before the signing key is on this machine.
set -eu
archive="$1"; out="$2"
[ ! -e "$out/gh-gate.app" ] || { echo "$out/gh-gate.app already exists" >&2; exit 1; }
entries=$(/usr/bin/zipinfo -1 "$archive"); listing=$(/usr/bin/zipinfo "$archive")
if printf '%s\n' "$entries" | grep -Ev '^gh-gate\.app/' >&2; then echo "the archive has files outside gh-gate.app" >&2; exit 1; fi
if printf '%s\n' "$entries" | grep -E '(^|/)\.\.?(/|$)|//' >&2; then echo "the archive has unsafe paths" >&2; exit 1; fi
if printf '%s\n' "$listing" | grep '^l' >&2; then echo "the archive has a symbolic link" >&2; exit 1; fi
mkdir -p "$out"
/usr/bin/ditto -x -k "$archive" "$out"
[ "$(ls -A "$out")" = gh-gate.app ] || { echo "the archive holds more than gh-gate.app" >&2; exit 1; }
[ -z "$(find "$out/gh-gate.app" -type l)" ] || { echo "the app has a symbolic link" >&2; exit 1; }
