#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"

reuse=0
keep=0
out_dir="$root/docs/screenshots"
width=1440
height=900

while (($#)); do
  case $1 in
    --reuse) reuse=1 ;;
    --keep) keep=1 ;;
    --out)
      out_dir=${2:?--out needs a directory}
      shift
      ;;
    --width)
      width=${2:?--width needs pixels}
      shift
      ;;
    --height)
      height=${2:?--height needs pixels}
      shift
      ;;
    -h | --help)
      printf 'Usage: %s [--reuse] [--keep] [--out DIR] [--width N] [--height N]\n' "$0"
      exit 0
      ;;
    *)
      printf 'failed: unknown option %s\n' "$1" >&2
      exit 2
      ;;
  esac
  shift
done

started_preview=0
supervisor_pid=''

cleanup() {
  if ((started_preview && !keep)); then
    bash "$root/scripts/agent-env.sh" down >/dev/null 2>&1 || true
    if [[ -n $supervisor_pid ]]; then
      wait "$supervisor_pid" 2>/dev/null || true
    fi
  fi
}
trap cleanup EXIT

if ((reuse)); then
  bash "$root/scripts/agent-env.sh" status >/dev/null
else
  bash "$root/scripts/agent-env.sh" down >/dev/null 2>&1 || true
  setsid bash "$root/scripts/agent-env.sh" up --fresh --empty </dev/null >/dev/null 2>&1 &
  supervisor_pid=$!
  started_preview=1
  bash "$root/scripts/agent-env.sh" wait >/dev/null
fi

name=$(basename "$root")
deploy=${PLANRS_AGENT_DEPLOY_DIR:-/tmp/opencode/deployments}
env_file="$deploy/$name.env"
cookies_file="$deploy/$name.cookies"

web_url=$(sed -n 's/^WEB_URL=//p' "$env_file" | head -n1)
cookie_name=$(sed -n 's/^SESSION_COOKIE=//p' "$env_file" | head -n1)

if [[ -z $web_url || ! -r $cookies_file ]]; then
  echo "failed: preview metadata missing in $deploy" >&2
  exit 1
fi

manifest=$(
  env -C "$root/web" \
    -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
    bun --tsconfig-override=./tsconfig.app.json run ./scripts/readme-showcase.ts \
    --url "$web_url" \
    --cookies "$cookies_file" \
    --cookie-name "${cookie_name:-session}" \
    --theme "$root/themes/apple-glass/theme.json"
)

README_MANIFEST="$manifest" \
  README_OUT_DIR="$out_dir" \
  README_WIDTH="$width" \
  README_HEIGHT="$height" \
  env -C "$root/web" \
  -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
  node ./scripts/readme-shots.mjs
