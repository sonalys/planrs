#!/usr/bin/env bash
# A session-owned preview of this checkout in one command: a Postgres
# container of its own, this checkout's server binary and WASM core, and
# Vite on a loopback address of its own. It automates "Run the real app" in
# docs/agents/frontend-browser-testing.md.
#
#   scripts/agent-env.sh up [--fresh] [--rebuild]   (the default)
#   scripts/agent-env.sh wait [--timeout SECONDS]
#   scripts/agent-env.sh status
#   scripts/agent-env.sh down
#
# `up` is a foreground supervisor: launch it as a background job. It prints
# one line, `ready <url> (env: <file>)`, or `failed: <step>` and the end of
# that step's log, and stays up until it is signalled. On exit it stops the
# backend, Vite, and the Postgres container it started, and removes its env
# file. `--fresh` starts with an empty database; `--rebuild` regenerates the
# WASM core even when it looks current.
#
# `wait` blocks until the supervisor is ready and prints the same line; `up`
# does the same when a supervisor for this checkout is already running.
# `status` prints `running <url>`, `starting`, or `stopped`. `down` stops the
# supervisor, or cleans up after one that was killed.
#
# Everything is recorded in /tmp/opencode/deployments/<checkout>.env, and only
# what that file records, verified by its command line, is ever stopped.

set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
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
pg_log=$deploy/$name.pg.log
install_log=$deploy/$name.install.log
build_server_log=$deploy/$name.build-server.log
build_wasm_log=$deploy/$name.build-wasm.log
backend_log=$deploy/$name.backend.log
vite_log=$deploy/$name.vite.log
wasm=web/src/wasm/planrs_bg.wasm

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

state=starting app_port='' web_port='' db_port='' web_host='' web_url=''
database_url='' pg_container='' backend_pid='' vite_pid=''

write_env() {
  local tmp=$env_file.tmp.$$
  cat >"$tmp" <<EOF
STATE=$state
SUPERVISOR_PID=$$
WORKTREE=$root
APP_PORT=$app_port
WEB_PORT=$web_port
DB_PORT=$db_port
WEB_HOST=$web_host
WEB_URL=$web_url
DATABASE_URL=$database_url
PG_CONTAINER=$pg_container
BACKEND_BIN=$backend_bin
BACKEND_PID=$backend_pid
VITE_PID=$vite_pid
SUPERVISOR_LOG=$supervisor_log
PG_LOG=$pg_log
INSTALL_LOG=$install_log
BUILD_SERVER_LOG=$build_server_log
BUILD_WASM_LOG=$build_wasm_log
BACKEND_LOG=$backend_log
VITE_LOG=$vite_log
EOF
  mv -f "$tmp" "$env_file"
}

ready_line() { # url
  echo "ready $1 (env: $env_file)"
}

# --- Processes --------------------------------------------------------------

cmdline() {
  tr '\0' ' ' <"/proc/$1/cmdline" 2>/dev/null || true
}

# A supervisor of this checkout: this script, running in this checkout.
is_supervisor() { # pid
  local pid=${1:-}
  [[ $pid =~ ^[0-9]+$ && $pid != "$$" && -d /proc/$pid ]] || return 1
  [[ $(readlink "/proc/$pid/cwd" 2>/dev/null) == "$root" ]] || return 1
  [[ $(cmdline "$pid") == *agent-env.sh* ]]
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

# Stop the process group led by $1, or the single process $1 when it leads
# none, and only when one of its processes has $2 on its command line.
stop_owned() { # pid marker
  local pid=${1:-} marker=${2:-} group=1 p owned='' own_pgid
  [[ $pid =~ ^[0-9]+$ ]] && ((pid > 1)) || return 0
  [[ -n $marker ]] || return 0
  own_pgid=$(ps -o pgid= -p $$ | tr -d ' ')
  [[ $pid != "$own_pgid" && $pid != "$$" ]] || return 0
  if [[ -z $(pgrep -g "$pid" 2>/dev/null || true) ]]; then
    group=''
  fi
  for p in $(live_pids "$pid" "$group"); do
    if [[ $(cmdline "$p") == *"$marker"* ]]; then
      owned=1
      break
    fi
  done
  [[ -n $owned ]] || return 0
  local target=$pid
  [[ -z $group ]] || target=-$pid
  kill -TERM -- "$target" 2>/dev/null || true
  for _ in {1..50}; do
    [[ -n $(live_pids "$pid" "$group") ]] || return 0
    sleep 0.1
  done
  kill -KILL -- "$target" 2>/dev/null || true
}

remove_container() {
  "$docker" rm -f -v "$container" >/dev/null 2>&1 8<&- || true
}

# Stop what an env file records whose supervisor is gone.
stop_recorded() {
  if [[ -n ${E[WEB_PORT]:-} ]]; then
    stop_owned "${E[VITE_PID]:-}" "--port ${E[WEB_PORT]}"
  fi
  stop_owned "${E[BACKEND_PID]:-}" "${E[BACKEND_BIN]:-$backend_bin}"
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
    claimed+=$(grep -hE '^(APP_PORT|WEB_PORT|DB_PORT|WEB_HOST)=' "$f" | cut -d= -f2 || true)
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

# Block until this checkout's supervisor is ready. A supervisor that does not
# appear within the grace period, or exits first, is reported.
wait_ready() { # timeout [seen]
  local deadline=$((SECONDS + $1)) grace=$((SECONDS + 15)) seen=${2:-}
  while :; do
    if read_env && is_supervisor "${E[SUPERVISOR_PID]:-}"; then
      seen=1
      if [[ ${E[STATE]:-} == ready ]]; then
        ready_line "${E[WEB_URL]}"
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

# --- Supervisor -------------------------------------------------------------

fg_pid='' fg_marker='' pg_owned='' torn_down=''

teardown() {
  [[ -z $torn_down ]] || return 0
  torn_down=1
  trap '' INT TERM HUP
  stop_owned "$fg_pid" "$fg_marker"
  if [[ -n $web_port ]]; then
    stop_owned "$vite_pid" "--port $web_port"
  fi
  stop_owned "$backend_pid" "$backend_bin"
  if [[ -n $pg_owned ]]; then
    remove_container
  fi
  if read_env && [[ ${E[SUPERVISOR_PID]:-} == "$$" ]]; then
    rm -f "$env_file"
  fi
}

# Run a build step in a process group of its own, so a signal to the
# supervisor stops it at once.
run_step() { # log marker command...
  local log=$1 status=0
  fg_marker=$2
  shift 2
  setsid "$@" >"$log" 2>&1 </dev/null &
  fg_pid=$!
  wait "$fg_pid" || status=$?
  fg_pid=''
  return "$status"
}

running() { # pid
  [[ -n $1 && -n $(live_pids "$1" '') ]]
}

wasm_stale() {
  [[ -f $wasm ]] || return 0
  [[ -n $(find src crates Cargo.toml Cargo.lock -type f \
    \( -name '*.rs' -o -name Cargo.toml -o -name Cargo.lock \) \
    ! -path src/main.rs -newer "$wasm" -print -quit 2>/dev/null) ]]
}

cmd_up() {
  local fresh='' rebuild=''
  while (($#)); do
    case $1 in
      --fresh) fresh=1 ;;
      --rebuild) rebuild=1 ;;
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

  mkdir -p "$deploy"

  # Claim this checkout's preview and its ports under one lock shared by
  # every checkout, so two starts cannot pick the same port.
  exec 8<"$deploy"
  flock 8
  if read_env; then
    if is_supervisor "${E[SUPERVISOR_PID]:-}"; then
      exec 8<&-
      if [[ -n $fresh ]]; then
        echo "failed: a preview is already running; run 'bash scripts/agent-env.sh down' first" >&2
        return 1
      fi
      wait_ready 1200 1
      return
    fi
    if [[ -z ${E[SUPERVISOR_PID]:-} ]]; then
      exec 8<&-
      echo "failed: $env_file records a preview started by hand; stop it first (bash scripts/agent-env.sh down)" >&2
      return 1
    fi
    # A supervisor that was killed: stop what it left running, but keep its
    # container so the database survives unless --fresh asks otherwise.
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
  web_host=$(pick_host) || fail "host allocation"
  web_url=http://$web_host:$web_port/
  database_url=postgres://planrs:planrs@127.0.0.1:$db_port/planrs
  pg_container=$container
  : >"$supervisor_log"
  write_env

  # TERM is how `down` asks for a stop, so that ends cleanly.
  trap teardown EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 0' TERM
  exec 8<&-

  # Postgres initializes while the builds run.
  pg_owned=1
  : >"$pg_log"
  if "$docker" container inspect "$container" >/dev/null 2>&1; then
    "$docker" start "$container" >>"$pg_log" 2>&1 || fail "postgres" "$pg_log"
  else
    "$docker" run -d --name "$container" \
      --label "planrs.agent-env=$root" \
      -e POSTGRES_USER=planrs -e POSTGRES_PASSWORD=planrs -e POSTGRES_DB=planrs \
      -p "127.0.0.1:$db_port:5432" postgres:19-alpine >>"$pg_log" 2>&1 ||
      fail "postgres" "$pg_log"
  fi

  if [[ ! -d web/node_modules ]]; then
    run_step "$install_log" "bun install" \
      bun install --cwd web --frozen-lockfile || fail "bun install" "$install_log"
  fi
  if [[ -n $rebuild ]] || wasm_stale; then
    run_step "$build_wasm_log" "build:wasm" \
      bun run --cwd web build:wasm || fail "wasm build" "$build_wasm_log"
  fi
  run_step "$build_server_log" "session-build.sh" \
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

  DATABASE_URL=$database_url PLANRS_ADDR=127.0.0.1:$app_port PLANRS_COOKIE_SECURE=false \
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

  state=ready
  write_env
  # A reader that went away must not end the preview. Set only now: an
  # ignored signal is inherited by the servers started above otherwise.
  trap '' PIPE
  say "$(ready_line "$web_url")"

  # Serve until signalled; a server that exits ends the preview.
  while :; do
    wait -n || true
    running "$backend_pid" || fail "backend exited" "$backend_log"
    running "$vite_pid" || fail "vite exited" "$vite_log"
  done
}

cmd_wait() {
  local timeout=1200
  while (($#)); do
    case $1 in
      --timeout)
        timeout=${2:?--timeout needs seconds}
        shift
        ;;
      *)
        echo "failed: unknown option $1" >&2
        return 2
        ;;
    esac
    shift
  done
  wait_ready "$timeout"
}

cmd_status() {
  if read_env && is_supervisor "${E[SUPERVISOR_PID]:-}"; then
    if [[ ${E[STATE]:-} == ready ]]; then
      echo "running ${E[WEB_URL]}"
      return 0
    fi
    echo starting
    return 1
  fi
  echo stopped
  return 1
}

cmd_down() {
  read_env || return 0
  local sup=${E[SUPERVISOR_PID]:-}
  if is_supervisor "$sup"; then
    kill -TERM "$sup" 2>/dev/null || true
    for _ in {1..600}; do
      is_supervisor "$sup" || break
      sleep 0.1
    done
    if is_supervisor "$sup"; then
      kill -KILL "$sup" 2>/dev/null || true
    fi
  fi
  # Whatever a killed supervisor, or a preview started by hand, left behind.
  if read_env; then
    stop_recorded
    if [[ ${E[PG_CONTAINER]:-} == "$container" ]]; then
      remove_container
    fi
    rm -f "$env_file"
  fi
}

cmd=${1:-up}
[[ $# -eq 0 ]] || shift
case $cmd in
  up) cmd_up "$@" ;;
  --fresh | --rebuild) cmd_up "$cmd" "$@" ;;
  wait) cmd_wait "$@" ;;
  status) cmd_status ;;
  down) cmd_down ;;
  -h | --help | help) usage ;;
  *)
    usage >&2
    exit 2
    ;;
esac
