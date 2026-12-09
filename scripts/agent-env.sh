#!/usr/bin/env bash
# A signed-in preview of this checkout in three calls: a Postgres container
# of its own, this checkout's server binary and WASM core, Vite on a
# loopback address of its own, an administrator, and the demo content. It
# automates "Run the real app" in docs/agents/frontend-browser-testing.md.
#
#   scripts/agent-env.sh up [--empty] [--fresh] [--rebuild] [--otlp-forward URL]
#   scripts/agent-env.sh wait [--page TITLE] [--timeout SECONDS]
#   scripts/agent-env.sh shot [--page TITLE] [--out FILE] [--width N]
#                             [--height N] [--full]
#   scripts/agent-env.sh blocks [--page TITLE]
#   scripts/agent-env.sh mark
#   scripts/agent-env.sh inspect [digest|errors|http|sql|auth|ws|crdt|cache|
#                                 automation|plugins|audit|frontend|traces|
#                                 logs|metrics|trace ID|span ID|
#                                 baseline save NAME|diff NAME|query SQL] [flags]
#   scripts/agent-env.sh run -- <command...>
#   scripts/agent-env.sh status
#   scripts/agent-env.sh down
#
# 1. `up` is a foreground supervisor, safe to run at any time without
#    checking anything first. Launch it with the OpenCode shell tool's
#    `background: true`, `workdir` at the checkout root, and no `timeout` (a
#    timeout stops it); it then shows as a background task the user can
#    close. It builds and starts everything on free ports, signs in
#    (creating the administrator on a fresh database), and adds the demo
#    content unless `--empty`. It prints `ready <url>`, `env: <file>`,
#    `username: <name>`, `password: <password>`, `containers: <names>`,
#    `pids: supervisor <pid>, backend <pid> (<addr>), vite <pid> (<addr>),
#    reaper <pid>`, and how to stop it, or `failed: <step>` and the end of
#    that step's log. When a preview of this checkout is already running,
#    it starts nothing and prints what `wait` prints.
# 2. `wait` blocks until the preview is ready and prints the same `ready`,
#    `env`, `username`, `password`, `containers`, and `pids` lines, then
#    `browser: <snippet>`, a Code Mode snippet that opens a signed-in tab on
#    the welcome page, or on the page `--page` names (case and a leading
#    icon do not matter).
# 3. Paste the snippet into `execute`; it returns the tab's id.
#
# Without the in-app browser tools, `shot` replaces step 3: it opens the
# page in headless Chromium (the repo's Playwright), signed in with this
# preview's session, waits for its content, and prints `screenshot <path>
# (<title>, <w>x<h>)`, by default for a PNG in /tmp/opencode/deployments.
# `blocks` prints a page's blocks from the stored document, for example
# `blocks: text×10, checklist, view(canvas)`. Both fail at once when no
# preview is running.
#
# Closing the task, killing it, or `down` removes everything it started:
# the backend, Vite, the container, and this checkout's files in
# /tmp/opencode/deployments (env file, credentials, cookie jar, logs,
# screenshots, and the server binary). A detached reaper finishes the cleanup when the
# supervisor is killed before it can. Only a failed `up` leaves its logs, to
# be read; the next `up` overwrites them. Each start therefore begins with an
# empty database; `--fresh` also discards a container left behind (by a
# reboot, say). `--rebuild` regenerates the WASM core even when it looks
# current. `status` prints `running <url>`, `starting`, `stopping`, or
# `stopped`.
#
# Only what the env file records, verified by its command line, is ever
# stopped.

set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
script=$root/scripts/$(basename "${BASH_SOURCE[0]}")
caller_dir=$PWD
cd "$root"

name=$(basename "$root")
if [[ ! $name =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]]; then
  echo "failed: checkout directory name '$name' cannot name a container" >&2
  exit 1
fi

deploy=/tmp/opencode/deployments
env_file=$deploy/$name.env
container=$name-pg
backend_bin=$deploy/$name.planrs
supervisor_log=$deploy/$name.agent-env.log
reaper_log=$deploy/$name.reaper.log
# Written by the session step; they only open this database.
credentials_file=$deploy/$name.credentials
cookie_jar=$deploy/$name.cookies
pg_log=$deploy/$name.pg.log
install_log=$deploy/$name.install.log
build_server_log=$deploy/$name.build-server.log
build_wasm_log=$deploy/$name.build-wasm.log
backend_log=$deploy/$name.backend.log
vite_log=$deploy/$name.vite.log
otel_db=$deploy/$name.otel.db
otel_log=$deploy/$name.otel.log
session_log=$deploy/$name.session.log
shot_log=$deploy/$name.shot.log
preview_logs=("$supervisor_log" "$reaper_log" "$pg_log" "$install_log"
  "$build_server_log" "$build_wasm_log" "$backend_log" "$vite_log"
  "$otel_log" "$session_log" "$shot_log")

# The session logic (web/scripts/agent-session.ts), run by bun with the
# app's tsconfig so its `@/` imports resolve. The preview is on loopback; a
# proxy from the environment must not see it.
session_cmd=(env -C "$root/web"
  -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY
  bun --tsconfig-override=./tsconfig.app.json run ./scripts/agent-session.ts
  --credentials "$credentials_file" --cookies "$cookie_jar" --log "$session_log")

# Ephemeral per-worktree OTLP/HTTP JSON receiver and progressive-disclosure
# query CLI (DR-0088).
otel_cmd=(env -C "$root/web"
  -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY
  bun run ./scripts/agent-otel.ts)

docker=docker
command -v docker >/dev/null 2>&1 || docker=podman

usage() {
  sed -n '2,/^$/{s/^# \{0,1\}//;p}' "${BASH_SOURCE[0]}"
}

# --- Output -----------------------------------------------------------------

# The supervisor's only output, kept in its log too so `wait` can repeat it.
say() {
  printf '%s\n' "$*" 2>/dev/null || true
  printf '%s\n' "$*" >>"$supervisor_log" 2>/dev/null || true
}

fail() { # step [log]
  # Teardown keeps the logs of a failure, to be read.
  failed=1
  {
    printf 'failed: %s\n' "$1"
    if [[ -n ${2:-} && -s $2 ]]; then
      tail -n 20 "$2"
    fi
  } | tee -a "$supervisor_log" >&2 2>/dev/null || true
  exit 1
}

# --- Env file ---------------------------------------------------------------

declare -A E=()

read_env() {
  E=()
  [[ -f $env_file ]] || return 1
  local line
  while IFS= read -r line || [[ -n $line ]]; do
    if [[ $line =~ ^([A-Z_][A-Z0-9_]*)=(.*)$ ]]; then
      E[${BASH_REMATCH[1]}]=${BASH_REMATCH[2]}
    fi
  done <"$env_file"
  return 0
}

state=starting app_port='' web_port='' db_port='' otel_port='' web_host='' web_url=''
database_url='' pg_container='' backend_pid='' vite_pid='' otel_pid=''
supervisor_start='' reaper_pid='' step='' step_pid=''

write_env() {
  local tmp=$env_file.tmp.$$
  cat >"$tmp" <<EOF
STATE=$state
SUPERVISOR_PID=$$
SUPERVISOR_START=$supervisor_start
REAPER_PID=$reaper_pid
STEP=$step
STEP_PID=$step_pid
WORKTREE=$root
APP_PORT=$app_port
WEB_PORT=$web_port
DB_PORT=$db_port
OTEL_PORT=$otel_port
WEB_HOST=$web_host
WEB_URL=$web_url
DATABASE_URL=$database_url
PG_CONTAINER=$pg_container
BACKEND_BIN=$backend_bin
BACKEND_PID=$backend_pid
VITE_PID=$vite_pid
OTEL_PID=$otel_pid
OTEL_DB=$otel_db
SUPERVISOR_LOG=$supervisor_log
REAPER_LOG=$reaper_log
PG_LOG=$pg_log
INSTALL_LOG=$install_log
BUILD_SERVER_LOG=$build_server_log
BUILD_WASM_LOG=$build_wasm_log
BACKEND_LOG=$backend_log
VITE_LOG=$vite_log
OTEL_LOG=$otel_log
EOF
  mv -f "$tmp" "$env_file"
}

ready_line() { # url
  echo "ready $1"
  echo "env: $env_file"
}

# The administrator the session step signed in as, from its private
# credentials file.
cred_user='' cred_password=''
read_credentials() {
  cred_user='' cred_password=''
  local line
  [[ -r $credentials_file ]] || return 1
  while IFS= read -r line || [[ -n $line ]]; do
    case $line in
      USERNAME=*) cred_user=${line#USERNAME=} ;;
      PASSWORD=*) cred_password=${line#PASSWORD=} ;;
    esac
  done <"$credentials_file"
  [[ -n $cred_user && -n $cred_password ]]
}

# What a ready preview offers, after its `ready` line, from its env file
# (read into E): who to sign in as, the containers it runs, and the pids of
# its processes, each the leader of the process group `down` stops. Printed,
# never logged: the logs are readable by every user on the host, the
# credentials file only by its owner.
access_lines() {
  if read_credentials; then
    echo "username: $cred_user"
    echo "password: $cred_password"
  fi
  echo "containers: ${E[PG_CONTAINER]:-$container} (postgres on 127.0.0.1:${E[DB_PORT]:-})"
  echo "telemetry: ${E[OTEL_DB]:-$otel_db} (OTLP/HTTP on 127.0.0.1:${E[OTEL_PORT]:-})"
  echo "pids: supervisor ${E[SUPERVISOR_PID]:-}," \
    "backend ${E[BACKEND_PID]:-} (127.0.0.1:${E[APP_PORT]:-})," \
    "vite ${E[VITE_PID]:-} (${E[WEB_HOST]:-}:${E[WEB_PORT]:-})," \
    "otel ${E[OTEL_PID]:-} (127.0.0.1:${E[OTEL_PORT]:-})," \
    "reaper ${E[REAPER_PID]:-}"
}

# --- Processes --------------------------------------------------------------

cmdline() {
  tr '\0' ' ' <"/proc/$1/cmdline" 2>/dev/null || true
}

# The start time of live (not zombie) process $1, in clock ticks since boot;
# with $1 it tells a process from a later one that reuses its pid.
start_of() { # pid
  local line
  local -a f
  [[ ${1:-} =~ ^[0-9]+$ ]] || return 1
  { read -r line <"/proc/$1/stat"; } 2>/dev/null || return 1
  read -ra f <<<"${line##*)}"
  [[ ${f[0]} != Z ]] || return 1
  echo "${f[19]}"
}

# A supervisor of this checkout: this script, running in this checkout, and
# the very process that started at $2 when that is recorded.
is_supervisor() { # pid [start]
  local pid=${1:-} start=${2:-}
  [[ $pid =~ ^[0-9]+$ && $pid != "$$" && -d /proc/$pid ]] || return 1
  if [[ -n $start && $(start_of "$pid" || true) != "$start" ]]; then
    return 1
  fi
  [[ $(readlink "/proc/$pid/cwd" 2>/dev/null) == "$root" ]] || return 1
  [[ $(cmdline "$pid") == *agent-env.sh* ]]
}

live_supervisor() {
  is_supervisor "${E[SUPERVISOR_PID]:-}" "${E[SUPERVISOR_START]:-}"
}

# The pids still running (not zombies) in group $1, or pid $1 alone.
live_pids() { # pid group
  local p ids
  if [[ -n $2 ]]; then
    ids=$(pgrep -g "$1" 2>/dev/null || true)
  else
    ids=$1
  fi
  for p in $ids; do
    local stat
    stat=$(ps -o stat= -p "$p" 2>/dev/null || true)
    if [[ -n $stat && $stat != Z* ]]; then
      echo "$p"
    fi
  done
}

# The kill target for $1: `-$1` for the process group it leads, or `$1`
# alone when it leads none. Prints nothing unless one of those processes is
# alive and has $2 on its command line, so a reused pid is never signalled.
owned_target() { # pid marker
  local pid=${1:-} marker=${2:-} group=1 p own_pgid
  [[ $pid =~ ^[0-9]+$ ]] && ((pid > 1)) || return 0
  [[ -n $marker ]] || return 0
  own_pgid=$(ps -o pgid= -p $$ | tr -d ' ')
  [[ $pid != "$own_pgid" && $pid != "$$" ]] || return 0
  if [[ -z $(pgrep -g "$pid" 2>/dev/null || true) ]]; then
    group=''
  fi
  for p in $(live_pids "$pid" "$group"); do
    if [[ $(cmdline "$p") == *"$marker"* ]]; then
      echo "${group:+-}$pid"
      return 0
    fi
  done
}

any_live() { # target...
  local t
  for t; do
    if [[ $t == -* ]]; then
      [[ -z $(live_pids "${t#-}" 1) ]] || return 0
    else
      [[ -z $(live_pids "$t" '') ]] || return 0
    fi
  done
  return 1
}

# TERM every target at once; KILL what is left after three seconds.
stop_targets() { # target...
  (($#)) || return 0
  kill -TERM -- "$@" 2>/dev/null || true
  for _ in {1..30}; do
    any_live "$@" || return 0
    sleep 0.1
  done
  kill -KILL -- "$@" 2>/dev/null || true
}

step_marker() { # step
  case ${1:-} in
    install) echo "web-install.sh" ;;
    wasm) echo "build:wasm" ;;
    server) echo "session-build.sh" ;;
    session) echo "agent-session.ts" ;;
  esac
}

# This checkout's files in the deployments folder, removed on a clean stop:
# nothing there then looks like a preview that is still running.
forget_preview() {
  rm -f "$env_file" "$credentials_file" "$cookie_jar" "$backend_bin" \
    "$otel_db" "$otel_db-wal" "$otel_db-shm" \
    "${preview_logs[@]}" "$deploy/$name".*.png
}

# Remove this checkout's container, and confirm it is gone: a removal that
# a killed supervisor started may still be in flight. The session
# credentials and cookies go with the database they open.
remove_container() {
  rm -f "$credentials_file" "$cookie_jar"
  for _ in {1..10}; do
    "$docker" rm -f -v "$container" >/dev/null 2>&1 8<&- || true
    "$docker" container inspect "$container" >/dev/null 2>&1 8<&- || return 0
    sleep 0.5
  done
}

# Stop the processes an env file records, all at once.
stop_recorded() {
  local targets=() t
  if [[ -n ${E[WEB_PORT]:-} ]]; then
    t=$(owned_target "${E[VITE_PID]:-}" "--port ${E[WEB_PORT]}")
    [[ -z $t ]] || targets+=("$t")
  fi
  t=$(owned_target "${E[BACKEND_PID]:-}" "${E[BACKEND_BIN]:-$backend_bin}")
  [[ -z $t ]] || targets+=("$t")
  t=$(owned_target "${E[STEP_PID]:-}" "$(step_marker "${E[STEP]:-}")")
  [[ -z $t ]] || targets+=("$t")
  stop_targets "${targets[@]}"
  # Stop the OTLP receiver last so backend shutdown spans flush first.
  t=$(owned_target "${E[OTEL_PID]:-}" "agent-otel.ts")
  if [[ -n $t ]]; then
    stop_targets "$t"
  fi
}

# Remove everything an env file records whose supervisor is gone: its
# processes, this checkout's container, and this checkout's files.
clean_recorded() {
  # Processes first: the backend writes back to the database as it stops.
  stop_recorded
  if [[ ${E[PG_CONTAINER]:-} == "$container" ]]; then
    remove_container
  fi
  forget_preview
}

# Hold the lock every checkout takes to claim a preview or clean one up.
lock_deploy() {
  mkdir -p "$deploy"
  exec 8<"$deploy"
  flock 8
}

# --- Ports and hosts --------------------------------------------------------

slug=$(basename "$root" | cksum | awk '{print $1 % 1000}')
claimed=''

# Ports and hosts recorded by every other checkout's env file.
load_claimed() {
  local f
  claimed=''
  for f in "$deploy"/*.env; do
    [[ -e $f && $f != "$env_file" ]] || continue
    claimed+=$(grep -hE '^(APP_PORT|WEB_PORT|DB_PORT|OTEL_PORT|WEB_HOST)=' "$f" | cut -d= -f2 || true)
    claimed+=$'\n'
  done
}

is_claimed() {
  grep -qxF -- "$1" <<<"$claimed"
}

# The first port from $1 that no listener holds and no env file claims.
pick_port() { # base variable
  local p=$1
  while is_claimed "$p" || [[ -n $(ss -Hltn "( sport = :$p )" 2>/dev/null) ]]; do
    p=$((p + 1))
    ((p < 65536)) || fail "port allocation"
  done
  claimed+=$p$'\n'
  printf -v "$2" '%s' "$p"
}

# 127.0.<n/256>.<n%256+2>, as the manual recipe; the few slugs whose last
# octet would pass 254 move to 127.0.4-7.x. Never 127.0.0.1.
pick_host() {
  local n=$slug a b
  for _ in {1..50}; do
    a=$((n / 256 % 4)) b=$((n % 256 + 2))
    if ((b > 254)); then
      a=$((a + 4)) b=$((b - 253))
    fi
    if ! is_claimed "127.0.$a.$b"; then
      echo "127.0.$a.$b"
      return 0
    fi
    n=$((n + 1))
  done
  return 1
}

# --- Waiting ----------------------------------------------------------------

# Block until this checkout's supervisor is ready, with its env file read.
# A supervisor that does not appear within the grace period, or exits first,
# is reported.
wait_ready() { # timeout [seen]
  local deadline=$((SECONDS + $1)) grace=$((SECONDS + 15)) seen=${2:-}
  while :; do
    if read_env && live_supervisor; then
      seen=1
      if [[ ${E[STATE]:-} == ready ]]; then
        return 0
      fi
    elif [[ -n $seen ]]; then
      if [[ $(head -n1 "$supervisor_log" 2>/dev/null) == failed:* ]]; then
        cat "$supervisor_log" >&2
      else
        echo "failed: the preview stopped before it was ready" >&2
      fi
      return 1
    elif ((SECONDS >= grace)); then
      echo stopped
      return 1
    fi
    if ((SECONDS >= deadline)); then
      echo "failed: timed out waiting for the preview (logs: $deploy/$name.*.log)" >&2
      return 1
    fi
    sleep 1
  done
}

# The lines of a ready preview: its URL, the administrator's username and
# password, its containers, and a browser snippet that opens a signed-in tab
# on the welcome page, or on the page titled $1. The page is looked up
# through the API with the session's cookie jar.
print_ready() { # [page]
  local args=() browser
  if [[ -n ${1:-} ]]; then
    args+=(--page "$1")
  fi
  browser=$("${session_cmd[@]}" --url "${E[WEB_URL]}" --browser-only "${args[@]}") ||
    return 1
  ready_line "${E[WEB_URL]}"
  access_lines
  printf '%s\n' "$browser"
}

# --- Supervisor -------------------------------------------------------------

pg_owned='' torn_down='' signalled='' failed=''

# Stop the processes at once, then the container, so the cleanup fits a
# short grace period. The container removal runs in a session of its own,
# so a SIGKILL to this process group does not cut it short; the reaper
# covers the rest.
teardown() {
  [[ -z $torn_down ]] || return 0
  torn_down=1
  trap '' INT TERM HUP PIPE
  # The task output is read by people: no job notices such as "Killed".
  exec 2>/dev/null
  local rm_pid='' targets=() t
  # An `up` that comes now waits for this one to end, then starts afresh.
  if read_env && [[ ${E[SUPERVISOR_PID]:-} == "$$" ]]; then
    state=stopping
    write_env
  fi
  t=$(owned_target "$step_pid" "$(step_marker "$step")")
  [[ -z $t ]] || targets+=("$t")
  if [[ -n $web_port ]]; then
    t=$(owned_target "$vite_pid" "--port $web_port")
    [[ -z $t ]] || targets+=("$t")
  fi
  t=$(owned_target "$backend_pid" "$backend_bin")
  [[ -z $t ]] || targets+=("$t")
  # The backend writes the documents it holds back to Postgres as it stops,
  # so the database and OTLP sink go only after it.
  stop_targets "${targets[@]}"
  t=$(owned_target "$otel_pid" "agent-otel.ts")
  if [[ -n $t ]]; then
    stop_targets "$t"
  fi
  if [[ -n $pg_owned ]]; then
    rm -f "$credentials_file" "$cookie_jar"
    setsid "$docker" rm -f -v "$container" >/dev/null 2>&1 </dev/null &
    rm_pid=$!
    wait "$rm_pid" || true
    remove_container
  fi
  if read_env && [[ ${E[SUPERVISOR_PID]:-} == "$$" ]]; then
    if [[ -n $failed ]]; then
      # Keep the logs of the failure; the next `up` overwrites them.
      rm -f "$env_file" "$backend_bin" "$deploy/$name".*.png
      [[ -s $reaper_log ]] || rm -f "$reaper_log"
    else
      forget_preview
    fi
  fi
  if [[ -n $signalled ]]; then
    printf 'stopped\n' 2>/dev/null || true
  fi
}

# Run a build step in a process group of its own, so a signal to the
# supervisor stops it at once, and record it for the reaper.
run_step() { # step log command...
  local log=$2 status=0
  step=$1
  shift 2
  setsid "$@" >"$log" 2>&1 </dev/null &
  step_pid=$!
  write_env
  wait "$step_pid" || status=$?
  step='' step_pid=''
  write_env
  return "$status"
}

# Start Postgres, reusing a container left behind when it still starts and
# replacing it when it does not (its port may be taken by now).
start_postgres() {
  : >"$pg_log"
  if "$docker" container inspect "$container" >/dev/null 2>&1; then
    if "$docker" start "$container" >>"$pg_log" 2>&1; then
      return 0
    fi
    remove_container
    load_claimed
    claimed+=$app_port$'\n'$web_port$'\n'
    pick_port $((5432 + slug)) db_port
    database_url=postgres://planrs:planrs@127.0.0.1:$db_port/planrs
    write_env
  fi
  "$docker" run -d --name "$container" \
    --label "planrs.agent-env=$root" \
    -e POSTGRES_USER=planrs -e POSTGRES_PASSWORD=planrs -e POSTGRES_DB=planrs \
    -p "127.0.0.1:$db_port:5432" postgres:19-alpine >>"$pg_log" 2>&1 ||
    fail "postgres" "$pg_log"
}

# The supervisor's backstop, detached from the task: a new session, not a
# child of the supervisor, so neither a signal to the task's process group
# nor `wait -n` reaches it. Once the supervisor is gone, it removes whatever
# the env file still records for it, which is nothing when teardown ran.
start_reaper() {
  reaper_pid=$(
    setsid bash "$script" __reap "$$" "$supervisor_start" \
      </dev/null >"$reaper_log" 2>&1 8<&- &
    echo $!
  )
}

cmd_reap() { # supervisor-pid supervisor-start
  local sup=${1:?} start=${2:?}
  while [[ $(start_of "$sup" || true) == "$start" ]]; do
    sleep 0.5
  done
  lock_deploy
  read_env || return 0
  [[ ${E[SUPERVISOR_PID]:-} == "$sup" && ${E[SUPERVISOR_START]:-} == "$start" ]] || return 0
  echo "$(date -Is) supervisor $sup exited before its teardown finished; cleaning up"
  clean_recorded
}

running() { # pid
  [[ -n $1 && -n $(live_pids "$1" '') ]]
}

cmd_up() {
  local fresh='' rebuild='' empty='' otlp_forward=${PLANRS_OTEL_FORWARD:-} args=("$@")
  while (($#)); do
    case $1 in
      --fresh) fresh=1 ;;
      --rebuild) rebuild=1 ;;
      --empty) empty=1 ;;
      --otlp-forward)
        otlp_forward=${2:?--otlp-forward needs a URL}
        shift
        ;;
      -h | --help)
        usage
        return 0
        ;;
      *)
        echo "failed: unknown option $1" >&2
        return 2
        ;;
    esac
    shift
  done

  # Claim this checkout's preview and its ports under one lock shared by
  # every checkout, so two starts cannot pick the same port.
  lock_deploy
  if read_env; then
    if live_supervisor && [[ ${E[STATE]:-} == stopping ]]; then
      # A preview on its way out: start this one once it is gone.
      exec 8<&-
      for _ in {1..600}; do
        live_supervisor || break
        sleep 0.1
        read_env || break
      done
      if read_env && live_supervisor; then
        echo "failed: the running preview did not stop" >&2
        return 1
      fi
      exec bash "$script" up "${args[@]}"
    fi
    if live_supervisor; then
      exec 8<&-
      if [[ -n $fresh ]]; then
        echo "failed: a preview is already running; run 'bash scripts/agent-env.sh down' first" >&2
        return 1
      fi
      wait_ready 1200 1 && print_ready
      return
    fi
    if [[ -z ${E[SUPERVISOR_PID]:-} ]]; then
      exec 8<&-
      echo "failed: $env_file records a preview started by hand; stop it first (bash scripts/agent-env.sh down)" >&2
      return 1
    fi
    # Leftovers of a supervisor whose reaper did not run (it was killed
    # too): stop its processes, and keep its container for reuse unless
    # --fresh asks otherwise.
    stop_recorded
    rm -f "$env_file"
  fi

  if [[ -n $fresh ]]; then
    remove_container
  fi

  load_claimed
  if "$docker" container inspect "$container" >/dev/null 2>&1 8<&-; then
    db_port=$("$docker" container inspect "$container" 8<&- \
      --format '{{range $p, $b := .HostConfig.PortBindings}}{{range $b}}{{.HostPort}}{{end}}{{end}}' \
      2>/dev/null || true)
    [[ $db_port =~ ^[0-9]+$ ]] || fail "postgres: cannot read the port of the existing container $container"
    claimed+=$db_port$'\n'
  else
    pick_port $((5432 + slug)) db_port
  fi
  pick_port $((3000 + slug)) app_port
  pick_port $((5173 + slug)) web_port
  pick_port $((4318 + slug)) otel_port
  web_host=$(pick_host) || fail "host allocation"
  web_url=http://$web_host:$web_port/
  database_url=postgres://planrs:planrs@127.0.0.1:$db_port/planrs
  pg_container=$container
  supervisor_start=$(start_of $$)
  # Logs and telemetry a failed start left behind would read as this one's.
  rm -f "${preview_logs[@]}" "$otel_db" "$otel_db-wal" "$otel_db-shm"
  : >"$supervisor_log"
  write_env

  # Closing the OpenCode task, `down`, and Ctrl-C all ask for a stop, so
  # each ends cleanly after teardown.
  trap teardown EXIT
  trap 'signalled=1; exit 0' HUP TERM
  trap 'signalled=1; exit 130' INT
  exec 8<&-
  start_reaper
  write_env

  # Postgres initializes while the builds run.
  pg_owned=1
  start_postgres

  run_step install "$install_log" \
    bash scripts/web-install.sh || fail "bun install" "$install_log"
  # Without --rebuild, session-build.sh returns at once when it is current or
  # restores from the shared content-addressed WASM cache.
  local wasm_args=(--if-stale)
  [[ -z $rebuild ]] || wasm_args=(--no-cache)
  run_step wasm "$build_wasm_log" \
    bun run --cwd web build:wasm "${wasm_args[@]}" || fail "wasm build" "$build_wasm_log"
  run_step server "$build_server_log" \
    bash scripts/session-build.sh server "$backend_bin" || fail "server build" "$build_server_log"
  [[ $(tail -n1 "$build_server_log") == "$backend_bin" && -x $backend_bin ]] ||
    fail "server build" "$build_server_log"

  local ok=''
  for _ in {1..120}; do
    if "$docker" exec "$container" pg_isready -q -h 127.0.0.1 -U planrs -d planrs >>"$pg_log" 2>&1; then
      ok=1
      break
    fi
    sleep 0.5
  done
  if [[ -z $ok ]]; then
    "$docker" logs --tail 20 "$container" >>"$pg_log" 2>&1 || true
    fail "postgres" "$pg_log"
  fi

  local otel_args=(serve --db "$otel_db" --host 127.0.0.1 --port "$otel_port")
  if [[ -n $otlp_forward ]]; then
    otel_args+=(--forward "$otlp_forward")
  fi
  setsid "${otel_cmd[@]}" "${otel_args[@]}" >"$otel_log" 2>&1 </dev/null &
  otel_pid=$!
  write_env
  ok=''
  for _ in {1..100}; do
    if grep -q "Listening on" "$otel_log" 2>/dev/null; then
      ok=1
      break
    fi
    running "$otel_pid" || break
    sleep 0.1
  done
  [[ -n $ok ]] || fail "otel" "$otel_log"

  DATABASE_URL=$database_url \
    PLANRS_ADDR=127.0.0.1:$app_port \
    PLANRS_COOKIE_SECURE=false \
    NO_PROXY=127.0.0.1,localhost \
    OTEL_SERVICE_NAME=planrs \
    OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:$otel_port \
    OTEL_EXPORTER_OTLP_PROTOCOL=http/json \
    OTEL_BSP_SCHEDULE_DELAY=100 \
    OTEL_BLRP_SCHEDULE_DELAY=100 \
    RUST_LOG="${RUST_LOG:-info,sqlx::query=debug,planrs::adapters::document_cache=debug,planrs::controller::automations=debug}" \
    setsid "$backend_bin" >"$backend_log" 2>&1 </dev/null &
  backend_pid=$!
  write_env
  ok=''
  for _ in {1..240}; do
    if grep -q "Listening on" "$backend_log" 2>/dev/null; then
      ok=1
      break
    fi
    running "$backend_pid" || break
    sleep 0.5
  done
  [[ -n $ok ]] || fail "backend" "$backend_log"

  PLANRS_API_TARGET=http://127.0.0.1:$app_port \
    PLANRS_AGENT_OTEL_URL=http://127.0.0.1:$otel_port \
    setsid bun run --cwd web dev --host "$web_host" --port "$web_port" --strictPort \
    >"$vite_log" 2>&1 </dev/null &
  vite_pid=$!
  write_env
  ok=''
  for _ in {1..240}; do
    if curl -fsS -o /dev/null --noproxy '*' --max-time 5 "$web_url" 2>/dev/null; then
      ok=1
      break
    fi
    running "$vite_pid" || break
    sleep 0.5
  done
  [[ -n $ok ]] || fail "vite" "$vite_log"

  # Sign in, creating the administrator on a fresh database, and add the
  # demo content, so `wait` can hand out a signed-in tab.
  local session_args=(--url "$web_url")
  if [[ -z $empty ]]; then
    session_args+=(--demo)
  fi
  run_step session /dev/null "${session_cmd[@]}" "${session_args[@]}" ||
    fail "session" "$session_log"

  state=ready
  write_env
  # A reader that went away must not end the preview. Set only now: an
  # ignored signal is inherited by the servers started above otherwise.
  trap '' PIPE
  say "$(ready_line "$web_url")"
  # To the task output only, as the password must stay out of the log; from
  # the env file just written, as `wait` prints it.
  { read_env && access_lines; } 2>/dev/null || true
  say "close this task, or run 'bash scripts/agent-env.sh down', to stop it"

  # Serve until signalled; a server that exits ends the preview.
  while :; do
    wait -n || true
    running "$otel_pid" || fail "otel exited" "$otel_log"
    running "$backend_pid" || fail "backend exited" "$backend_log"
    running "$vite_pid" || fail "vite exited" "$vite_log"
  done
}

cmd_wait() {
  local timeout=1200 page=''
  while (($#)); do
    case $1 in
      --timeout)
        timeout=${2:?--timeout needs seconds}
        shift
        ;;
      --page)
        page=${2:?--page needs a title}
        shift
        ;;
      *)
        echo "failed: unknown option $1" >&2
        return 2
        ;;
    esac
    shift
  done
  wait_ready "$timeout" && print_ready "$page"
}

# A ready preview of this checkout, with its env file read: wait for one
# that is starting, and fail at once when none is running.
require_ready() {
  if read_env && live_supervisor; then
    wait_ready 1200 1
    return
  fi
  echo "failed: no preview running; start it with bash scripts/agent-env.sh up" >&2
  return 1
}

cmd_shot() {
  local page=() out='' width=1280 height=900 full='' target
  while (($#)); do
    case $1 in
      --page)
        page=(--page "${2:?--page needs a title}")
        shift
        ;;
      --out)
        out=${2:?--out needs a file}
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
      --full) full=1 ;;
      *)
        echo "failed: unknown option $1" >&2
        return 2
        ;;
    esac
    shift
  done
  if [[ ! $width =~ ^[1-9][0-9]*$ || ! $height =~ ^[1-9][0-9]*$ ]]; then
    echo "failed: --width and --height take pixels" >&2
    return 2
  fi
  require_ready || return 1
  local mark=''
  if [[ -f ${E[OTEL_DB]:-$otel_db} ]]; then
    mark=$("${otel_cmd[@]}" mark --db "${E[OTEL_DB]:-$otel_db}" 2>/dev/null || true)
  fi
  target=$("${session_cmd[@]}" --url "${E[WEB_URL]}" --target-json "${page[@]}") ||
    return 1
  if [[ -z $out ]]; then
    out=$deploy/$name.$(sed -n 's/.*"slug":"\([^"]*\)".*/\1/p' <<<"$target").png
  elif [[ $out != /* ]]; then
    out=$caller_dir/$out
  fi
  SHOT_TARGET=$target SHOT_OUT=$out SHOT_WIDTH=$width SHOT_HEIGHT=$height \
    SHOT_FULL=$full env -C "$root/web" \
    -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
    node ./scripts/agent-shot.mjs 2>"$shot_log" || {
    echo "failed: screenshot" >&2
    tail -n 20 "$shot_log" >&2
    return 1
  }
  if [[ -n $mark ]]; then
    sleep 0.2
    "${otel_cmd[@]}" footer --db "${E[OTEL_DB]:-$otel_db}" --since "$mark" \
      --vite-log "$vite_log" --pg-log "$pg_log" --session-log "$session_log" \
      --shot-log "$shot_log" --backend-log "$backend_log" 2>/dev/null || true
  fi
}

cmd_blocks() {
  local page=()
  while (($#)); do
    case $1 in
      --page)
        page=(--page "${2:?--page needs a title}")
        shift
        ;;
      *)
        echo "failed: unknown option $1" >&2
        return 2
        ;;
    esac
    shift
  done
  require_ready || return 1
  local mark=''
  if [[ -f ${E[OTEL_DB]:-$otel_db} ]]; then
    mark=$("${otel_cmd[@]}" mark --db "${E[OTEL_DB]:-$otel_db}" 2>/dev/null || true)
  fi
  "${session_cmd[@]}" --url "${E[WEB_URL]}" --blocks "${page[@]}"
  if [[ -n $mark ]]; then
    sleep 0.2
    "${otel_cmd[@]}" footer --db "${E[OTEL_DB]:-$otel_db}" --since "$mark" \
      --vite-log "$vite_log" --pg-log "$pg_log" --session-log "$session_log" \
      --shot-log "$shot_log" --backend-log "$backend_log" 2>/dev/null || true
  fi
}

otel_db_path() {
  read_env 2>/dev/null || true
  printf '%s\n' "${E[OTEL_DB]:-$otel_db}"
}

cmd_mark() {
  local db
  db=$(otel_db_path)
  "${otel_cmd[@]}" mark --db "$db"
}

cmd_inspect() {
  local arg
  for arg in "$@"; do
    if [[ $arg == -h || $arg == --help || $arg == help ]]; then
      "${otel_cmd[@]}" --help
      return 0
    fi
  done
  local db
  db=$(otel_db_path)
  "${otel_cmd[@]}" inspect --db "$db" \
    --vite-log "$vite_log" --pg-log "$pg_log" --session-log "$session_log" \
    --shot-log "$shot_log" --backend-log "$backend_log" "$@"
}

cmd_run() {
  if [[ ${1:-} == -- ]]; then
    shift
  fi
  if (($# == 0)); then
    echo "Usage: scripts/agent-env.sh run -- <command...>" >&2
    return 2
  fi
  local db mark='' status=0
  db=$(otel_db_path)
  if [[ -f $db ]]; then
    mark=$("${otel_cmd[@]}" mark --db "$db" 2>/dev/null || true)
  fi
  (cd "$caller_dir" && "$@") || status=$?
  if [[ -n $mark ]]; then
    sleep 0.2
    "${otel_cmd[@]}" footer --db "$db" --since "$mark" \
      --vite-log "$vite_log" --pg-log "$pg_log" --session-log "$session_log" \
      --shot-log "$shot_log" --backend-log "$backend_log" 2>/dev/null || true
  fi
  return "$status"
}

cmd_status() {
  if read_env && live_supervisor; then
    if [[ ${E[STATE]:-} == ready ]]; then
      echo "running ${E[WEB_URL]}"
      return 0
    fi
    echo "${E[STATE]:-starting}"
    return 1
  fi
  echo stopped
  return 1
}

cmd_down() {
  read_env || return 0
  local sup=${E[SUPERVISOR_PID]:-} start=${E[SUPERVISOR_START]:-}
  if is_supervisor "$sup" "$start"; then
    kill -TERM "$sup" 2>/dev/null || true
    for _ in {1..600}; do
      is_supervisor "$sup" "$start" || break
      sleep 0.1
    done
    if is_supervisor "$sup" "$start"; then
      kill -KILL "$sup" 2>/dev/null || true
    fi
  fi
  # Whatever a killed supervisor, or a preview started by hand, left behind,
  # unless its reaper got there first.
  lock_deploy
  if read_env && ! live_supervisor; then
    clean_recorded
  fi
}

cmd=${1:-up}
[[ $# -eq 0 ]] || shift
case $cmd in
  up) cmd_up "$@" ;;
  --fresh | --rebuild) cmd_up "$cmd" "$@" ;;
  wait) cmd_wait "$@" ;;
  shot) cmd_shot "$@" ;;
  blocks) cmd_blocks "$@" ;;
  mark) cmd_mark "$@" ;;
  inspect) cmd_inspect "$@" ;;
  run) cmd_run "$@" ;;
  status) cmd_status ;;
  down) cmd_down ;;
  __reap) cmd_reap "$@" ;;
  -h | --help | help) usage ;;
  *)
    usage >&2
    exit 2
    ;;
esac
