#!/usr/bin/env bash
# Packs a built .app into a compressed read-only DMG holding the app and an Applications link
# (docs/M5-PLAN.md §5 M2). Tauri's bundle_dmg.sh writes a read-write image, mounts it, then
# converts it with zlib level 9; for this app's 59 000 files that took 3, 10 and over 13 minutes on
# the macOS runners (CI runs 6 to 8). hdiutil here makes the image from a folder in one call, with
# LZFSE. Prints a PACK line per phase with its seconds, then `OK dmg: <path> <MB> MB`.
#
#   apps/desktop/pack-dmg.sh <path/Name.app> <out.dmg>
set -euo pipefail
app=${1:?usage: pack-dmg.sh <path/Name.app> <out.dmg>}
out=${2:?usage: pack-dmg.sh <path/Name.app> <out.dmg>}
[ -d "$app/Contents/MacOS" ] || { echo "pack-dmg: $app is not an app bundle" >&2; exit 1; }
name=$(basename "$app" .app)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
t=$SECONDS
phase() {
  echo "PACK $1 $((SECONDS - t)) s"
  t=$SECONDS
}

# On APFS, cp -c clones each file, which costs neither time nor space; ditto copies elsewhere.
if ! cp -cR "$app" "$stage/" 2>/dev/null; then
  rm -rf "${stage:?}/$name.app"
  ditto "$app" "$stage/$name.app"
fi
ln -s /Applications "$stage/Applications"
phase staged
mkdir -p "$(dirname "$out")"
rm -f "$out"
hdiutil create -quiet -volname "$name" -srcfolder "$stage" -fs HFS+ -format ULFO "$out"
phase created
hdiutil verify -quiet "$out"
phase verified
echo "OK dmg: $out $(($(wc -c <"$out") / 1000000)) MB"
