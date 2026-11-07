#!/usr/bin/env bash
# The macOS job's check of a packed DMG (docs/M5-PLAN.md §5 M2): the staged resources; then the app
# copied out of the mounted DMG the way a user installs it: its resources, its ad hoc signature, and
# apps/desktop/smoke-app.mjs on it with the quarantine attribute removed, as the README says.
#
#   scripts/ci-mac-check.sh <dmg> <darwin-arm64|darwin-x64> <logs dir>
set -euo pipefail
dmg=${1:?usage: ci-mac-check.sh <dmg> <platform> <logs dir>}
platform=${2:?usage: ci-mac-check.sh <dmg> <platform> <logs dir>}
logs=${3:?usage: ci-mac-check.sh <dmg> <platform> <logs dir>}
root=$(cd "$(dirname "$0")/.." && pwd)
name=$(node -p 'require(process.argv[1]).name' "$root/product.json")
# Under RUNNER_TEMP on the runner, where runs 6 and 7 launched the app; not under the per-user TMPDIR.
work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/ci-mac-check.XXXXXX")
mnt="$work/mnt"
mounted=0
detach() {
  [ "$mounted" = 1 ] || return 0
  hdiutil detach -quiet "$mnt" || hdiutil detach -force "$mnt" || true
  mounted=0
}
trap 'detach; rm -rf "$work"' EXIT

node "$root/scripts/check-bundle.mjs" "$root/apps/desktop/src-tauri/target-stage/resources" --platform "$platform"
hdiutil attach "$dmg" -nobrowse -readonly -mountpoint "$mnt"
mounted=1
[ -L "$mnt/Applications" ] || { echo "FAIL dmg: no Applications link at its root" >&2; exit 1; }
cp -R "$mnt/$name.app" "$work/"
detach
app="$work/$name.app"
manifest=$(find "$app/Contents/Resources" -maxdepth 2 -name bundle-manifest.json | head -1)
[ -n "$manifest" ] || { echo "FAIL dmg: no bundle-manifest.json under $app/Contents/Resources" >&2; exit 1; }
node "$root/scripts/check-bundle.mjs" "$(dirname "$manifest")" --platform "$platform" --ignore-top icon.icns
codesign --verify --strict --deep "$app"
sig=$(codesign -dv "$app" 2>&1 | grep -E '^Signature=' || true)
[ "$sig" = "Signature=adhoc" ] || { echo "FAIL codesign: ${sig:-no Signature line}" >&2; exit 1; }
echo "codesign: valid on disk, $sig"
xattr -dr com.apple.quarantine "$app"
exe=("$app/Contents/MacOS/"*)
[ ${#exe[@]} -eq 1 ] || { echo "FAIL app: Contents/MacOS holds ${#exe[@]} files" >&2; exit 1; }
node "$root/apps/desktop/smoke-app.mjs" --app "${exe[0]}" --logs "$logs"
