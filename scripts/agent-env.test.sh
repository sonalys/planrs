#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"
bash "$repo_root/scripts/web-install.sh"
(cd "$repo_root/web" && bun test scripts/agent-env.test.ts)

tmp="$(mktemp -d "${TMPDIR:-/tmp}/planrs-agent-env-test.XXXXXX")"
export GIT_CONFIG_GLOBAL=/dev/null
export GIT_CONFIG_SYSTEM=/dev/null
holder_pids=()
cleanup() {
  local p
  for p in "${holder_pids[@]}"; do
    kill "$p" 2>/dev/null || true
    wait "$p" 2>/dev/null || true
  done
  rm -rf "$tmp"
}
trap cleanup EXIT

fail=0
assert_eq() {
  local name=$1 got=$2 want=$3
  if [[ $got != "$want" ]]; then
    printf 'FAIL [%s]: got %q, want %q\n' "$name" "$got" "$want" >&2
    fail=1
  fi
}

assert_contains() {
  local name=$1 haystack=$2 needle=$3
  if [[ $haystack != *"$needle"* ]]; then
    printf 'FAIL [%s]: expected %q to contain %q\n' "$name" "$haystack" "$needle" >&2
    fail=1
  fi
}
mini_main="$tmp/main"
mini_wt="$mini_main/.worktrees/wt-demo"
mini_docs_wt="$mini_main/.worktrees/docs"
deploy="$tmp/deployments"
mkdir -p "$mini_main/scripts" "$mini_main/docs" "$deploy"
cp "$repo_root/scripts/agent-env.sh" "$mini_main/scripts/agent-env.sh"
cp "$repo_root/scripts/agent-session.sh" "$mini_main/scripts/agent-session.sh"
chmod +x "$mini_main/scripts/agent-env.sh" "$mini_main/scripts/agent-session.sh"
printf '# top-level docs dir\n' >"$mini_main/docs/README.md"
ln -s "$repo_root/web" "$mini_main/web"

git -C "$mini_main" init -q -b main
git -C "$mini_main" config user.email "test@example.com"
git -C "$mini_main" config user.name "Test"
git -C "$mini_main" add scripts/agent-env.sh scripts/agent-session.sh docs/README.md
git -C "$mini_main" commit -q -m "base"
mkdir -p "$mini_main/.worktrees"
git -C "$mini_main" worktree add -q -b wt-demo "$mini_wt"
git -C "$mini_main" worktree add -q -b docs "$mini_docs_wt"
ln -s "$repo_root/web" "$mini_wt/web"
ln -s "$repo_root/web" "$mini_docs_wt/web"
lock_file="$deploy/wt-demo.lock"
pages_file="$deploy/wt-demo.pages.json"
creds_file="$deploy/wt-demo.credentials"
env_file="$deploy/wt-demo.env"

(exec 9>>"$lock_file"; flock 9; exec sleep 30) &
holder_pid=$!
holder_pids+=("$holder_pid")
for _ in {1..50}; do
  if ! flock -n "$lock_file" true 2>/dev/null; then
    break
  fi
  sleep 0.05
done

cat >"$creds_file" <<'EOF'
USERNAME=admin
PASSWORD=testpassword123
EOF
chmod 600 "$creds_file"

cat >"$pages_file" <<'EOF'
{
  "url": "http://localhost:5173/",
  "defaultPage": "http://localhost:5173/#/p/welcome-1",
  "pages": [
    { "id": "welcome-1", "title": "Welcome to planrs", "topLevel": true },
    { "id": "tour-1", "title": "Feature tour", "topLevel": true }
  ]
}
EOF

cat >"$env_file" <<EOF
STATE=ready
SUPERVISOR_PID=999999
SUPERVISOR_START=12345
SUPERVISOR_LOCK=$lock_file
REAPER_PID=999998
STEP=
STEP_PID=
WORKTREE=$mini_wt
APP_PORT=3123
WEB_PORT=5173
DB_PORT=5555
OTEL_PORT=4444
WEB_HOST=localhost
WEB_URL=http://localhost:5173/
SESSION_COOKIE=planrs_session_5173
PREVIEW_ID=wt-demo-1
PAGES_FILE=$pages_file
DATABASE_URL=postgres://planrs:planrs@127.0.0.1:5555/planrs
PG_CONTAINER=wt-demo-pg
BACKEND_BIN=$deploy/wt-demo.planrs
BACKEND_PID=999997
VITE_PID=999996
OTEL_PID=999995
OTEL_DB=$deploy/wt-demo.otel.db
EOF
status_out="$(PLANRS_AGENT_DEPLOY_DIR="$deploy" "$mini_main/scripts/agent-env.sh" status --worktree wt-demo)"
assert_eq "status across PID namespace via --worktree slug" "$status_out" "running http://localhost:5173/"
status_eq_out="$(PLANRS_AGENT_DEPLOY_DIR="$deploy" "$mini_main/scripts/agent-env.sh" status --worktree=wt-demo)"
assert_eq "status via --worktree=slug" "$status_eq_out" "running http://localhost:5173/"
docs_rc=0
docs_out="$(cd "$mini_main" && PLANRS_AGENT_DEPLOY_DIR="$deploy" ./scripts/agent-env.sh status --worktree docs)" || docs_rc=$?
assert_eq "slug matching top-level dir resolves worktree (not exit 2)" "$docs_rc" "1"
assert_eq "slug matching top-level dir reports stopped status" "$docs_out" "stopped"
wait_out="$(PLANRS_AGENT_DEPLOY_DIR="$deploy" "$mini_main/scripts/agent-env.sh" wait --worktree wt-demo --page "Feature tour")"
assert_contains "wait prints ready localhost URL" "$wait_out" "ready http://localhost:5173/"
assert_contains "wait prints credentials" "$wait_out" "username: admin"
assert_contains "wait prints vite localhost:5173" "$wait_out" "vite 999996 (localhost:5173)"
assert_contains "wait prints offline target page" "$wait_out" "page: http://localhost:5173/#/p/tour-1"
down_rc=0
down_err="$(PLANRS_AGENT_DEPLOY_DIR="$deploy" "$mini_main/scripts/agent-env.sh" down --worktree wt-demo 2>&1)" || down_rc=$?
assert_eq "cross-namespace down exits non-zero" "$down_rc" "1"
assert_contains "cross-namespace down explains sandbox refusal" "$down_err" "outside the sandbox"
assert_eq "cross-namespace down preserves env file" "$(test -f "$env_file" && echo yes || echo no)" "yes"

reload_xns_rc=0
reload_xns_err="$(PLANRS_AGENT_DEPLOY_DIR="$deploy" "$mini_main/scripts/agent-env.sh" reload --worktree wt-demo 2>&1)" || reload_xns_rc=$?
assert_eq "cross-namespace reload exits non-zero" "$reload_xns_rc" "1"
assert_contains "cross-namespace reload explains sandbox refusal" "$reload_xns_err" "outside the sandbox"

rebuild_xns_rc=0
rebuild_xns_err="$(PLANRS_AGENT_DEPLOY_DIR="$deploy" "$mini_main/scripts/agent-env.sh" up --rebuild --worktree wt-demo 2>&1)" || rebuild_xns_rc=$?
assert_eq "live up --rebuild delegates to reload (not silent noop)" "$rebuild_xns_rc" "1"
assert_contains "live up --rebuild explains sandbox refusal across namespace" "$rebuild_xns_err" "outside the sandbox"

bad_reload_rc=0
PLANRS_AGENT_DEPLOY_DIR="$deploy" "$mini_main/scripts/agent-env.sh" reload --bogus >/dev/null 2>&1 || bad_reload_rc=$?
assert_eq "reload rejects unknown flag" "$bad_reload_rc" "2"

bad_shot_rc=0
PLANRS_AGENT_DEPLOY_DIR="$deploy" "$mini_main/scripts/agent-env.sh" shot --page "Welcome" --route "#/notifications" >/dev/null 2>&1 || bad_shot_rc=$?
assert_eq "shot rejects --page and --route together" "$bad_shot_rc" "2"

bad_user_rc=0
PLANRS_AGENT_DEPLOY_DIR="$deploy" "$mini_main/scripts/agent-env.sh" user >/dev/null 2>&1 || bad_user_rc=$?
assert_eq "user without username exits 2" "$bad_user_rc" "2"
bad_down_rc=0
PLANRS_AGENT_DEPLOY_DIR="$deploy" "$mini_main/scripts/agent-env.sh" down wt-demo >/dev/null 2>&1 || bad_down_rc=$?
assert_eq "down rejects bare positional arg" "$bad_down_rc" "2"

bad_status_rc=0
PLANRS_AGENT_DEPLOY_DIR="$deploy" "$mini_main/scripts/agent-env.sh" status --bogus >/dev/null 2>&1 || bad_status_rc=$?
assert_eq "status rejects unknown flag" "$bad_status_rc" "2"
caller_sub="$tmp/caller-dir"
mkdir -p "$caller_sub"
run_out="$(cd "$caller_sub" && PLANRS_AGENT_DEPLOY_DIR="$deploy" "$mini_main/scripts/agent-env.sh" run --worktree wt-demo -- sh -c 'printf "%s|%s|%s" "$PWD" "$1" "${PLANRS_AGENT_ENV_CALLER_DIR:-unset}"' _ --worktree)"
assert_eq "run preserves caller dir, args after --, and unsets caller env var" "$run_out" "$caller_sub|--worktree|unset"
bad_rc=0
PLANRS_AGENT_DEPLOY_DIR="$deploy" "$mini_main/scripts/agent-env.sh" status --worktree does-not-exist >/dev/null 2>&1 || bad_rc=$?
assert_eq "unknown worktree exits 2" "$bad_rc" "2"
cat >"$deploy/stale-wt.env" <<EOF
STATE=ready
SUPERVISOR_PID=999991
SUPERVISOR_LOCK=$deploy/stale-wt.lock
WEB_PORT=5174
EOF
touch "$deploy/stale-wt.lock"

missing_lock="$deploy/does-not-exist.lock"
probe_out="$(
  env -i PATH="$PATH" PLANRS_AGENT_DEPLOY_DIR="$deploy" bash -c '
    set -euo pipefail
    deploy="$PLANRS_AGENT_DEPLOY_DIR"
    env_file="$deploy/probe.env"
    claimed=""
    eval "$(sed -n "/^lock_held()/,/^}/p" "$1")"
    eval "$(sed -n "/^other_preview_live()/,/^}/p" "$1")"
    eval "$(sed -n "/^load_claimed()/,/^}/p" "$1")"
    eval "$(sed -n "/^is_claimed()/,/^}/p" "$1")"
    eval "$(sed -n "/^pick_port()/,/^}/p" "$1")"
    if lock_held "$2"; then
      echo "MISSING_HELD"
    else
      echo "MISSING_FREE"
    fi
    load_claimed
    pick_port 5173 chosen
    printf "%s\n" "$chosen"
  ' _ "$mini_main/scripts/agent-env.sh" "$missing_lock"
)"
assert_contains "lock_held returns false on missing file" "$probe_out" "MISSING_FREE"
assert_eq "lock_held does not create missing file" "$(test -e "$missing_lock" && echo yes || echo no)" "no"
port_probe="$(printf '%s\n' "$probe_out" | tail -n1)"
assert_eq "live wt-demo claims 5173 so second preview skips it" "$([[ $port_probe != 5173 ]] && echo skipped || echo collided)" "skipped"
if [[ -z $(ss -Hltn "( sport = :5174 )" 2>/dev/null) ]]; then
  assert_eq "stale unlocked preview does not block 5174" "$port_probe" "5174"
fi
fake_bin="$tmp/fake-bin"
mkdir -p "$fake_bin"
cat >"$fake_bin/bun" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$@"
EOF
chmod +x "$fake_bin/bun"
session_args_out="$(PATH="$fake_bin:$PATH" PLANRS_AGENT_DEPLOY_DIR="$deploy" "$mini_wt/scripts/agent-session.sh" --demo)"
assert_contains "agent-session.sh passes SESSION_COOKIE" "$session_args_out" "planrs_session_5173"
assert_contains "agent-session.sh passes --write-pages" "$session_args_out" "$deploy/wt-demo.pages.json"
kill "$holder_pid" 2>/dev/null || true
wait "$holder_pid" 2>/dev/null || true
holder_pids=()
stopped_rc=0
stopped_out="$(PLANRS_AGENT_DEPLOY_DIR="$deploy" "$mini_main/scripts/agent-env.sh" status --worktree wt-demo)" || stopped_rc=$?
assert_eq "released lock exits non-zero" "$stopped_rc" "1"
assert_eq "released lock reports stopped" "$stopped_out" "stopped"

reload_stopped_rc=0
reload_stopped_err="$(PLANRS_AGENT_DEPLOY_DIR="$deploy" "$mini_main/scripts/agent-env.sh" reload --worktree wt-demo 2>&1)" || reload_stopped_rc=$?
assert_eq "reload when stopped exits non-zero" "$reload_stopped_rc" "1"
assert_contains "reload when stopped explains no preview" "$reload_stopped_err" "no preview running"

fake_sup_lock="$deploy/wt-demo.reload.lock"
fake_build_log="$deploy/wt-demo.build-server.log"
printf 'error[E0425]: simulated compile error\n' >"$fake_build_log"
(
  cd "$mini_wt"
  exec bash -c '
    set -euo pipefail
    env_file=$1 lock=$2
    exec 9>>"$lock"
    flock 9
    gen=0
    write_state() {
      cat >"$env_file.tmp" <<EOF
STATE=$1
RELOAD_GEN=$gen
RELOAD_ERROR=$2
SUPERVISOR_PID=$$
SUPERVISOR_LOCK=$lock
WORKTREE=$PWD
WEB_URL=http://localhost:5173/
EOF
      mv -f "$env_file.tmp" "$env_file"
    }
    trap "gen=\$((gen + 1)); write_state ready \"\"" USR1
    trap "gen=\$((gen + 1)); write_state ready server" USR2
    write_state ready ""
    while :; do
      sleep 5 &
      wait $! 2>/dev/null || true
    done
  ' "$mini_wt/scripts/agent-env.sh" "$env_file" "$fake_sup_lock"
) &
fake_sup_pid=$!
holder_pids+=("$fake_sup_pid")
for _ in {1..50}; do
  if [[ -f $env_file ]] && grep -q "SUPERVISOR_PID=$fake_sup_pid" "$env_file" 2>/dev/null; then
    break
  fi
  sleep 0.05
done
reload_ok_out="$(PLANRS_AGENT_DEPLOY_DIR="$deploy" "$mini_main/scripts/agent-env.sh" reload --worktree wt-demo)"
assert_eq "live reload signals supervisor and reports reloaded URL" "$reload_ok_out" "reloaded http://localhost:5173/"

reload_fail_rc=0
reload_fail_err="$(PLANRS_AGENT_DEPLOY_DIR="$deploy" "$mini_main/scripts/agent-env.sh" reload --no-cache --worktree wt-demo 2>&1)" || reload_fail_rc=$?
assert_eq "live reload build error exits non-zero" "$reload_fail_rc" "1"
assert_contains "live reload build error reports server build" "$reload_fail_err" "failed: server build"
assert_contains "live reload build error tails build log" "$reload_fail_err" "simulated compile error"

kill "$fake_sup_pid" 2>/dev/null || true
wait "$fake_sup_pid" 2>/dev/null || true
holder_pids=()

if ((fail)); then
  exit 1
fi
echo "agent-env script tests passed."
