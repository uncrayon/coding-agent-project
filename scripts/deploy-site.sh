#!/usr/bin/env bash
# Deploys the prelaunch page (site/index.html) to the Cloudflare Pages project "alethio"
# (https://alethio.pages.dev).
#
# The page is wrapped in an advanced-mode _worker.js and sent in one API call. This avoids
# Pages' asset-upload step, which authenticates with a short-lived JWT that the cloud
# session's proxy replaces with the account token (the upload then fails with 8000013).
#
# Needs: node, curl, CLOUDFLARE_ACCOUNT_ID, and CLOUDFLARE_API_TOKEN (in a cloud session the
# proxy injects the token, so any value works). On a local machine `npx wrangler pages deploy
# site --project-name alethio --branch main` works too.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
: "${CLOUDFLARE_ACCOUNT_ID:?set CLOUDFLARE_ACCOUNT_ID}"
token="${CLOUDFLARE_API_TOKEN:-proxy-injected}"
project="${PAGES_PROJECT:-alethio}"

work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT

node - "$root/site/index.html" "$work/_worker.js" <<'JS'
const fs = require('node:fs');
const [src, out] = process.argv.slice(2);
const html = fs.readFileSync(src, 'utf8');
fs.writeFileSync(out, `const HTML = ${JSON.stringify(html)};
export default {
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname !== '/' && pathname !== '/index.html') {
      return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    return new Response(request.method === 'HEAD' ? null : HTML, {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'public, max-age=300',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'strict-origin-when-cross-origin',
      },
    });
  },
};
`);
JS

curl -sS -X POST "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/pages/projects/$project/deployments" \
  -H "Authorization: Bearer $token" \
  -F manifest='{}' -F branch=main \
  -F "_worker.js=@$work/_worker.js;type=application/javascript+module;filename=_worker.js" \
  | node -e '
let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
  const d = JSON.parse(s);
  if (!d.success) { console.error("deploy failed:", JSON.stringify(d.errors)); process.exit(1); }
  console.log("deployed", d.result.url, "->", "https://" + d.result.project_name + ".pages.dev");
});'
