#!/bin/sh
set -eu
app=$1
out=$2
mkdir -p "$app/Contents/Resources" "$out/AppIcon.iconset"
xcrun swiftc -module-cache-path "$out/swift-cache" macos/Icon.swift -o "$out/draw-icon" -framework AppKit
"$out/draw-icon" "$out/icon.png"
for size in 16 32 128 256 512; do
  /usr/bin/sips -z "$size" "$size" "$out/icon.png" --out "$out/AppIcon.iconset/icon_${size}x${size}.png" >/dev/null
  double=$((size * 2))
  /usr/bin/sips -z "$double" "$double" "$out/icon.png" --out "$out/AppIcon.iconset/icon_${size}x${size}@2x.png" >/dev/null
done
/usr/bin/iconutil -c icns "$out/AppIcon.iconset" -o "$app/Contents/Resources/AppIcon.icns"
