#!/bin/sh
# Put the release certificate in a temporary keychain on a GitHub Actions macOS runner.
# Reads GH_GATE_SIGNING_P12_BASE64 and GH_GATE_SIGNING_P12_PASSWORD. Runs in the signing job only,
# where no build code runs. The job deletes the keychain at the end.
set -eu
: "${GH_GATE_SIGNING_P12_BASE64:?Set the GH_GATE_SIGNING_P12_BASE64 secret}"
: "${GH_GATE_SIGNING_P12_PASSWORD:?Set the GH_GATE_SIGNING_P12_PASSWORD secret}"
: "${RUNNER_TEMP:?Run this on a GitHub Actions runner}" "${GITHUB_ENV:?Run this on a GitHub Actions runner}"
umask 077
keychain="$RUNNER_TEMP/gh-gate-signing.keychain-db"
p12="$RUNNER_TEMP/gh-gate-signing.p12"
password=$(/usr/bin/openssl rand -hex 32)
trap 'rm -f "$p12"' EXIT
printf '%s' "$GH_GATE_SIGNING_P12_BASE64" | /usr/bin/base64 --decode > "$p12"
security create-keychain -p "$password" "$keychain"
security set-keychain-settings -lut 3600 "$keychain"
security unlock-keychain -p "$password" "$keychain"
# -x: the private key cannot be exported again.
security import "$p12" -k "$keychain" -f pkcs12 -P "$GH_GATE_SIGNING_P12_PASSWORD" -x -T /usr/bin/codesign >/dev/null
security set-key-partition-list -S apple:,codesign: -s -k "$password" "$keychain" >/dev/null
# codesign finds an identity only in keychains on the search list, even when --keychain names one.
security list-keychains -d user | xargs security list-keychains -d user -s "$keychain"
# "Not trusted" is normal for a self-signed certificate; codesign still signs with it.
identities=$(security find-identity -p codesigning "$keychain" | awk '$1 ~ /^[0-9]+\)$/ && $2 ~ /^[0-9A-F]+$/ && length($2) == 40 { print $2 }' | sort -u)
[ "$(printf '%s\n' "$identities" | grep -c .)" = 1 ] || { echo "::error::The certificate file must hold exactly one code-signing identity." >&2; exit 1; }
{ echo "GH_GATE_SIGN_IDENTITY=$identities"; echo "GH_GATE_SIGN_KEYCHAIN=$keychain"; } >> "$GITHUB_ENV"
