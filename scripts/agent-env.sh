#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
script=$root/scripts/$(basename "${BASH_SOURCE[0]}")
caller_dir=${PLANRS_AGENT_ENV_CALLER_DIR:-$PWD}
unset PLANRS_AGENT_ENV_CALLER_DIR
worktree_arg=''
forwarded_args=()
stop_worktree_parse=0
while (($#)); do
  if ((stop_worktree_parse)); then
    forwarded_args+=("$1")
    shift
    continue
  fi
  case $1 in
    --)
      stop_worktree_parse=1
      forwarded_args+=("$1")
      shift
      ;;
    --worktree)
      if (($# < 2)) || [[ -z $2 ]]; then
        echo "failed: --worktree needs a slug or path" >&2
        exit 2
      fi
      worktree_arg=$2
      shift 2
      ;;
    --worktree=*)
      worktree_arg=${1#--worktree=}
      if [[ -z $worktree_arg ]]; then
        echo "failed: --worktree needs a slug or path" >&2
        exit 2
      fi
      shift
      ;;
    *)
      forwarded_args+=("$1")
      shift
      ;;
  esac
done

if [[ -n $worktree_arg ]]; then
  target_root=''
  if [[ $worktree_arg != */* && $worktree_arg != "." && $worktree_arg != ".." ]]; then
    common_dir=$(git -C "$root" rev-parse --git-common-dir 2>/dev/null || true)
    if [[ -n $common_dir ]]; then
      common_abs=$(cd "$root" && cd "$common_dir" && pwd)
      main_root=$(dirname "$common_abs")
    else
      main_root=$root
    fi
    if [[ -f "$main_root/.worktrees/$worktree_arg/scripts/agent-env.sh" ]]; then
      target_root=$(cd "$main_root/.worktrees/$worktree_arg" && pwd)
    fi
  fi
  if [[ -z $target_root && -f "$worktree_arg/scripts/agent-env.sh" ]]; then
    target_root=$(cd "$worktree_arg" && pwd)
  elif [[ -z $target_root && -f "$root/$worktree_arg/scripts/agent-env.sh" ]]; then
    target_root=$(cd "$root/$worktree_arg" && pwd)
  fi
  if [[ -z $target_root || ! -f $target_root/scripts/agent-env.sh ]]; then
    echo "failed: worktree not found: $worktree_arg" >&2
    exit 2
  fi
  if [[ $target_root != "$root" ]]; then
    export PLANRS_AGENT_ENV_CALLER_DIR="$caller_dir"
    cd "$target_root"
    exec bash "$target_root/scripts/agent-env.sh" ${forwarded_args[@]+"${forwarded_args[@]}"}
  fi
fi
set -- ${forwarded_args[@]+"${forwarded_args[@]}"}

cd "$root"

name=$(basename "$root")
if [[ ! $name =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]]; then
  echo "failed: checkout directory name '$name' cannot name a container" >&2
  exit 1
fi

deploy=${PLANRS_AGENT_DEPLOY_DIR:-/tmp/opencode/deployments}
env_file=$deploy/$name.env
supervisor_lock=$deploy/$name.lock
pages_file=$deploy/$name.pages.json
container=$name-pg
backend_bin=$deploy/$name.planrs
supervisor_log=$deploy/$name.agent-env.log
reaper_log=$deploy/$name.reaper.log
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
session_cmd=(env -C "$root/web"
  -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY
  bun --tsconfig-override=./tsconfig.app.json run ./scripts/agent-session.ts
  --credentials "$credentials_file" --cookies "$cookie_jar" --log "$session_log")
otel_cmd=(env -C "$root/web"
  -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY
  bun run ./scripts/agent-otel.ts)

docker=docker
command -v docker >/dev/null 2>&1 || docker=podman

usage() {
  cat <<'EOF'
Usage:
  scripts/agent-env.sh up [--worktree SLUG|PATH] [--empty] [--fresh] [--rebuild] [--otlp-forward URL]
  scripts/agent-env.sh reload [--worktree SLUG|PATH] [--no-cache]
  scripts/agent-env.sh wait [--worktree SLUG|PATH] [--page TITLE] [--timeout SECONDS]
  scripts/agent-env.sh shot [--worktree SLUG|PATH] [--page TITLE | --route ROUTE] [--out FILE] [--width N] [--height N] [--full]
  scripts/agent-env.sh blocks [--worktree SLUG|PATH] [--page TITLE]
  scripts/agent-env.sh user [--worktree SLUG|PATH] <username> [--group GROUPS] [--password PASSWORD]
  scripts/agent-env.sh mark [--worktree SLUG|PATH]
  scripts/agent-env.sh inspect [--worktree SLUG|PATH] [command] [flags]
  scripts/agent-env.sh run [--worktree SLUG|PATH] -- <command...>
  scripts/agent-env.sh status [--worktree SLUG|PATH]
  scripts/agent-env.sh down [--worktree SLUG|PATH]
EOF
}
say() {
  printf '%s\n' "$*" 2>/dev/null || true
  printf '%s\n' "$*" >>"$supervisor_log" 2>/dev/null || true
}

fail() {
  failed=1
  {
    printf 'failed: %s\n' "$1"
    if [[ -n ${2:-} && -s $2 ]]; then
      tail -n 20 "$2"
    fi
  } | tee -a "$supervisor_log" >&2 2>/dev/null || true
  exit 1
}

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
session_cookie='' preview_id='' reload_gen=0 reload_error=''
database_url='' pg_container='' backend_pid='' vite_pid='' otel_pid=''
supervisor_start='' reaper_pid='' step='' step_pid=''

write_env() {
  local tmp=$env_file.tmp.$$
  cat >"$tmp" <<EOF
STATE=$state
RELOAD_GEN=$reload_gen
RELOAD_ERROR=$reload_error
SUPERVISOR_PID=$$
SUPERVISOR_START=$supervisor_start
SUPERVISOR_LOCK=$supervisor_lock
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
SESSION_COOKIE=$session_cookie
PREVIEW_ID=$preview_id
PAGES_FILE=$pages_file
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

ready_line() {
  echo "ready $1"
  echo "env: $env_file"
}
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

cmdline() {
  tr '\0' ' ' <"/proc/$1/cmdline" 2>/dev/null || true
}
start_of() {
  local line
  local -a f
  [[ ${1:-} =~ ^[0-9]+$ ]] || return 1
  { read -r line <"/proc/$1/stat"; } 2>/dev/null || return 1
  read -ra f <<<"${line##*)}"
  [[ ${f[0]} != Z ]] || return 1
  echo "${f[19]}"
}
is_supervisor() { # pid [start]
  local pid=${1:-} start=${2:-}
  [[ $pid =~ ^[0-9]+$ && $pid != "$$" && -d /proc/$pid ]] || return 1
  if [[ -n $start && $(start_of "$pid" || true) != "$start" ]]; then
    return 1
  fi
  [[ $(readlink "/proc/$pid/cwd" 2>/dev/null) == "$root" ]] || return 1
  [[ $(cmdline "$pid") == *agent-env.sh* ]]
}
lock_held() { # lock_file
  [[ -f ${1:-} ]] || return 1
  local rc=0
  { { flock -n -E 42 7; } 7<"$1"; } 2>/dev/null || rc=$?
  ((rc == 42))
}

live_supervisor() {
  if [[ -n ${E[SUPERVISOR_LOCK]:-} ]]; then
    lock_held "${E[SUPERVISOR_LOCK]}"
    return
  fi
  is_supervisor "${E[SUPERVISOR_PID]:-}" "${E[SUPERVISOR_START]:-}"
}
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
forget_preview() {
  rm -f "$env_file" "$pages_file" "$credentials_file" "$cookie_jar" "$backend_bin" "$backend_bin.next" \
    "$otel_db" "$otel_db-wal" "$otel_db-shm" \
    "${preview_logs[@]}" "$deploy/$name".*.png "$supervisor_lock"
}
remove_container() {
  rm -f "$credentials_file" "$cookie_jar" "$pages_file"
  for _ in {1..10}; do
    "$docker" rm -f -v "$container" >/dev/null 2>&1 8<&- 9<&- || true
    "$docker" container inspect "$container" >/dev/null 2>&1 8<&- 9<&- || return 0
    sleep 0.5
  done
}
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
  t=$(owned_target "${E[OTEL_PID]:-}" "agent-otel.ts")
  if [[ -n $t ]]; then
    stop_targets "$t"
  fi
}
clean_recorded() {
  stop_recorded
  if [[ ${E[PG_CONTAINER]:-} == "$container" ]]; then
    remove_container
  fi
  forget_preview
}
deploy_locked=0
lock_deploy() {
  ((deploy_locked)) && return 0
  mkdir -p "$deploy"
  exec 8<"$deploy"
  flock 8
  deploy_locked=1
}

unlock_deploy() {
  ((deploy_locked)) || return 0
  exec 8<&-
  deploy_locked=0
}

slug=$(basename "$root" | cksum | awk '{print $1 % 1000}')
claimed=''
other_preview_live() { # env_file
  local f=$1 lock='' sup=''
  lock=$(sed -n 's/^SUPERVISOR_LOCK=//p' "$f" | head -n1)
  if [[ -n $lock ]]; then
    lock_held "$lock"
    return
  fi
  sup=$(sed -n 's/^SUPERVISOR_PID=//p' "$f" | head -n1)
  [[ -z $sup ]] && return 0
  [[ -d /proc/$sup ]]
}
load_claimed() {
  local f
  claimed=''
  for f in "$deploy"/*.env; do
    [[ -e $f && $f != "$env_file" ]] || continue
    other_preview_live "$f" || continue
    claimed+=$(grep -hE '^(APP_PORT|WEB_PORT|DB_PORT|OTEL_PORT)=' "$f" | cut -d= -f2 || true)
    claimed+=$'\n'
  done
}

is_claimed() {
  grep -qxF -- "$1" <<<"$claimed"
}
pick_port() { # base variable
  local p=$1
  while is_claimed "$p" || [[ -n $(ss -Hltn "( sport = :$p )" 2>/dev/null) ]]; do
    p=$((p + 1))
    ((p < 65536)) || fail "port allocation"
  done
  claimed+=$p$'\n'
  printf -v "$2" '%s' "$p"
}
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
print_ready() { # [page]
  local args=() target_line='' cached_pages=${E[PAGES_FILE]:-$pages_file}
  local cookie_name=${E[SESSION_COOKIE]:-session}
  if [[ -n ${1:-} ]]; then
    args+=(--page "$1")
  fi
  if [[ -r $cached_pages ]]; then
    if target_line=$("${session_cmd[@]}" --pages-file "$cached_pages" --page-only "${args[@]}" 2>/dev/null); then
      ready_line "${E[WEB_URL]}"
      access_lines
      printf '%s\n' "$target_line"
      return 0
    fi
  fi
  if target_line=$("${session_cmd[@]}" --url "${E[WEB_URL]}" --cookie-name "$cookie_name" --write-pages "$cached_pages" --page-only "${args[@]}" 2>/dev/null); then
    ready_line "${E[WEB_URL]}"
    access_lines
    printf '%s\n' "$target_line"
    return 0
  fi
  if [[ -r $cached_pages ]]; then
    "${session_cmd[@]}" --pages-file "$cached_pages" --page-only "${args[@]}"
  else
    "${session_cmd[@]}" --url "${E[WEB_URL]}" --cookie-name "$cookie_name" --page-only "${args[@]}"
  fi
  return 1
}

pg_owned='' torn_down='' signalled='' failed=''
teardown() {
  [[ -z $torn_down ]] || return 0
  torn_down=1
  trap '' INT TERM HUP PIPE
  exec 2>/dev/null
  local rm_pid='' targets=() t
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
  stop_targets "${targets[@]}"
  t=$(owned_target "$otel_pid" "agent-otel.ts")
  if [[ -n $t ]]; then
    stop_targets "$t"
  fi
  if [[ -n $pg_owned ]]; then
    rm -f "$credentials_file" "$cookie_jar" "$pages_file"
    setsid "$docker" rm -f -v "$container" >/dev/null 2>&1 </dev/null 9<&- &
    rm_pid=$!
    wait "$rm_pid" || true
    remove_container
  fi
  lock_deploy
  if read_env && [[ ${E[SUPERVISOR_PID]:-} == "$$" ]]; then
    rm -f "$env_file"
    exec 9<&- 2>/dev/null || true
    if [[ -n $failed ]]; then
      rm -f "$pages_file" "$backend_bin" "$backend_bin.next" "$deploy/$name".*.png "$supervisor_lock"
      [[ -s $reaper_log ]] || rm -f "$reaper_log"
    else
      forget_preview
    fi
  else
    exec 9<&- 2>/dev/null || true
  fi
  unlock_deploy
  if [[ -n $signalled ]]; then
    printf 'stopped\n' 2>/dev/null || true
  fi
}
run_step() { # step log command...
  local log=$2 status=0
  step=$1
  shift 2
  setsid "$@" >"$log" 2>&1 </dev/null 9<&- &
  step_pid=$!
  write_env
  wait "$step_pid" || status=$?
  step='' step_pid=''
  write_env
  return "$status"
}
start_postgres() {
  : >"$pg_log"
  if "$docker" container inspect "$container" >/dev/null 2>&1 9<&-; then
    if "$docker" start "$container" >>"$pg_log" 2>&1 9<&-; then
      return 0
    fi
    remove_container
    load_claimed
    claimed+=$app_port$'\n'$web_port$'\n'$otel_port$'\n'
    pick_port $((5432 + slug)) db_port
    database_url=postgres://planrs:planrs@127.0.0.1:$db_port/planrs
    write_env
  fi
  "$docker" run -d --name "$container" \
    --label "planrs.agent-env=$root" \
    -e POSTGRES_USER=planrs -e POSTGRES_PASSWORD=planrs -e POSTGRES_DB=planrs \
    -p "127.0.0.1:$db_port:5432" postgres:19-alpine >>"$pg_log" 2>&1 9<&- ||
    fail "postgres" "$pg_log"
}
start_reaper() {
  reaper_pid=$(
    setsid bash "$script" __reap "$$" "$supervisor_start" \
      </dev/null >"$reaper_log" 2>&1 8<&- 9<&- &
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
  lock_deploy
  if read_env; then
    if live_supervisor && [[ ${E[STATE]:-} == stopping ]]; then
      unlock_deploy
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
      unlock_deploy
      if [[ -n $fresh ]]; then
        echo "failed: a preview is already running; run 'bash scripts/agent-env.sh down' first" >&2
        return 1
      fi
      if [[ -n $rebuild ]]; then
        cmd_reload --no-cache && print_ready
        return
      fi
      wait_ready 1200 1 && print_ready
      return
    fi
    if [[ -z ${E[SUPERVISOR_PID]:-} ]]; then
      unlock_deploy
      echo "failed: $env_file records a preview started by hand; stop it first (bash scripts/agent-env.sh down)" >&2
      return 1
    fi
    stop_recorded
    rm -f "$env_file" "$pages_file"
  fi

  if [[ -n $fresh ]]; then
    remove_container
  fi
  exec 9>>"$supervisor_lock"
  flock -w 2 9 || fail "supervisor lock"

  load_claimed
  if "$docker" container inspect "$container" >/dev/null 2>&1 8<&- 9<&-; then
    db_port=$("$docker" container inspect "$container" 8<&- 9<&- \
      --format '{{range $p, $b := .HostConfig.PortBindings}}{{range $b}}{{.HostPort}}{{end}}{{end}}' \
      2>/dev/null || true)
    [[ $db_port =~ ^[0-9]+$ ]] || fail "postgres: cannot read the port of the existing container $container"
    claimed+=$db_port$'\n'
  else
    pick_port $((5432 + slug)) db_port
  fi
  pick_port 5173 web_port
  pick_port $((3000 + slug)) app_port
  pick_port $((4318 + slug)) otel_port
  web_host=localhost
  web_url=http://$web_host:$web_port/
  session_cookie=planrs_session_$web_port
  preview_id=${name}-$(date +%s)-$$
  database_url=postgres://planrs:planrs@127.0.0.1:$db_port/planrs
  pg_container=$container
  supervisor_start=$(start_of $$)
  rm -f "${preview_logs[@]}" "$pages_file" "$otel_db" "$otel_db-wal" "$otel_db-shm"
  : >"$supervisor_log"
  write_env
  trap teardown EXIT
  trap 'signalled=1; exit 0' HUP TERM
  trap 'signalled=1; exit 130' INT
  unlock_deploy
  start_reaper
  write_env
  pg_owned=1
  start_postgres

  run_step install "$install_log" \
    bash scripts/web-install.sh || fail "bun install" "$install_log"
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
    if "$docker" exec "$container" pg_isready -q -h 127.0.0.1 -U planrs -d planrs >>"$pg_log" 2>&1 9<&-; then
      ok=1
      break
    fi
    sleep 0.5
  done
  if [[ -z $ok ]]; then
    "$docker" logs --tail 20 "$container" >>"$pg_log" 2>&1 9<&- || true
    fail "postgres" "$pg_log"
  fi

  local otel_args=(serve --db "$otel_db" --host 127.0.0.1 --port "$otel_port")
  if [[ -n $otlp_forward ]]; then
    otel_args+=(--forward "$otlp_forward")
  fi
  setsid "${otel_cmd[@]}" "${otel_args[@]}" >"$otel_log" 2>&1 </dev/null 9<&- &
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

  start_backend() {
    : >"$backend_log"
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
      setsid "$backend_bin" >"$backend_log" 2>&1 </dev/null 9<&- &
    backend_pid=$!
    write_env
    local ready=''
    for _ in {1..240}; do
      if grep -q "Listening on" "$backend_log" 2>/dev/null; then
        ready=1
        break
      fi
      running "$backend_pid" || break
      sleep 0.5
    done
    [[ -n $ready ]]
  }
  reload_backend() {
    local mode=$1 next_bin=$backend_bin.next reload_wasm_args=(--if-stale) t
    [[ $mode != nocache ]] || reload_wasm_args=(--no-cache)
    state=reloading
    reload_error=''
    write_env
    if ! run_step wasm "$build_wasm_log" bun run --cwd web build:wasm "${reload_wasm_args[@]}"; then
      reload_error=wasm
      reload_gen=$((reload_gen + 1))
      state=ready
      write_env
      return 0
    fi
    if ! run_step server "$build_server_log" bash scripts/session-build.sh server "$next_bin" ||
      [[ $(tail -n1 "$build_server_log") != "$next_bin" || ! -x $next_bin ]]; then
      rm -f "$next_bin"
      reload_error=server
      reload_gen=$((reload_gen + 1))
      state=ready
      write_env
      return 0
    fi
    t=$(owned_target "$backend_pid" "$backend_bin")
    [[ -z $t ]] || stop_targets "$t"
    wait "$backend_pid" 2>/dev/null || true
    mv -f "$next_bin" "$backend_bin"
    start_backend || fail "backend" "$backend_log"
    reload_error=''
    reload_gen=$((reload_gen + 1))
    state=ready
    write_env
  }

  start_backend || fail "backend" "$backend_log"

  PLANRS_API_TARGET=http://127.0.0.1:$app_port \
    PLANRS_AGENT_OTEL_URL=http://127.0.0.1:$otel_port \
    PLANRS_DEV_SESSION_COOKIE=$session_cookie \
    PLANRS_DEV_PREVIEW_ID=$preview_id \
    setsid bun run --cwd web dev --host "$web_host" --port "$web_port" --strictPort \
    >"$vite_log" 2>&1 </dev/null 9<&- &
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
  local session_args=(--url "$web_url" --cookie-name "$session_cookie" --write-pages "$pages_file")
  if [[ -z $empty ]]; then
    session_args+=(--demo)
  fi
  run_step session /dev/null "${session_cmd[@]}" "${session_args[@]}" ||
    fail "session" "$session_log"

  state=ready
  write_env
  trap '' PIPE
  local reload_req=''
  trap 'reload_req=stale' USR1
  trap 'reload_req=nocache' USR2
  say "$(ready_line "$web_url")"
  { read_env && access_lines; } 2>/dev/null || true
  say "close this task, or run 'bash scripts/agent-env.sh down', to stop it"
  while :; do
    if [[ -n $reload_req ]]; then
      local mode=$reload_req
      reload_req=''
      reload_backend "$mode"
      continue
    fi
    wait -n || true
    if [[ -n $reload_req ]]; then
      local mode=$reload_req
      reload_req=''
      reload_backend "$mode"
      continue
    fi
    running "$otel_pid" || fail "otel exited" "$otel_log"
    running "$backend_pid" || fail "backend exited" "$backend_log"
    running "$vite_pid" || fail "vite exited" "$vite_log"
  done
}

cmd_reload() {
  local sig=USR1 timeout=1200
  while (($#)); do
    case $1 in
      --no-cache) sig=USR2 ;;
      --timeout)
        timeout=${2:?--timeout needs seconds}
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
  if ! read_env || ! live_supervisor; then
    echo "failed: no preview running; start it with bash scripts/agent-env.sh up" >&2
    return 1
  fi
  wait_ready "$timeout" 1 || return 1
  read_env || return 1
  local sup=${E[SUPERVISOR_PID]:-} start=${E[SUPERVISOR_START]:-}
  if ! is_supervisor "$sup" "$start"; then
    echo "failed: preview supervisor (pid ${sup:-unknown}) is running in another PID namespace; re-run 'reload' outside the sandbox" >&2
    return 1
  fi
  local prev_gen=${E[RELOAD_GEN]:-0}
  kill -"$sig" "$sup" 2>/dev/null || {
    echo "failed: could not signal preview supervisor (pid $sup)" >&2
    return 1
  }
  local deadline=$((SECONDS + timeout)) sent_at=$SECONDS
  while :; do
    if ! read_env || ! live_supervisor; then
      if [[ $(head -n1 "$supervisor_log" 2>/dev/null) == failed:* ]]; then
        cat "$supervisor_log" >&2
      else
        echo "failed: the preview stopped during reload" >&2
      fi
      return 1
    fi
    if ((${E[RELOAD_GEN]:-0} > prev_gen)) && [[ ${E[STATE]:-} == ready ]]; then
      if [[ -n ${E[RELOAD_ERROR]:-} ]]; then
        local err_log=$build_server_log
        [[ ${E[RELOAD_ERROR]} != wasm ]] || err_log=$build_wasm_log
        echo "failed: ${E[RELOAD_ERROR]} build" >&2
        [[ -s $err_log ]] && tail -n 20 "$err_log" >&2
        return 1
      fi
      echo "reloaded ${E[WEB_URL]}"
      return 0
    fi
    if [[ ${E[STATE]:-} == ready ]] && ((SECONDS - sent_at >= 2)); then
      kill -"$sig" "$sup" 2>/dev/null || true
      sent_at=$SECONDS
    fi
    if ((SECONDS >= deadline)); then
      echo "failed: timed out waiting for reload (logs: $deploy/$name.*.log)" >&2
      return 1
    fi
    sleep 0.2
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
require_ready() {
  if read_env && live_supervisor; then
    wait_ready 1200 1
    return
  fi
  echo "failed: no preview running; start it with bash scripts/agent-env.sh up" >&2
  return 1
}

cmd_shot() {
  local page=() route=() out='' width=1280 height=900 full='' target
  while (($#)); do
    case $1 in
      --page)
        page=(--page "${2:?--page needs a title}")
        shift
        ;;
      --route)
        route=(--route "${2:?--route needs a route}")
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
  if ((${#page[@]} && ${#route[@]})); then
    echo "failed: --page and --route cannot be used together" >&2
    return 2
  fi
  if [[ ! $width =~ ^[1-9][0-9]*$ || ! $height =~ ^[1-9][0-9]*$ ]]; then
    echo "failed: --width and --height take pixels" >&2
    return 2
  fi
  require_ready || return 1
  local mark=''
  if [[ -f ${E[OTEL_DB]:-$otel_db} ]]; then
    mark=$("${otel_cmd[@]}" mark --db "${E[OTEL_DB]:-$otel_db}" 2>/dev/null || true)
  fi
  target=$("${session_cmd[@]}" --url "${E[WEB_URL]}" --cookie-name "${E[SESSION_COOKIE]:-session}" --target-json "${page[@]}" "${route[@]}") ||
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
  "${session_cmd[@]}" --url "${E[WEB_URL]}" --cookie-name "${E[SESSION_COOKIE]:-session}" --blocks "${page[@]}"
  if [[ -n $mark ]]; then
    sleep 0.2
    "${otel_cmd[@]}" footer --db "${E[OTEL_DB]:-$otel_db}" --since "$mark" \
      --vite-log "$vite_log" --pg-log "$pg_log" --session-log "$session_log" \
      --shot-log "$shot_log" --backend-log "$backend_log" 2>/dev/null || true
  fi
}

cmd_user() {
  local username='' group=() password=()
  while (($#)); do
    case $1 in
      --group)
        group=(--group "${2:?--group needs a group}")
        shift
        ;;
      --password)
        password=(--password "${2:?--password needs a password}")
        shift
        ;;
      -h | --help)
        usage
        return 0
        ;;
      -*)
        echo "failed: unknown option $1" >&2
        return 2
        ;;
      *)
        if [[ -n $username ]]; then
          echo "failed: unexpected argument $1" >&2
          return 2
        fi
        username=$1
        ;;
    esac
    shift
  done
  if [[ -z $username ]]; then
    echo "Usage: scripts/agent-env.sh user [--worktree SLUG|PATH] <username> [--group GROUPS] [--password PASSWORD]" >&2
    return 2
  fi
  require_ready || return 1
  "${session_cmd[@]}" --url "${E[WEB_URL]}" --cookie-name "${E[SESSION_COOKIE]:-session}" \
    --create-user "$username" "${group[@]}" "${password[@]}"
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
  if (($#)); then
    echo "failed: unknown option $1" >&2
    return 2
  fi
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
  if (($#)); then
    echo "failed: unknown option $1" >&2
    return 2
  fi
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
      for _ in {1..50}; do
        live_supervisor || break
        sleep 0.1
      done
    fi
  elif live_supervisor; then
    echo "failed: preview supervisor (pid ${sup:-unknown}) is running in another PID namespace; re-run 'down' outside the sandbox" >&2
    return 1
  fi
  lock_deploy
  if read_env && ! live_supervisor; then
    clean_recorded
  fi
  unlock_deploy
}

cmd=${1:-up}
[[ $# -eq 0 ]] || shift
case $cmd in
  up) cmd_up "$@" ;;
  --fresh | --rebuild) cmd_up "$cmd" "$@" ;;
  reload) cmd_reload "$@" ;;
  wait) cmd_wait "$@" ;;
  shot) cmd_shot "$@" ;;
  blocks) cmd_blocks "$@" ;;
  user) cmd_user "$@" ;;
  mark) cmd_mark "$@" ;;
  inspect) cmd_inspect "$@" ;;
  run) cmd_run "$@" ;;
  status) cmd_status "$@" ;;
  down) cmd_down "$@" ;;
  __reap) cmd_reap "$@" ;;
  -h | --help | help) usage ;;
  *)
    usage >&2
    exit 2
    ;;
esac
