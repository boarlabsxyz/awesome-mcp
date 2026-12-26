#!/usr/bin/env bash
# Deploy awesome-mcp.xyz (Vercel project "awesome-mcp-landing").
#
# The homepage is public/index.html; the other public pages stay on the
# Railway app and are proxied by vercel.json. Production deploys run on every
# release: deploy-prod.yml calls deploy-landing.yml after the Railway deploy,
# because a homepage that only a person remembered to deploy drifted from main
# for a week after a release (the privacy wording fixed in #299).
#
#   landing/deploy.sh          # preview deployment, from the working tree
#   landing/deploy.sh --prod   # production (awesome-mcp.xyz), from HEAD
#
# middleware.js (markdown for agents, JSON 404s under /api/) and 404.html ship
# with the pages; --prod checks both on the live domain too.
#
# Auth: VERCEL_TOKEN when it is set (CI), otherwise the CLI's own login.
# Scope: VERCEL_SCOPE, default developers-8090s-projects.
set -euo pipefail

prod=false
for arg in "$@"; do
  case "$arg" in
    --prod) prod=true ;;
    *) echo "usage: landing/deploy.sh [--prod]" >&2; exit 2 ;;
  esac
done

repo="$(cd "$(dirname "$0")/.." && pwd)"
site="https://awesome-mcp.xyz"
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT

landing_files=(landing/vercel.json landing/middleware.js landing/404.html landing/robots.txt landing/sitemap.xml landing/BingSiteAuth.xml landing/llms.txt)
public_files=(public/index.html public/favicon.ico public/favicon.svg public/apple-touch-icon.png public/og-image.png)

# Production ships a commit, not whatever is on someone's disk: what is live
# must be something main can reproduce.
if $prod && ! git -C "$repo" diff --quiet HEAD -- "${landing_files[@]}" "${public_files[@]}"; then
  echo "deploy.sh --prod: uncommitted changes to the landing files; commit them first." >&2
  git -C "$repo" status --short -- "${landing_files[@]}" "${public_files[@]}" >&2
  exit 1
fi

# The sitemap dates below come from git history. In a shallow clone every file
# would date from the one fetched commit, and crawlers would be told every page
# changed today.
if [[ "$(git -C "$repo" rev-parse --is-shallow-repository)" == true ]]; then
  echo "deploy.sh: shallow clone; the sitemap <lastmod> dates need full history (fetch-depth: 0)." >&2
  exit 1
fi

for f in "${landing_files[@]}" "${public_files[@]}"; do cp "$repo/$f" "$out/"; done

# <lastmod> for each sitemap URL: the last commit to the file the page is made
# from, so it moves only when the page does (a date that never moves, or moves
# every deploy, teaches crawlers to ignore it).
lastmod() { git -C "$repo" log -1 --format=%cs -- "$@"; }
source_of() {
  case "$1" in
    "$site/") echo public/index.html ;;
    "$site/integrations"*) echo public/integrations.html src/website/integrationPages.ts ;;
    "$site/"*) echo "public/${1#"$site/"}.html" ;;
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
auth=()
[[ -n "${VERCEL_TOKEN:-}" ]] && auth=(--token "$VERCEL_TOKEN")
deploy_args=(--yes --cwd "$out" --scope "$scope")
$prod && deploy_args+=(--prod)

vercel link --yes --cwd "$out" --scope "$scope" --project awesome-mcp-landing ${auth[@]+"${auth[@]}"} >/dev/null
# ${auth[@]+...}: an empty array is "unbound" under set -u in macOS bash 3.2.
url="$(vercel deploy "${deploy_args[@]}" ${auth[@]+"${auth[@]}"})"
echo "deployed: $url"
$prod || exit 0

# A deploy that answers success but leaves the old files live is what this
# script exists to prevent, so read every shipped file back from the domain.
# Vercel serves them byte for byte; cleanUrls serves index.html at /.
fetched="$(mktemp)"
mismatched=()
for f in "$out"/*; do
  name="$(basename "$f")"
  # Config and code are not served; 404.html is checked below, at a missing path.
  [[ $name == vercel.json || $name == middleware.js || $name == 404.html ]] && continue
  path="/$name"
  [[ $name == index.html ]] && path="/"
  ok=false
  for _ in $(seq 1 12); do
    if curl -fsS --max-time 20 -o "$fetched" "$site$path" && cmp -s "$fetched" "$f"; then
      ok=true; break
    fi
    sleep 5
  done
  $ok || mismatched+=("$path")
done

# The 404 page, and middleware.js: an agent asking for markdown gets markdown,
# a browser still gets HTML, and the homepage tells caches the two differ.
missing="/__deploy-check-$(git -C "$repo" rev-parse --short HEAD)"
ok=false
for _ in $(seq 1 12); do
  status="$(curl -sS --max-time 20 -o "$fetched" -w '%{http_code}' "$site$missing" || true)"
  if [[ $status == 404 ]] && cmp -s "$fetched" "$out/404.html"; then ok=true; break; fi
  sleep 5
done
$ok || mismatched+=("$missing (the 404 page)")

# The status matters: the middleware's own 404 and 502 are markdown too. The
# markdown comes from the app's /index.md, and deploy.yml starts the Railway
# rollout with --detach, so the new app may not be live yet: wait up to 10
# minutes for it, and fail the release if it never comes up.
ok=false
for _ in $(seq 1 60); do
  md="$(curl -sS --max-time 20 -o /dev/null -w '%{http_code} %{content_type}' -H 'Accept: text/markdown' "$site/" || true)"
  html_vary="$(curl -sS --max-time 20 -o /dev/null -D - -H 'Accept: text/html' "$site/" | tr -d '\r' | grep -i '^vary:' || true)"
  if [[ $md == "200 text/markdown"* && $html_vary == *[Aa]ccept* ]]; then ok=true; break; fi
  sleep 10
done
$ok || mismatched+=("/ (200 markdown for Accept: text/markdown, got: ${md:-no answer}; Vary: Accept on HTML, got: ${html_vary:-none})")
rm -f "$fetched"

if ((${#mismatched[@]})); then
  echo "deploy.sh: $site still serves something else at: ${mismatched[*]}" >&2
  exit 1
fi
echo "verified: $site serves this commit's $(git -C "$repo" rev-parse --short HEAD) landing files"
