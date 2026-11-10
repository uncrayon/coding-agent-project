#!/usr/bin/env bash
# Prints the alpha waitlist (D1 database "alethio-signups") as CSV, newest first.
#
#   scripts/export-signups.sh > signups.csv
#
# Needs: curl, python3, CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN (in a cloud session the proxy injects it).
set -euo pipefail
: "${CLOUDFLARE_ACCOUNT_ID:?set CLOUDFLARE_ACCOUNT_ID}"
token="${CLOUDFLARE_API_TOKEN:-proxy-injected}"
db="${SIGNUPS_DB_ID:-1ec258a7-43d5-4059-8b54-92d3b7bf2668}"

curl -sS -X POST "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/d1/database/$db/query" \
  -H "Authorization: Bearer $token" -H 'content-type: application/json' \
  -d '{"sql":"SELECT email, role, harnesses, country, source, created_at, updated_at FROM signups ORDER BY created_at DESC"}' \
  | python3 -c '
import csv, json, sys
d = json.load(sys.stdin)
if not d.get("success"):
    sys.exit("query failed: " + json.dumps(d.get("errors")))
cols = ["email", "role", "harnesses", "country", "source", "created_at", "updated_at"]
w = csv.writer(sys.stdout)
w.writerow(cols)
for r in d["result"][0]["results"]:
    w.writerow([r.get(c) or "" for c in cols])
'
