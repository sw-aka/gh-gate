#!/bin/sh
# Print the folder of the pinned official Node.js build, downloading it when needed.
# Usage: sh macos/node-runtime.sh <cache folder>
#
# The archive must match the SHA-256 below, which was copied from
# https://nodejs.org/dist/v<version>/SHASUMS256.txt. To move to a newer Node, change
# both values together.
set -eu
version=26.15.1
sha256=61736b6519adcc3142aba5a7cffe0763cd750f96b58a27ea4c95f109d9fe6515
name="node-v$version-darwin-arm64"
cache="${1:?usage: node-runtime.sh <cache folder>}"
mkdir -p "$cache"
archive="$cache/$name.tar.gz"
matches() { [ "$(/usr/bin/shasum -a 256 "$archive" | cut -d ' ' -f 1)" = "$sha256" ]; }
if [ ! -f "$archive" ] || ! matches; then
  echo "downloading Node.js $version" >&2
  /usr/bin/curl -fsSL --proto '=https' --retry 3 -o "$archive" "https://nodejs.org/dist/v$version/$name.tar.gz"
fi
matches || { rm -f "$archive"; echo "Node.js $version does not match its recorded SHA-256; refusing it" >&2; exit 1; }
# Extracted again for every build, so a changed cache folder is never used.
rm -rf "${cache:?}/$name"
/usr/bin/tar -xzf "$archive" -C "$cache"
printf '%s\n' "$cache/$name"
