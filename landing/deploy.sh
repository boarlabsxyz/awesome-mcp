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

# <lastmod> for each sitemap URL: the last commit to the file the page is made
# from, so it moves only when the page does (a date that never moves, or moves
# every deploy, teaches crawlers to ignore it).
lastmod() { git -C "$repo" log -1 --format=%cs -- "$@"; }
source_of() {
  case "$1" in
    https://awesome-mcp.xyz/) echo public/index.html ;;
    https://awesome-mcp.xyz/integrations*) echo public/integrations.html src/website/integrationPages.ts ;;
    https://awesome-mcp.xyz/*) echo "public/${1#https://awesome-mcp.xyz/}.html" ;;
  esac
}
while IFS= read -r line; do
  if [[ $line =~ \<loc\>([^<]+)\</loc\>\</url\> ]]; then
    # shellcheck disable=SC2046 # word-split on purpose: one argument per file
    date="$(lastmod $(source_of "${BASH_REMATCH[1]}"))"
    [[ -n $date ]] && line="${line/<\/loc><\/url>/</loc><lastmod>$date</lastmod></url>}"
  fi
  printf '%s\n' "$line"
done < "$repo/landing/sitemap.xml" > "$out/sitemap.xml"

scope="${VERCEL_SCOPE:-developers-8090s-projects}"
vercel link --yes --cwd "$out" --scope "$scope" --project awesome-mcp-landing >/dev/null
vercel deploy --yes --cwd "$out" --scope "$scope" "$@"
