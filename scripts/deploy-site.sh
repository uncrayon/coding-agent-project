#!/usr/bin/env bash
# Deploys the prelaunch page to the Cloudflare Pages project "alethio" (https://alethio.pages.dev).
#
#   scripts/deploy-site.sh            production
#   scripts/deploy-site.sh --preview  a preview deployment on branch "preview" (its own URL; same D1 database)
#
# The page (site/index.html) and its worker (site/worker.js: the page plus POST /api/signup) are joined into one
# advanced-mode _worker.js and sent in one API call. This avoids Pages' asset-upload step, which authenticates
# with a short-lived JWT that the cloud session's proxy replaces with the account token (upload fails, 8000013).
# The D1 binding (DB) and optional variables live in the Pages project's settings, not here.
#
# Needs: node, curl, CLOUDFLARE_ACCOUNT_ID, and CLOUDFLARE_API_TOKEN (in a cloud session the proxy injects the
# token, so any value works).
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
: "${CLOUDFLARE_ACCOUNT_ID:?set CLOUDFLARE_ACCOUNT_ID}"
token="${CLOUDFLARE_API_TOKEN:-proxy-injected}"
project="${PAGES_PROJECT:-alethio}"
branch=main
[[ "${1:-}" == "--preview" ]] && branch=preview

work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT

node - "$root/site/index.html" "$root/site/worker.js" "$work/_worker.js" <<'JS'
const fs = require('node:fs');
const [page, worker, out] = process.argv.slice(2);
fs.writeFileSync(out, `const HTML = ${JSON.stringify(fs.readFileSync(page, 'utf8'))};\n` + fs.readFileSync(worker, 'utf8'));
JS

curl -sS -X POST "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/pages/projects/$project/deployments" \
  -H "Authorization: Bearer $token" \
  -F manifest='{}' -F "branch=$branch" \
  -F "_worker.js=@$work/_worker.js;type=application/javascript+module;filename=_worker.js" \
  | node -e '
let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
  const d = JSON.parse(s);
  if (!d.success) { console.error("deploy failed:", JSON.stringify(d.errors)); process.exit(1); }
  console.log("deployed", d.result.environment, d.result.url, d.result.aliases ? "aliases: " + d.result.aliases.join(" ") : "");
});'
