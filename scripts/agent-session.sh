#!/usr/bin/env bash
# A signed-in session on this checkout's preview in one command, over the
# API only, so an agent needs at most one browser call instead of filling
# the setup form and clicking through the app.
#
#   scripts/agent-session.sh [--demo] [--user NAME]
#
# Needs a preview from `scripts/agent-env.sh up`. On a fresh database it
# creates the administrator (`admin` unless --user names another) with a
# random password; afterwards it signs in with the same credentials. They
# are kept in /tmp/opencode/deployments/<checkout>.credentials, and the
# session cookie in <checkout>.cookies for `curl -b <jar> "$WEB_URL/api/..."`.
# Both are removed with the preview's database. `--demo` adds the demo
# content when the workspace has no pages, with the app's own seed code
# (web/scripts/agent-session.ts) writing through GraphQL.
#
# It prints two lines: `signed in as <user> at <url> (cookies: <jar>,
# credentials: <file>)`, and `browser: <snippet>`, a Code Mode snippet to
# paste into `execute` that opens a signed-in tab on the welcome page (or
# the app) and returns its id. On failure it prints `failed: <step>` and the
# end of the session log.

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

deploy=/tmp/opencode/deployments/$(basename "$root")
# The app's tsconfig gives the script the `@/` imports of the web code. The
# preview is on loopback; a proxy from the environment must not see it.
cd web
exec env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
  bun --tsconfig-override=./tsconfig.app.json run ./scripts/agent-session.ts \
  --url "${status#running }" \
  --credentials "$deploy.credentials" \
  --cookies "$deploy.cookies" \
  --log "$deploy.session.log" \
  "$@"
