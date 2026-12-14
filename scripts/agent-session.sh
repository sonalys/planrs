#!/usr/bin/env bash
set -euo pipefail
umask 077

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"

for arg; do
  case $arg in
    -h | --help)
      echo "Usage: scripts/agent-session.sh [--demo] [--page TITLE] [--user NAME]"
      exit 0
      ;;
  esac
done

status=$(bash scripts/agent-env.sh status || true)
case $status in
  running\ *) ;;
  starting)
    echo "failed: the preview is still starting; run bash scripts/agent-env.sh wait first" >&2
    exit 1
    ;;
  *)
    echo "failed: no preview running; start it with bash scripts/agent-env.sh up" >&2
    exit 1
    ;;
esac

deploy_dir=${PLANRS_AGENT_DEPLOY_DIR:-/tmp/opencode/deployments}
deploy=$deploy_dir/$(basename "$root")
session_cookie=session
if [[ -r $deploy.env ]]; then
  env_cookie=$(sed -n 's/^SESSION_COOKIE=//p' "$deploy.env" | head -n1)
  [[ -z $env_cookie ]] || session_cookie=$env_cookie
fi
exec env -C "$root/web" \
  -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
  bun --tsconfig-override=./tsconfig.app.json run ./scripts/agent-session.ts \
  --url "${status#running }" \
  --cookie-name "$session_cookie" \
  --write-pages "$deploy.pages.json" \
  --credentials "$deploy.credentials" \
  --cookies "$deploy.cookies" \
  --log "$deploy.session.log" \
  "$@"
