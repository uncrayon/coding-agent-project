#!/usr/bin/env bash
# The signing setup of release.yml's macOS jobs (apps/desktop/README.md, "Releasing").
# stage.mjs signs the nested Mach-O files before Tauri runs, so the certificate is in a temporary
# keychain for the whole job.
#
#   scripts/ci-mac-signing.sh setup     needs APPLE_CERTIFICATE (base64 .p12),
#       APPLE_CERTIFICATE_PASSWORD and APPLE_API_KEY_P8. Writes identity=<SHA-1 of the Developer ID
#       Application certificate> and key_path=<the .p8> to GITHUB_OUTPUT. The hash, not the name,
#       is what codesign and Tauri get, so no log shows the name.
#   scripts/ci-mac-signing.sh cleanup   removes what setup made; succeeds when there is nothing.
set -euo pipefail
kc="${RUNNER_TEMP:?}/signing.keychain-db"
p12="$RUNNER_TEMP/certificate.p12"
p8="$RUNNER_TEMP/notary-key.p8"
g2="$RUNNER_TEMP/DeveloperIDG2CA.cer"

case "${1:-}" in
  setup)
    : "${APPLE_CERTIFICATE:?}" "${APPLE_CERTIFICATE_PASSWORD:?}" "${APPLE_API_KEY_P8:?}"
    umask 077
    printf '%s\n' "$APPLE_API_KEY_P8" >"$p8"
    chmod 600 "$p8"
    pw=$(openssl rand -hex 24)
    printf '%s' "$APPLE_CERTIFICATE" | base64 --decode >"$p12"
    security create-keychain -p "$pw" "$kc"
    security set-keychain-settings -lut 21600 "$kc"
    security unlock-keychain -p "$pw" "$kc"
    security import "$p12" -f pkcs12 -k "$kc" -P "$APPLE_CERTIFICATE_PASSWORD" -T /usr/bin/codesign
    rm "$p12"
    security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$pw" "$kc" >/dev/null
    security list-keychains -d user -s "$kc" login.keychain-db
    # codesign needs Apple's intermediate certificate to build the chain to the root.
    curl -fsSL --retry 3 https://www.apple.com/certificateauthority/DeveloperIDG2CA.cer -o "$g2"
    sudo security add-certificates -k /Library/Keychains/System.keychain "$g2" ||
      echo "The Developer ID G2 intermediate is already installed."
    found=$(security find-identity -v -p codesigning "$kc")
    identity=$(awk '/"Developer ID Application: / { print $2 }' <<<"$found" | sort -u)
    count=$(grep -c . <<<"$identity" || true)
    [ "$count" = 1 ] || { echo "signing: the certificate has $count valid Developer ID Application identities, expected exactly 1" >&2; exit 1; }
    {
      echo "identity=$identity"
      echo "key_path=$p8"
    } >>"${GITHUB_OUTPUT:?}"
    ;;
  cleanup)
    rm -f "$p12" "$p8" "$g2"
    if [ -e "$kc" ]; then security delete-keychain "$kc"; fi
    ;;
  *)
    echo "usage: ci-mac-signing.sh setup|cleanup" >&2
    exit 2
    ;;
esac
