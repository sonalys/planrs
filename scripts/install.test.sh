#!/usr/bin/env bash
# Acceptance tests for scripts/install.sh (FR-INSTALL, scripts/install.spec.md).
#
# Docker, Compose, curl, and ss are replaced by fakes on PATH, so no daemon,
# network, or free port is needed and nothing is started. The installer is
# piped into INSTALL_SHELL (default: sh) the way `curl ... | sh` runs it; CI
# runs it under Ubuntu's sh, which is dash (FR-INSTALL-001).
#
#   bash scripts/install.test.sh
#   INSTALL_SHELL=dash bash scripts/install.test.sh
set -euo pipefail

cd "$(dirname "$0")/.."
installer="$PWD/scripts/install.sh"
shell="${INSTALL_SHELL:-sh}"
real_docker="$(command -v docker || true)"
# Runs the installer with no controlling terminal, so it has no /dev/tty.
setsid="$(command -v setsid || true)"
if [[ -z "$setsid" ]]; then
  printf 'install-test: needs setsid (util-linux) to run the installer without a terminal\n' >&2
  exit 1
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

failures=0
pass() { printf 'ok   %s\n' "$1"; }
fail() {
  printf 'FAIL %s\n' "$1" >&2
  [[ -n "${2-}" ]] && printf '%s\n' "$2" | sed 's/^/     /' >&2
  failures=$((failures + 1))
}
check() { # check <name> <command...>
  local name="$1"
  shift
  if "$@"; then pass "$name"; else fail "$name" "${out-}"; fi
}
says() { grep -qF -- "$1" <<<"$out"; }
no_up() { [[ -f "$1/docker.log" ]] && ! grep -q 'compose up' "$1/docker.log"; }
started() { grep -qx 'compose up -d' "$1/docker.log"; }
mode_600() { [[ -n "$(find "$1" -prune -perm 600)" ]]; }
env_value() { sed -n "s/^$2=//p" "$1/.env"; }

# --- fakes -----------------------------------------------------------------

fakes="$work/bin"
standalone="$work/bin-standalone"
mkdir -p "$fakes" "$standalone"

cat >"$fakes/docker" <<'EOF'
#!/bin/sh
# Records each call in $FAKE_LOG and answers from the state in $FAKE_STATE.
printf '%s\n' "$*" >>"$FAKE_LOG"
# What Compose would see from the environment, once the installer is past its
# version check.
case "$*" in
"compose version --short") ;;
compose*) printf 'PLANRS_PORT=%s COMPOSE_PROJECT_NAME=%s COMPOSE_FILE=%s\n' "${PLANRS_PORT-unset}" \
  "${COMPOSE_PROJECT_NAME-unset}" "${COMPOSE_FILE-unset}" >>"$FAKE_ENV_LOG" ;;
esac
in_list() { case " $1 " in *" $2 "*) return 0 ;; esac; return 1; }
case "$*" in
"compose version --short")
  [ -z "${FAKE_NO_PLUGIN-}" ] || { echo "docker: 'compose' is not a docker command." >&2; exit 1; }
  echo "${FAKE_PLUGIN_VERSION:-2.99.0}"
  ;;
info)
  case ${FAKE_DAEMON:-up} in
  up) ;;
  denied) echo "permission denied while trying to connect to the Docker daemon socket" >&2; exit 1 ;;
  *) echo "Cannot connect to the Docker daemon. Is the docker daemon running?" >&2; exit 1 ;;
  esac
  ;;
"ps -aq --filter label=com.docker.compose.project="*)
  ! in_list "${FAKE_PROJECTS-}" "${4##*=}" || echo 0123456789ab
  ;;
"volume ls -q --filter label=com.docker.compose.project="*)
  ! in_list "${FAKE_VOLUMES-}" "${5##*=}" || echo "${5##*=}_postgres"
  ;;
"compose config --services")
  [ -f compose.yml ] || { echo "no configuration file provided: not found" >&2; exit 1; }
  ! grep -q '^INVALID' compose.yml || { echo "yaml: line 1: did not find expected key" >&2; exit 1; }
  awk '/^services:/ { s = 1; next } /^[^ #]/ { s = 0 }
    s && /^  [A-Za-z0-9_-]+:$/ { sub(/^  /, ""); sub(/:$/, ""); print }' compose.yml
  ;;
"compose ps --services --filter status=running")
  if [ -f "$FAKE_STATE/running" ]; then printf 'app\npostgres\n'
  elif [ -f "$FAKE_STATE/partial" ]; then printf 'postgres\n'; fi
  ;;
"compose up -d")
  [ -z "${FAKE_UP_FAILS-}" ] || { echo "Bind for 127.0.0.1:3000 failed: port is already allocated" >&2; exit 1; }
  rm -f "$FAKE_STATE/partial"
  if [ -n "${FAKE_APP_CRASHES-}" ]; then touch "$FAKE_STATE/created"; else touch "$FAKE_STATE/running"; fi
  ;;
"compose port app 3000")
  if [ -f "$FAKE_STATE/running" ] || [ -f "$FAKE_STATE/created" ]; then
    echo "$(sed -n 's/^PLANRS_BIND=//p' .env):$(sed -n 's/^PLANRS_PORT=//p' .env)"
  fi
  ;;
"compose logs --tail 30 app") echo "fake app logs" ;;
*)
  echo "$*" >>"$FAKE_UNEXPECTED"
  echo "fake docker: unexpected call: $*" >&2
  exit 99
  ;;
esac
EOF

cat >"$standalone/docker-compose" <<'EOF'
#!/bin/sh
# A standalone Compose binary of version $FAKE_COMPOSE_VERSION.
case "$*" in
"version --short") echo "$FAKE_COMPOSE_VERSION" ;;
*) exec docker compose "$@" ;;
esac
EOF

cat >"$fakes/curl" <<'EOF'
#!/bin/sh
# The app's setup status once the fake stack is running and has missed the
# first $FAKE_CURL_MISSES calls; no answer before.
[ -f "$FAKE_STATE/running" ] || exit 7
echo call >>"$FAKE_STATE/curl-calls"
[ "$(wc -l <"$FAKE_STATE/curl-calls")" -gt "${FAKE_CURL_MISSES:-0}" ] || exit 7
if [ -n "${FAKE_SETUP_DONE-}" ]; then printf '{"required":false}'; else printf '{"required":true}'; fi
EOF

cat >"$fakes/ss" <<'EOF'
#!/bin/sh
# Lists the ports in $FAKE_BUSY_PORTS as listening.
echo "State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process"
for port in ${FAKE_BUSY_PORTS-}; do
  echo "LISTEN 0      4096   0.0.0.0:$port       0.0.0.0:*"
done
EOF
chmod +x "$fakes"/* "$standalone"/*

# Only these tools and the fakes are on the installer's PATH, so a Docker or
# Compose installed on this machine cannot leak into a test.
tools="$work/tools"
mkdir -p "$tools"
for tool in sh bash dash busybox "$shell" cat od tr sed awk head ls mkdir mv rm chmod touch \
  date sleep find env script grep wc; do
  if found="$(command -v "$tool")" && [[ ! -e "$tools/${tool##*/}" ]]; then
    ln -s "$found" "$tools/${tool##*/}"
  fi
done
fake_path="$fakes:$tools"
bare="$tools"
unexpected="$work/unexpected.log"
: >"$unexpected"

# run <home> [VAR=value ...]: pipe the installer into the shell without a
# controlling terminal, like `curl ... | sh` from a script. Sets out and code.
run() {
  local home="$1"
  shift
  mkdir -p "$home/state"
  code=0
  out="$(
    env -i PATH="$fake_path" HOME="$home" FAKE_LOG="$home/docker.log" \
      FAKE_ENV_LOG="$home/env.log" FAKE_STATE="$home/state" FAKE_UNEXPECTED="$unexpected" \
      "$@" "$setsid" "$shell" <"$installer" 2>&1
  )" || code=$?
}

# --- FR-INSTALL-003: Docker or Compose missing -------------------------------

home="$work/no-docker"
mkdir -p "$home"
code=0
out="$(env -i PATH="$bare" HOME="$home" "$setsid" "$shell" <"$installer" 2>&1)" || code=$?
check "FR-INSTALL-003 without Docker it fails and says so" \
  bash -c '[[ $0 -ne 0 && $1 == *"Docker is not installed"* ]]' "$code" "$out"
check "FR-INSTALL-003 without Docker it writes nothing" test ! -e "$home/planrs"

home="$work/no-compose"
run "$home" FAKE_NO_PLUGIN=1 PLANRS_START=no
check "FR-INSTALL-003 without Compose it fails and says so" \
  bash -c '[[ $0 -ne 0 && $1 == *"Docker Compose v2 is not installed"* ]]' "$code" "$out"
check "FR-INSTALL-003 without Compose it writes nothing" test ! -e "$home/planrs"

home="$work/compose-v1"
run "$home" PATH="$standalone:$fake_path" FAKE_NO_PLUGIN=1 FAKE_COMPOSE_VERSION=1.25.0 PLANRS_START=no
check "FR-INSTALL-003 a Compose v1 binary is refused" \
  bash -c '[[ $0 -ne 0 && $1 == *"Compose v2"* ]] && test ! -e "$2"' "$code" "$out" "$home/planrs"

home="$work/podman-compose"
run "$home" FAKE_PLUGIN_VERSION=1.5.0 PLANRS_START=no
check "FR-INSTALL-003 podman-compose behind docker compose is refused" \
  bash -c '[[ $0 -ne 0 && $1 == *"podman-compose"* ]] && test ! -e "$2"' "$code" "$out" "$home/planrs"

home="$work/compose-standalone"
run "$home" PATH="$standalone:$fake_path" FAKE_NO_PLUGIN=1 FAKE_COMPOSE_VERSION=2.30.0 PLANRS_START=yes
check "FR-INSTALL-003 a standalone Compose v2 binary starts planrs" started "$home"
run "$home" PATH="$standalone:$fake_path" FAKE_NO_PLUGIN=1 FAKE_COMPOSE_VERSION=2.30.0
check "FR-INSTALL-018 a standalone Compose v2 binary sees planrs running" \
  says 'planrs is running at http://localhost:3000'

# --- FR-INSTALL-004 to 008, 013: first run, not started ----------------------

home="$work/fresh"
run "$home" PLANRS_START=no
dir="$home/planrs"
check "FR-INSTALL-004 first run exits 0" test "$code" -eq 0
check "FR-INSTALL-004 creates exactly compose.yml and .env" \
  test "$(cd "$dir" && find . -mindepth 1 | LC_ALL=C sort | tr '\n' ' ')" = "./.env ./compose.yml "
check "FR-INSTALL-006 .env is readable by its owner only" mode_600 "$dir/.env"
password="$(env_value "$dir" POSTGRES_PASSWORD)"
check "FR-INSTALL-006 the database password is 48 hex characters" \
  bash -c '[[ $0 =~ ^[0-9a-f]{48}$ ]]' "$password"
secret_key="$(env_value "$dir" PLANRS_SECRET_KEY)"
check "FR-INSTALL-028 the secret key is 64 hex characters" \
  bash -c '[[ $0 =~ ^[0-9a-f]{64}$ ]]' "$secret_key"
check "FR-INSTALL-028 compose.yml gives the app the secret key" \
  grep -qF 'PLANRS_SECRET_KEY: ${PLANRS_SECRET_KEY:-}' "$dir/compose.yml"
check "FR-INSTALL-029 .env turns plugins off" test "$(env_value "$dir" PLANRS_PLUGINS)" = off
check "FR-INSTALL-029 compose.yml gives the app the plugins switch" \
  grep -qF 'PLANRS_PLUGINS: ${PLANRS_PLUGINS:-off}' "$dir/compose.yml"
check "FR-INSTALL-008 the port defaults to 3000" test "$(env_value "$dir" PLANRS_PORT)" = 3000
check "FR-INSTALL-008 the port is bound to loopback" test "$(env_value "$dir" PLANRS_BIND)" = 127.0.0.1
check "FR-INSTALL-005 the image is the published planrs image" \
  test "$(env_value "$dir" PLANRS_IMAGE)" = ghcr.io/sonalys/planrs:dev
check "FR-INSTALL-005 the project is named after the folder" grep -qx 'name: planrs' "$dir/compose.yml"
check "FR-INSTALL-005 both services restart unless stopped" \
  test "$(grep -c 'restart: unless-stopped' "$dir/compose.yml")" -eq 2
check "FR-INSTALL-005 the app waits for a healthy database" \
  grep -q 'condition: service_healthy' "$dir/compose.yml"
check "FR-INSTALL-005 both services rotate their logs" \
  bash -c 'grep -q "max-size:" "$0" && test "$(grep -c "logging: \*logging" "$0")" -eq 2' "$dir/compose.yml"
check "FR-INSTALL-007 only the app publishes a port" \
  test "$(grep -c '^    ports:' "$dir/compose.yml")" -eq 1
check "FR-INSTALL-013 PLANRS_START=no does not start planrs" no_up "$home"
check "FR-INSTALL-013 PLANRS_START=no says how to start later" says 'cd ~/planrs && docker compose up -d'

if [[ -n "$real_docker" ]] && "$real_docker" compose version >/dev/null 2>&1; then
  code=0
  out="$("$real_docker" compose --project-directory "$dir" config --quiet 2>&1)" || code=$?
  check "FR-INSTALL-005 docker compose accepts the generated files" test "$code" -eq 0
else
  printf 'skip FR-INSTALL-005 docker compose config (no docker compose here)\n'
fi

home2="$work/fresh-2"
run "$home2" PLANRS_START=no
check "FR-INSTALL-006 a second install gets a different password" \
  test "$password" != "$(env_value "$home2/planrs" POSTGRES_PASSWORD)"
check "FR-INSTALL-028 a second install gets a different secret key" \
  test "$secret_key" != "$(env_value "$home2/planrs" PLANRS_SECRET_KEY)"

# --- FR-INSTALL-009 to 011: ports and install settings -----------------------

home="$work/busy"
run "$home" PLANRS_START=no FAKE_BUSY_PORTS="3000 3001"
check "FR-INSTALL-009 a busy 3000 moves to the next free port" \
  test "$(env_value "$home/planrs" PLANRS_PORT)" = 3002
check "FR-INSTALL-009 it says which port" says 'planrs will use port 3002'

home="$work/all-busy"
run "$home" PLANRS_START=no FAKE_BUSY_PORTS="$(seq -s ' ' 3000 3019)"
check "FR-INSTALL-009 with every candidate busy it keeps 3000 and warns" \
  bash -c 'test "$0" = 3000 && [[ $1 == *"all in use"* ]]' "$(env_value "$home/planrs" PLANRS_PORT)" "$out"

home="$work/settings"
run "$home" PLANRS_START=no PLANRS_DIR="$home/My Planrs" PLANRS_PORT=8080 \
  PLANRS_BIND=0.0.0.0 PLANRS_IMAGE=registry.example.com/planrs:v1
dir="$home/My Planrs"
check "FR-INSTALL-010 PLANRS_DIR, PORT, BIND, and IMAGE are written" \
  bash -c 'test "$0 $1 $2" = "8080 0.0.0.0 registry.example.com/planrs:v1"' \
  "$(env_value "$dir" PLANRS_PORT)" "$(env_value "$dir" PLANRS_BIND)" "$(env_value "$dir" PLANRS_IMAGE)"
check "FR-INSTALL-010 the project name follows Compose's rules for the folder" \
  grep -qx 'name: myplanrs' "$dir/compose.yml"
check "FR-INSTALL-010 printed commands quote the folder" says "cd ~/'My Planrs' && docker compose up -d"

bad_count=0
home="$work/dot-dir"
mkdir -p "$home/work-dir"
run "$home" PLANRS_START=no PLANRS_DIR="$home/work-dir/."
check "FR-INSTALL-010 PLANRS_DIR ending in /. names the project after the folder" \
  grep -qx 'name: work-dir' "$home/work-dir/compose.yml"
run "$home" PLANRS_START=no PLANRS_DIR="$home/a/../b//"
check "FR-INSTALL-010 .. and extra slashes in PLANRS_DIR are resolved" \
  bash -c 'grep -qx "name: b" "$0/b/compose.yml" && test ! -e "$0/a"' "$home"

# shellcheck disable=SC2016 # the $(id) must reach the installer unexpanded
for bad in PLANRS_PORT=80a PLANRS_PORT=0 PLANRS_PORT=65536 PLANRS_BIND=localhost \
  PLANRS_BIND=::1 PLANRS_BIND=1.2.3 PLANRS_BIND=1.2.3.4.5 PLANRS_BIND=999.1.1.1 \
  PLANRS_BIND=010.0.0.1 PLANRS_BIND=1.2.3.4. "PLANRS_IMAGE=bad image" 'PLANRS_IMAGE=x$(id)'; do
  home="$work/bad-$((++bad_count))"
  run "$home" PLANRS_START=no "$bad"
  check "FR-INSTALL-011 $bad is refused before anything is written" \
    bash -c '[[ $0 -ne 0 ]] && test ! -e "$1"' "$code" "$home/planrs"
done

# --- FR-INSTALL-021 to 023: the folder and the Compose project ---------------

home="$work/occupied"
mkdir -p "$home/planrs"
echo "services: {}" >"$home/planrs/compose.yaml"
run "$home" PLANRS_START=no
check "FR-INSTALL-021 a folder holding other files is refused" \
  bash -c '[[ $0 -ne 0 && $1 == *"not a planrs install folder"* ]] && test ! -e "$2"' \
  "$code" "$out" "$home/planrs/.env"

home="$work/hidden-only"
mkdir -p "$home/planrs/.git"
run "$home" PLANRS_START=no
check "FR-INSTALL-021 a folder holding only hidden files is refused" \
  bash -c '[[ $0 -ne 0 ]] && test ! -e "$1"' "$code" "$home/planrs/.env"

home="$work/regular-file"
mkdir -p "$home"
echo notes >"$home/planrs"
run "$home" PLANRS_START=no
check "FR-INSTALL-021 a regular file at the folder's path is refused" \
  bash -c '[[ $0 -ne 0 ]] && test "$(cat "$1")" = notes' "$code" "$home/planrs"

home="$work/env-only"
mkdir -p "$home/planrs"
printf 'POSTGRES_PASSWORD=keepme\nPLANRS_PORT=4000\nPLANRS_BIND=127.0.0.1\n' >"$home/planrs/.env"
echo stale >"$home/planrs/compose.yml.tmp"
before="$(cksum <"$home/planrs/.env")"
run "$home" PLANRS_START=no PLANRS_PORT=5000 FAKE_VOLUMES=planrs
check "FR-INSTALL-022 an existing .env is kept unchanged" \
  test "$(cksum <"$home/planrs/.env")" = "$before"
check "FR-INSTALL-022 compose.yml is written next to it" \
  bash -c '[[ $0 -eq 0 ]] && grep -qx "name: planrs" "$1"' "$code" "$home/planrs/compose.yml"
check "FR-INSTALL-025 settings that cannot apply are reported" says 'Ignoring PLANRS_PORT'

home="$work/env-no-password"
mkdir -p "$home/planrs"
printf 'PLANRS_PORT=4000\n' >"$home/planrs/.env"
run "$home" PLANRS_START=no
check "FR-INSTALL-021 a .env without a database password is not adopted" \
  bash -c '[[ $0 -ne 0 ]] && test ! -e "$1"' "$code" "$home/planrs/compose.yml"

home="$work/project-taken"
run "$home" PLANRS_START=no FAKE_VOLUMES=planrs
check "FR-INSTALL-023 volumes of the same project stop a new install" \
  bash -c '[[ $0 -ne 0 && $1 == *"project named '\''planrs'\''"* ]] && test ! -e "$2"' \
  "$code" "$out" "$home/planrs"
run "$home" PLANRS_START=no FAKE_PROJECTS=planrs
check "FR-INSTALL-023 containers of the same project stop a new install" \
  bash -c '[[ $0 -ne 0 ]] && test ! -e "$1"' "$code" "$home/planrs"
run "$home" PLANRS_START=no FAKE_PROJECTS=other FAKE_VOLUMES=other
check "FR-INSTALL-023 other projects do not" test -f "$home/planrs/compose.yml"

# --- FR-INSTALL-024: a compose.yml that is not planrs ------------------------

home="$work/foreign"
mkdir -p "$home/planrs"
printf 'services:\n  web:\n    image: nginx\n' >"$home/planrs/compose.yml"
run "$home" PLANRS_START=yes
check "FR-INSTALL-024 another stack's compose.yml is not started" \
  bash -c '[[ $0 -ne 0 && $1 == *"not a planrs stack"* ]]' "$code" "$out"
check "FR-INSTALL-024 nothing is started" no_up "$home"

home="$work/unreadable"
mkdir -p "$home/planrs"
printf 'INVALID: [\n' >"$home/planrs/compose.yml"
run "$home" PLANRS_START=yes
check "FR-INSTALL-024 a compose.yml that cannot be read is not started" \
  bash -c '[[ $0 -ne 0 && $1 == *"cannot be read"* && $1 == *"did not find expected key"* ]]' "$code" "$out"
check "FR-INSTALL-024 and is reported before saying planrs is set up" \
  bash -c '[[ $0 != *"already set up"* ]]' "$out"
check "FR-INSTALL-024 nothing is started there" no_up "$home"

# --- FR-INSTALL-014: no terminal, no PLANRS_START ----------------------------

home="$work/no-tty"
run "$home"
check "FR-INSTALL-014 without a terminal planrs is not started" \
  bash -c '[[ $0 -eq 0 ]]' "$code"
check "FR-INSTALL-014 nothing is started" no_up "$home"
check "FR-INSTALL-014 it names PLANRS_START=yes" says 'PLANRS_START=yes'

# --- FR-INSTALL-017, 019, 015, 025: re-run, then start -----------------------

home="$work/fresh"
dir="$home/planrs"
before="$(cat "$dir/compose.yml" "$dir/.env" | cksum)"
files_before="$(cd "$dir" && find . | LC_ALL=C sort)"
: >"$home/docker.log"
: >"$home/env.log"
run "$home" PLANRS_START=yes PLANRS_PORT=9999 COMPOSE_PROJECT_NAME=other COMPOSE_FILE=other.yml
check "FR-INSTALL-017 a re-run reports the existing install" says 'already set up'
check "FR-INSTALL-017 a re-run leaves compose.yml and .env unchanged" \
  test "$(cat "$dir/compose.yml" "$dir/.env" | cksum)" = "$before"
check "FR-INSTALL-017 a re-run adds no file" test "$(cd "$dir" && find . | LC_ALL=C sort)" = "$files_before"
check "FR-INSTALL-017 .env stays private" mode_600 "$dir/.env"
check "FR-INSTALL-025 install settings on a re-run are reported" says 'Ignoring PLANRS_PORT'
check "FR-INSTALL-025 with where to change them" says 'Change them in ~/planrs/.env'
check "FR-INSTALL-025 and never reach Compose, nor do COMPOSE_* variables" \
  bash -c 'test -s "$0" &&
    ! grep -qv "PLANRS_PORT=unset COMPOSE_PROJECT_NAME=unset COMPOSE_FILE=unset" "$0"' "$home/env.log"
check "FR-INSTALL-019 a stopped install is reported as not running" says 'planrs is not running.'
check "FR-INSTALL-019 a stopped install is started" started "$home"
check "FR-INSTALL-015 once up it prints the address" says 'planrs is running at http://localhost:3000'
check "FR-INSTALL-027 it says to create the administrator" says 'create the administrator account'
check "FR-INSTALL-015 the exit status is 0" test "$code" -eq 0

# --- FR-INSTALL-018: re-run while running -------------------------------------

: >"$home/docker.log"
run "$home" FAKE_SETUP_DONE=1
check "FR-INSTALL-018 a running install is reported with its address" \
  says 'planrs is running at http://localhost:3000'
check "FR-INSTALL-018 a running install is not started again" no_up "$home"
check "FR-INSTALL-018 it prints how to see logs, update, and stop" \
  bash -c '[[ $0 == *"logs -f app"* && $0 == *"pull"* && $0 == *" down"* ]]' "$out"
check "FR-INSTALL-027 once set up it no longer asks for the administrator" \
  bash -c '[[ $0 != *"create the administrator"* ]]' "$out"

# A database without its app is not running.
rm "$home/state/running"
touch "$home/state/partial"
: >"$home/docker.log"
run "$home" PLANRS_START=yes
check "FR-INSTALL-019 an install with only the database up is started" started "$home"

# --- FR-INSTALL-026: who can connect -----------------------------------------

home="$work/local-note"
run "$home" PLANRS_START=yes
check "FR-INSTALL-026 the default install says this computer only" \
  says 'accepts connections from this computer only'
home="$work/network-note"
run "$home" PLANRS_START=yes PLANRS_BIND=0.0.0.0
check "FR-INSTALL-026 a network install warns about the administrator account" \
  bash -c '[[ $0 == *"whoever opens it first creates the administrator"* && $0 != *"this computer only"* ]]' "$out"
home="$work/network-set-up"
run "$home" PLANRS_START=yes PLANRS_BIND=0.0.0.0 FAKE_SETUP_DONE=1
check "FR-INSTALL-026 with an administrator already there it does not warn" \
  bash -c '[[ $0 == *"accepts connections from other devices"* && $0 != *"whoever opens it first"* ]]' "$out"

# --- FR-INSTALL-016: a start that fails ---------------------------------------

home="$work/up-fails"
run "$home" PLANRS_START=yes FAKE_UP_FAILS=1
check "FR-INSTALL-016 a refused start exits non-zero" test "$code" -ne 0
check "FR-INSTALL-016 a refused start shows Docker's error" says 'port is already allocated'

home="$work/slow"
run "$home" PLANRS_START=yes FAKE_CURL_MISSES=2
check "FR-INSTALL-015 it keeps waiting until the app answers" \
  bash -c '[[ $0 -eq 0 && $1 == *"planrs is running at"* ]] && test "$(wc -l <"$2")" -eq 3' \
  "$code" "$out" "$home/state/curl-calls"

home="$work/crashes"
run "$home" PLANRS_START=yes FAKE_APP_CRASHES=1
check "FR-INSTALL-016 an app that stops while starting exits non-zero" \
  bash -c '[[ $0 -ne 0 && $1 == *"stopped while starting"* ]]' "$code" "$out"
check "FR-INSTALL-016 its logs are shown" says 'fake app logs'

# --- FR-INSTALL-020: daemon unreachable --------------------------------------

home="$work/daemon-down"
run "$home" PLANRS_START=yes FAKE_DAEMON=down
check "FR-INSTALL-020 a stopped daemon is named, with a non-zero exit" \
  bash -c '[[ $0 -ne 0 && $1 == *"not running"* ]]' "$code" "$out"
check "FR-INSTALL-020 nothing is written" test ! -e "$home/planrs"

home="$work/daemon-denied"
run "$home" PLANRS_START=yes FAKE_DAEMON=denied
check "FR-INSTALL-020 a permission problem points at the docker group" \
  bash -c '[[ $0 -ne 0 && $1 == *"docker group"* ]]' "$code" "$out"

# --- FR-INSTALL-012: the question is answered on the terminal ----------------

# `script` gives the installer a terminal while its stdin stays the pipe, as in
# `curl ... | sh` typed into a terminal.
if command -v script >/dev/null 2>&1 && grep -q -- '--command' <<<"$(script --help 2>&1)"; then
  for answer in n y empty; do
    home="$work/tty-$answer"
    mkdir -p "$home/state"
    typed="$answer"
    [[ "$answer" == empty ]] && typed=""
    code=0
    # shellcheck disable=SC2016 # expanded by the shell that script starts
    out="$(
      printf '%s\n' "$typed" | env -i PATH="$fake_path" HOME="$home" TERM=dumb \
        FAKE_LOG="$home/docker.log" FAKE_ENV_LOG="$home/env.log" FAKE_STATE="$home/state" \
        FAKE_UNEXPECTED="$unexpected" INSTALLER="$installer" SHELL_UNDER_TEST="$shell" \
        script -qec 'cat "$INSTALLER" | "$SHELL_UNDER_TEST"' /dev/null 2>&1
    )" || code=$?
    check "FR-INSTALL-012 the question is asked on the terminal ($answer)" says 'Start planrs now? [Y/n]'
    check "FR-INSTALL-012 the installer exits 0 ($answer)" test "$code" -eq 0
    if [[ "$answer" == n ]]; then
      check "FR-INSTALL-012 answering n does not start planrs" no_up "$home"
    else
      check "FR-INSTALL-012 answering $answer starts planrs" started "$home"
    fi
  done
else
  printf 'skip FR-INSTALL-012 terminal prompt (util-linux script not found)\n'
fi

# --- FR-INSTALL-002: a download cut short runs nothing ----------------------

pipe_lines() { # pipe_lines <home> <count>: the first <count> lines of the installer
  mkdir -p "$1/state"
  head -n "$2" "$installer" |
    env -i PATH="$fake_path" HOME="$1" FAKE_LOG="$1/docker.log" FAKE_ENV_LOG="$1/env.log" \
      FAKE_STATE="$1/state" FAKE_UNEXPECTED="$unexpected" PLANRS_START=no \
      "$setsid" "$shell" >/dev/null 2>&1 || true
}
total_lines="$(wc -l <"$installer")"
pipe_lines "$work/cut-control" "$total_lines"
check "FR-INSTALL-002 control: the whole download through the same pipe installs" \
  test -f "$work/cut-control/planrs/compose.yml"
cut_ran=""
for ((keep = 1; keep < total_lines; keep += 7)); do
  pipe_lines "$work/cut-$keep" "$keep"
  if [[ -e "$work/cut-$keep/planrs" || -s "$work/cut-$keep/docker.log" ]]; then
    cut_ran="$cut_ran $keep"
  fi
done
out="cut after line(s):$cut_ran"
check "FR-INSTALL-002 every cut-short download runs nothing" test -z "$cut_ran"

out="$(cat "$unexpected")"
check "the fakes received only calls they know" test ! -s "$unexpected"

if ((failures)); then
  printf 'install-test: %d failed (shell: %s)\n' "$failures" "$shell" >&2
  exit 1
fi
printf 'install-test: ok (shell: %s)\n' "$shell"
