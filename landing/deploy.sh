#!/usr/bin/env bash
# Deploy awesome-mcp.xyz (Vercel project "awesome-mcp-landing").
#
# The homepage is public/index.html; the other public pages stay on the
# Railway app and are proxied by vercel.json. Deploy from main after every
# release that changes public/index.html, or the live homepage drifts from
# what the product does.
#
#   landing/deploy.sh          # preview deployment
#   landing/deploy.sh --prod   # production (awesome-mcp.xyz)
set -euo pipefail

repo="$(cd "$(dirname "$0")/.." && pwd)"
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT

cp "$repo/landing/vercel.json" "$repo/landing/robots.txt" "$repo/landing/sitemap.xml" \
   "$repo/landing/BingSiteAuth.xml" "$repo/landing/llms.txt" "$out/"
cp "$repo/public/index.html" "$repo/public/favicon.ico" "$repo/public/favicon.svg" \
   "$repo/public/apple-touch-icon.png" "$repo/public/og-image.png" "$out/"

scope="${VERCEL_SCOPE:-developers-8090s-projects}"
vercel link --yes --cwd "$out" --scope "$scope" --project awesome-mcp-landing >/dev/null
vercel deploy --yes --cwd "$out" --scope "$scope" "$@"
