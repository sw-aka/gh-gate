#!/bin/sh
# Print the version in package.json, only if it is higher than every earlier release and tag.
# Runs on a GitHub Actions runner; GH_TOKEN needs contents: write to see draft releases.
set -eu
: "${GITHUB_REPOSITORY:?Run this on a GitHub Actions runner}"
cd "$(dirname "$0")/../.."
version=$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)
printf '%s\n' "$version" | grep -Eqx '(0|[1-9][0-9]{0,5})(\.(0|[1-9][0-9]{0,5})){2}' || { echo "::error::package.json has no MAJOR.MINOR.PATCH version." >&2; exit 1; }
# Separate steps, so a failed request stops the release.
tags=$(gh api "repos/$GITHUB_REPOSITORY/tags" --paginate --jq '.[].name')
releases=$(gh api "repos/$GITHUB_REPOSITORY/releases" --paginate --jq '.[].tag_name')
earlier=$(printf '%s\n%s\n' "$tags" "$releases" | sed -nE 's/^v([0-9]+\.[0-9]+\.[0-9]+)$/\1/p' | sort -t . -k 1,1n -k 2,2n -k 3,3n | tail -n 1)
if [ -n "$earlier" ]; then
  highest=$(printf '%s\n%s\n' "$earlier" "$version" | sort -t . -k 1,1n -k 2,2n -k 3,3n | tail -n 1)
  if [ "$earlier" = "$version" ] || [ "$highest" != "$version" ]; then
    echo "::error::Version $version is not higher than the last release, $earlier. Raise it in package.json and package-lock.json." >&2; exit 1
  fi
fi
printf '%s\n' "$version"
