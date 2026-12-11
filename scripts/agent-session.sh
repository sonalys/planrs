#!/usr/bin/env bash
# A signed-in session on this checkout's running preview, over the API only.
# `scripts/agent-env.sh up` already does this and `wait` prints the target
# `page: <url>` line, so this is for a session of a different shape on a
# running preview.
#
#   scripts/agent-session.sh [--demo] [--page TITLE] [--user NAME]
#
# It reuses the session in the cookie jar, or signs in with the stored
# credentials, or on a fresh database creates the administrator (`admin`
# unless --user names another) with a random password. They are kept in
# /tmp/opencode/deployments/<checkout>.credentials, and the session cookie
# in <checkout>.cookies for `curl -b <jar> "$WEB_URL/api/..."`; both go with
# the preview's database. `--demo` adds the demo content when the workspace
# has no pages, with the app's own seed code (web/scripts/agent-session.ts)
# writing through GraphQL.
#
# It prints two lines: `signed in as <user> at <url> (cookies: <jar>,
# credentials: <file>)`, and `page: <url>`, the target URL for the welcome page
# or the page --page names (case and a leading icon do not matter). On failure
# it prints `failed: <step>` and the end of the session log.

set -euo pipefail
umask 077

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"

for arg; do
  case $arg in
    -h | --help)
      sed -n '2,/^$/{s/^# \{0,1\}//;p}' "${BASH_SOURCE[0]}"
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
# The app's tsconfig gives the script the `@/` imports of the web code. The
# preview is on loopback; a proxy from the environment must not see it.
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
