#!/bin/sh
# Put Node.js, the approval service and the CLI inside a built gh-gate.app.
# Usage: sh macos/bundle.sh <app> <work folder>
#
# Contents/Helpers/node            the official Node.js binary, with its own signature
# Contents/Resources/gate          bin, src, ui, skill and the few dependency files they load
# Contents/Resources/licenses      licenses of everything above
set -eu
app="$1"; work="$2"
gate="$app/Contents/Resources/gate"
licenses="$app/Contents/Resources/licenses"
node=$(sh macos/node-runtime.sh "$work/node-cache")
rm -rf "$gate" "$licenses" "$app/Contents/Helpers"
mkdir -p "$gate/bin" "$licenses" "$app/Contents/Helpers"

# Keep the Node.js Foundation's signature: anyone can check where the binary came from.
cp "$node/bin/node" "$app/Contents/Helpers/node"
/usr/bin/codesign --verify --strict \
  -R='anchor apple generic and identifier "node" and certificate leaf[subject.OU] = "HX7739G8FX"' "$app/Contents/Helpers/node"
cp "$node/LICENSE" "$licenses/Node.js.txt"

for part in src ui skill; do
  /usr/bin/ditto --norsrc --noextattr "$part" "$gate/$part"
done
find "$gate" -name .DS_Store -delete
cp package.json "$gate/package.json"
cp macos/bundle/gh-gate "$gate/bin/gh-gate"
chmod 755 "$gate/bin/gh-gate"

# Dependencies from the lockfile only, without install scripts or the caller's npm settings.
deps="$work/bundle-deps"
rm -rf "$deps"; mkdir -p "$deps"
cp package.json package-lock.json "$deps/"
: > "$deps/npmrc-user"; : > "$deps/npmrc-global"
(cd "$deps" && env -i PATH="$node/bin:/usr/bin:/bin" HOME="$deps" \
  NPM_CONFIG_USERCONFIG="$deps/npmrc-user" NPM_CONFIG_GLOBALCONFIG="$deps/npmrc-global" \
  "$node/bin/node" "$node/lib/node_modules/npm/bin/npm-cli.js" ci --omit=dev --ignore-scripts --no-bin-links \
  --no-audit --no-fund --cache "$work/npm-cache" --loglevel=error >&2)
# Only what src/ and ui/ load. @primer/primitives alone is 56 MB and is not used at run time.
mkdir -p "$gate/node_modules/@primer/css/dist" "$gate/node_modules/@primer/octicons/build" "$gate/node_modules/dompurify/dist"
cp "$deps/node_modules/@primer/css/dist/primer.css" "$gate/node_modules/@primer/css/dist/"
cp -R "$deps/node_modules/@primer/octicons/build/svg" "$gate/node_modules/@primer/octicons/build/svg"
cp "$deps/node_modules/dompurify/dist/purify.es.mjs" "$gate/node_modules/dompurify/dist/"
for module in libsodium libsodium-wrappers yaml; do
  cp -R "$deps/node_modules/$module" "$gate/node_modules/$module"
done
for module in @primer/css @primer/octicons dompurify libsodium libsodium-wrappers yaml; do
  license=$(find "$deps/node_modules/$module" -maxdepth 1 -iname 'license*' | head -n 1)
  [ -n "$license" ] || { echo "no license file in $module" >&2; exit 1; }
  cp "$license" "$licenses/$(printf %s "$module" | tr -d @ | tr / -).txt"
done
[ ! -f LICENSE ] || cp LICENSE "$licenses/gh-gate.txt"
rm -rf "$deps"

if [ -n "$(find "$app" -type l -print -quit)" ]; then
  echo "the app contains symbolic links:" >&2; find "$app" -type l >&2; exit 1
fi
chmod -R go-w "$app"
