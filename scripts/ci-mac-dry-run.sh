#!/usr/bin/env bash
# Runs the macOS jobs' own steps on Linux before a push spends a macOS run (a ci-mac.sh gate): for
# each of the arm64 and x64 jobs of desktop.yml and release.yml, the `run:` lines of its paths, Pack
# the DMG and Check steps as the workflow has them (and release.yml's signing steps, with stub
# secrets), against a stand-in app named from product.json, with hdiutil,
# ditto, codesign, xattr, security, curl, sudo, corepack and pnpm replaced by stubs that check or record the arguments they
# get, and node's check-bundle and smoke-app calls recorded instead of run. It catches wrong paths,
# names and arguments, which is what runs 3 and 4 failed on; not macOS behavior.
# Prints `OK ci-mac dry run: …` or the first failure.
# The node program and the ${{ }} pattern below are meant literally.
# shellcheck disable=SC2016
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
name=$(node -p 'require(process.argv[1]).name' "$root/product.json")
version=$(node -p 'require(process.argv[1]).version' "$root/apps/desktop/src-tauri/tauri.conf.json")
real_node=$(command -v node)
bin="$work/bin"
mkdir -p "$bin"
calls="$work/calls"
: >"$calls"

cat >"$bin/hdiutil" <<STUB
#!/usr/bin/env bash
set -euo pipefail
echo "hdiutil \$*" >>"$calls"
case "\$1" in
  create)
    src=\$(printf '%s\n' "\$@" | sed -n '/^-srcfolder$/{n;p;}')
    [ -d "\$src/$name.app/Contents/MacOS" ] || { echo "stub hdiutil: no $name.app in \$src" >&2; exit 1; }
    [ -L "\$src/Applications" ] || { echo "stub hdiutil: no Applications link in \$src" >&2; exit 1; }
    printf '%s\n' "\$@" | grep -qx ULFO || { echo "stub hdiutil: not ULFO" >&2; exit 1; }
    tar -C "\$src" -cf "\${@: -1}" . ;;
  verify) [ -s "\${@: -1}" ] ;;
  attach)
    mnt=\$(printf '%s\n' "\$@" | sed -n '/^-mountpoint$/{n;p;}')
    mkdir -p "\$mnt" && tar -C "\$mnt" -xf "\$2" ;;
  detach) rm -rf "\${@: -1}" ;;
  *) echo "stub hdiutil: unexpected \$1" >&2; exit 1 ;;
esac
STUB
cat >"$bin/ditto" <<STUB
#!/usr/bin/env bash
echo "ditto \$*" >>"$calls"
cp -R "\$1" "\$2"
STUB
cat >"$bin/codesign" <<STUB
#!/usr/bin/env bash
echo "codesign \$*" >>"$calls"
[ -d "\${@: -1}/Contents/MacOS" ] || [[ "\${@: -1}" = *.dmg && -s "\${@: -1}" ]] || { echo "stub codesign: \${@: -1} is not an app" >&2; exit 1; }
[ "\$1" = -dv ] && echo "Signature=adhoc" >&2
[ "\$1" = -dvv ] && printf '%s\n' "CodeDirectory v=20500 size=1 flags=0x10000(runtime) hashes=1" "Authority=Developer ID Application: Stub (STUB)" >&2
exit 0
STUB
cat >"$bin/xattr" <<STUB
#!/usr/bin/env bash
echo "xattr \$*" >>"$calls"
STUB
cat >"$bin/node" <<STUB
#!/usr/bin/env bash
case "\$1" in
  */check-bundle.mjs|*/smoke-app.mjs)
    echo "node \$*" >>"$calls"
    for a in "\$@"; do case "\$a" in */Contents/*) [ -e "\$a" ] || { echo "stub node: \$a does not exist" >&2; exit 1; } ;; esac; done ;;
  *) exec "$real_node" "\$@" ;;
esac
STUB
# find-identity answers with STUB_IDENTITIES Developer ID identities beside one other.
cat >"$bin/security" <<STUB
#!/usr/bin/env bash
echo "security \$*" >>"$calls"
[ "\$1" = find-identity ] || exit 0
echo '  1) 0000000000000000000000000000000000000000 "Apple Development: Stub (STUB)"'
for ((i = 1; i <= \${STUB_IDENTITIES:-1}; i++)); do
  echo "  \$((i + 1))) \$(printf '%040d' "\$i") \\"Developer ID Application: Stub (STUB)\\""
done
STUB
cat >"$bin/curl" <<STUB
#!/usr/bin/env bash
echo "curl \$*" >>"$calls"
: >"\${@: -1}"
STUB
for stub in xcrun spctl; do
  printf '#!/usr/bin/env bash\necho "%s $*" >>"%s"\n' "$stub" "$calls" >"$bin/$stub"
done
chmod +x "$bin"/*

cat >"$bin/sudo" <<STUB
#!/usr/bin/env bash
echo "sudo \$*" >>"$calls"
STUB
cat >"$bin/corepack" <<STUB
#!/usr/bin/env bash
echo "corepack \$*" >>"$calls"
STUB
cat >"$bin/pnpm" <<STUB
#!/usr/bin/env bash
[ "\$*" = "store path --silent" ] && echo "$work/pnpm-store"
STUB
chmod +x "$bin"/*

# A workspace that looks like the checkout: the repo's scripts and apps, its own target/.
ws="$work/ws"
mkdir -p "$ws"
for f in apps scripts product.json; do ln -s "$root/$f" "$ws/$f"; done

# The `run:` script of step <id> in job <job> of $workflow (the layout check-workflow.mjs reads).
step() {
  "$real_node" -e '
    const [file, job, id] = process.argv.slice(1);
    const lines = require("fs").readFileSync(file, "utf8").split("\n");
    const j = lines.indexOf(`  ${job}:`);
    const end = lines.findIndex((l, i) => i > j && /^  \S/.test(l));
    const body = lines.slice(j, end < 0 ? undefined : end);
    const at = body.findIndex((l) => l === `      - id: ${id}`);
    if (j < 0 || at < 0) throw new Error(`no step ${id} in job ${job}`);
    const next = body.findIndex((l, i) => i > at && l.startsWith("      - "));
    const st = body.slice(at, next < 0 ? undefined : next);
    const r = st.findIndex((l) => l.startsWith("        run:"));
    if (r < 0) throw new Error(`step ${id} in job ${job} has no run`);
    const inline = st[r].slice("        run:".length).trim();
    console.log(inline !== "|" ? inline : st.slice(r + 1).filter((l) => l.startsWith("          ") || !l.trim()).map((l) => l.slice(10)).join("\n"));
  ' "$root/.github/workflows/$workflow" "$1" "$2"
}

# Runs step <id> of the current job in the workspace, expressions substituted.
in_ws() { (cd "$ws" && PATH="$bin:$PATH" bash -e -c "$(sub "$(step "$job" "$1")")"); }
want_calls() {
  local want
  for want in "$@"; do
    grep -q -- "$want" "$calls" || { cat "$calls"; echo "FAIL dry run: $workflow $job: no call matching: $want"; exit 1; }
  done
}

jobs=0
for workflow in desktop.yml release.yml; do
for job in arm64 x64; do
  out="$work/$job.out"
  : >"$out"
  export ARCH=$job RUNNER_TEMP="$work/runner-$job" GITHUB_OUTPUT="$out" COREPACK_ENABLE_DOWNLOAD_PROMPT=0
  mkdir -p "$RUNNER_TEMP"
  : >"$calls"
  (cd "$ws" && PATH="$bin:$PATH" bash -e -c "$(step "$job" paths)")
  get() { sed -n "s/^$1=//p" "$out"; }
  sub() {
    local text=$1 k
    for k in pnpm_store app dmg artifact; do text=${text//"\${{ steps.paths.outputs.$k }}"/$(get $k)}; done
    case "$text" in *'${{'*) echo "FAIL dry run: $job: an expression the dry run does not know: $text" >&2; return 1 ;; esac
    printf '%s' "$text"
  }
  app="$ws/$(get app)"
  [ "$(basename "$app")" = "$name.app" ] || { echo "FAIL dry run: $job: paths.app is $(get app)"; exit 1; }
  [ "$(get artifact)" = "$name-$version-$job.dmg" ] || { echo "FAIL dry run: $job: artifact is $(get artifact)"; exit 1; }
  mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources/resources"
  echo '#!/bin/sh' >"$app/Contents/MacOS/alethio-desktop"
  echo '{}' >"$app/Contents/Resources/resources/bundle-manifest.json"
  (cd "$ws" && PATH="$bin:$PATH" bash -e -c "$(sub "$(step "$job" dmg)")") >"$work/pack.log"
  grep -q "^OK dmg: $(get dmg)" "$work/pack.log" || { cat "$work/pack.log"; echo "FAIL dry run: $job: Pack the DMG printed no OK line for $(get dmg)"; exit 1; }
  (cd "$ws" && PATH="$bin:$PATH" bash -e -c "$(sub "$(step "$job" check)")") >"$work/check.log" 2>&1 || { cat "$work/check.log"; echo "FAIL dry run: $job: the Check step"; exit 1; }
  want_calls "check-bundle.mjs $ws/apps/desktop/src-tauri/target-stage/resources --platform darwin-$job\$" "check-bundle.mjs .*/$name.app/Contents/Resources/resources --platform darwin-$job --ignore-top icon.icns" "codesign --verify --strict --deep .*/$name.app\$" "xattr -dr com.apple.quarantine .*/$name.app\$" "smoke-app.mjs --app .*/$name.app/Contents/MacOS/alethio-desktop --logs $RUNNER_TEMP/smoke-logs\$" "hdiutil create .*-srcfolder" "hdiutil detach" "xattr -dr com.apple.quarantine $RUNNER_TEMP/ci-mac-check\.[^/]*/$name.app\$"
  grep -q '^codesign: valid on disk, Signature=adhoc$' "$work/check.log" || { cat "$work/check.log"; echo "FAIL dry run: $job: no codesign line"; exit 1; }
  if [ "$workflow" = release.yml ]; then
    : >"$calls"
    export APPLE_CERTIFICATE=c3R1Yg== APPLE_CERTIFICATE_PASSWORD=stub APPLE_API_KEY_P8=stub-p8 APPLE_API_KEY=STUBKEY APPLE_API_ISSUER=stub-issuer
    for n in 0 2; do
      if (export STUB_IDENTITIES=$n; in_ws keychain) >"$work/signing.log" 2>&1; then echo "FAIL dry run: $job: $n identities were accepted"; exit 1; fi
      grep -q "has $n valid Developer ID Application identities" "$work/signing.log" || { cat "$work/signing.log"; echo "FAIL dry run: $job: $n identities: wrong error"; exit 1; }
    done
    : >"$out.signing"
    (export GITHUB_OUTPUT="$out.signing"; in_ws keychain) >"$work/signing.log" 2>&1 || { cat "$work/signing.log"; echo "FAIL dry run: $job: signing setup"; exit 1; }
    identity=$(sed -n 's/^identity=//p' "$out.signing")
    key=$(sed -n 's/^key_path=//p' "$out.signing")
    [ "$identity" = 0000000000000000000000000000000000000001 ] || { echo "FAIL dry run: $job: identity is $identity"; exit 1; }
    [ "$(cat "$key")" = stub-p8 ] && [ -n "$(find "$key" -perm 600)" ] || { echo "FAIL dry run: $job: the .p8 is not written with mode 600"; exit 1; }
    export APPLE_SIGNING_IDENTITY=$identity APPLE_API_KEY_PATH=$key
    in_ws notarize
    (export ALETHIO_EXPECT_SIGNED=1; in_ws check) >"$work/check.log" 2>&1 || { cat "$work/check.log"; echo "FAIL dry run: $job: the signed Check step"; exit 1; }
    : >"$RUNNER_TEMP/signing.keychain-db"
    : >"$RUNNER_TEMP/certificate.p12"
    in_ws unkeychain
    [ ! -e "$key" ] && [ ! -e "$RUNNER_TEMP/certificate.p12" ] || { echo "FAIL dry run: $job: cleanup left a key file"; exit 1; }
    unset APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_API_KEY_P8 APPLE_API_KEY APPLE_API_ISSUER APPLE_SIGNING_IDENTITY APPLE_API_KEY_PATH
    want_calls "security create-keychain " "security import .*-f pkcs12" "sudo security add-certificates .*DeveloperIDG2CA.cer" "security find-identity -v -p codesigning $RUNNER_TEMP/signing.keychain-db\$" "security delete-keychain " "codesign --force --sign $identity --timestamp $(get dmg)\$" "xcrun notarytool submit $(get dmg) --key $key --key-id STUBKEY --issuer stub-issuer --wait\$" "xcrun stapler staple $(get dmg)\$" "xcrun stapler validate .*/$name.app\$" "spctl --assess --type execute -v .*/$name.app\$"
    if grep -q "^xattr " "$calls"; then echo "FAIL dry run: $job: the signed check removed an attribute"; exit 1; fi
  fi
  rm -rf "$ws/target"
  jobs=$((jobs + 1))
done
done
echo "OK ci-mac dry run: $jobs jobs, paths, Pack the DMG and Check steps from desktop.yml and release.yml, $(grep -c '^PACK ' "$work/pack.log") pack phases"
