#!/usr/bin/env bash
# The macOS job's check of a packed DMG (docs/M5-PLAN.md §5 M2): the staged resources; then the app
# copied out of the mounted DMG the way a user installs it: its resources, its ad hoc signature, and
# apps/desktop/smoke-app.mjs on it with the quarantine attribute removed, as the README says. With
# ALETHIO_EXPECT_SIGNED=1 it instead requires a Developer ID signature with the hardened runtime, a
# stapled ticket on the DMG and the app, and Gatekeeper's yes, and removes no attribute.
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

# The SWITCHES inventory in test_hooks.rs, plus two switches later units add.
switch_names() {
  node -e '
    const src = require("fs").readFileSync(process.argv[1], "utf8");
    const body = src.match(/SWITCHES:\s*\[&str;\s*\d+\]\s*=\s*\[([^\]]*)\]/);
    if (!body) { console.error("FAIL switches: no SWITCHES array in " + process.argv[1]); process.exit(1); }
    const names = [...body[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    for (const extra of ["--gateway-profile", "--env-capture-leaf"]) if (!names.includes(extra)) names.push(extra);
    console.log(names.join("\n"));
  ' "$root/apps/node/src/test_hooks.rs"
}
# A release node binary carries none of the test-only switch names (M5.2 §1.7).
check_no_switches() {
  local bin=$1 names n found=()
  names=$(switch_names) || return 1
  while IFS= read -r n; do
    if grep -aqF -- "$n" "$bin"; then found+=("$n"); fi
  done <<<"$names"
  if [ ${#found[@]} -gt 0 ]; then
    echo "FAIL switches: $bin contains test-only names: ${found[*]}" >&2
    return 1
  fi
  echo "OK switches: $bin contains none of the $(wc -l <<<"$names" | tr -d ' ') test-only names"
}

if [ -n "${ALETHIO_SWITCH_CHECK_ONLY:-}" ]; then
  check_no_switches "$ALETHIO_SWITCH_CHECK_ONLY"
  exit
fi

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
node_bin="$(dirname "$manifest")/bin/alethio-node"
# check-bundle.mjs above already fails a real bundle that lacks the binary; ci-mac-dry-run.sh's
# stand-in app has none.
if [ -e "$node_bin" ]; then check_no_switches "$node_bin"; else echo "SKIP switches: no $node_bin"; fi
codesign --verify --strict --deep "$app"
if [ "${ALETHIO_EXPECT_SIGNED:-}" = 1 ]; then
  info=$(codesign -dvv "$app" 2>&1)
  grep -q '^Authority=Developer ID Application: ' <<<"$info" || { echo "FAIL codesign: no Developer ID Application authority" >&2; exit 1; }
  grep -qE '^CodeDirectory .*flags=0x[0-9a-f]+\([a-z,-]*runtime' <<<"$info" || { echo "FAIL codesign: no hardened runtime flag" >&2; exit 1; }
  xcrun stapler validate "$dmg"
  xcrun stapler validate "$app"
  spctl --assess --type open --context context:primary-signature -v "$dmg"
  spctl --assess --type execute -v "$app"
  echo "codesign: valid on disk, Developer ID, hardened runtime, stapled"
else
  sig=$(codesign -dv "$app" 2>&1 | grep -E '^Signature=' || true)
  [ "$sig" = "Signature=adhoc" ] || { echo "FAIL codesign: ${sig:-no Signature line}" >&2; exit 1; }
  echo "codesign: valid on disk, $sig"
  xattr -dr com.apple.quarantine "$app"
fi
exe=("$app/Contents/MacOS/"*)
[ ${#exe[@]} -eq 1 ] || { echo "FAIL app: Contents/MacOS holds ${#exe[@]} files" >&2; exit 1; }
node "$root/apps/desktop/smoke-app.mjs" --app "${exe[0]}" --logs "$logs"
