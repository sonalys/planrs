#!/usr/bin/env bash
# Acceptance tests for scripts/install.sh (FR-INSTALL, scripts/install.spec.md).
#
# Docker, curl, and ss are replaced by fakes on PATH, so no daemon, network,
# or free port is needed and nothing is started. The installer is piped into
# INSTALL_SHELL (default: sh) the way `curl ... | sh` runs it; CI runs it
# under Ubuntu's sh, which is dash (FR-INSTALL-001).
#
#   bash scripts/install.test.sh
#   INSTALL_SHELL=dash bash scripts/install.test.sh
set -euo pipefail

cd "$(dirname "$0")/.."
installer="$PWD/scripts/install.sh"
shell="${INSTALL_SHELL:-sh}"
real_docker="$(command -v docker || true)"
setsid="$(command -v setsid)" # no controlling terminal, so no /dev/tty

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

# --- fakes -----------------------------------------------------------------

fakes="$work/bin"
mkdir -p "$fakes"

cat >"$fakes/docker" <<'EOF'
#!/bin/sh
# Records each call in $FAKE_LOG and answers from the state in $FAKE_STATE.
printf '%s\n' "$*" >>"$FAKE_LOG"
case "$*" in
"compose version") echo "Docker Compose version v2.99.0" ;;
info)
  case ${FAKE_DAEMON:-up} in
  up) ;;
  denied) echo "permission denied while trying to connect to the Docker daemon socket" >&2; exit 1 ;;
  *) echo "Cannot connect to the Docker daemon. Is the docker daemon running?" >&2; exit 1 ;;
  esac
  ;;
"compose ps --services --status running")
  if [ -f "$FAKE_STATE/running" ]; then printf 'app\npostgres\n'; fi
  ;;
"compose up -d")
  [ -z "${FAKE_UP_FAILS-}" ] || { echo "Bind for 127.0.0.1:3000 failed: port is already allocated" >&2; exit 1; }
  touch "$FAKE_STATE/running"
  ;;
"compose port app 3000")
  if [ -f "$FAKE_STATE/running" ]; then
    echo "$(sed -n 's/^PLANRS_BIND=//p' .env):$(sed -n 's/^PLANRS_PORT=//p' .env)"
  fi
  ;;
"compose logs --tail 30 app") echo "fake app logs" ;;
*) echo "fake docker: unexpected call: $*" >&2; exit 99 ;;
esac
EOF

cat >"$fakes/curl" <<'EOF'
#!/bin/sh
# Answers 200 once the fake stack is running, 000 (no connection) before.
if [ -f "$FAKE_STATE/running" ]; then printf 200; else printf 000; exit 7; fi
EOF

cat >"$fakes/ss" <<'EOF'
#!/bin/sh
# Lists the ports in $FAKE_BUSY_PORTS as listening.
echo "State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process"
for port in ${FAKE_BUSY_PORTS-}; do
  echo "LISTEN 0      4096   0.0.0.0:$port       0.0.0.0:*"
done
EOF
chmod +x "$fakes"/*

# A PATH with the fakes, or with only the basic tools and no Docker at all.
fake_path="$fakes:$PATH"
bare="$work/bare"
mkdir -p "$bare"
for tool in sh bash dash busybox cat od tr sed awk head ls mkdir mv chmod; do
  if found="$(command -v "$tool")"; then ln -s "$found" "$bare/$tool"; fi
done

# run <home> [VAR=value ...]: pipe the installer into the shell, without a
# controlling terminal, like `curl ... | sh` from a script. Sets out and code.
run() {
  local home="$1"
  shift
  mkdir -p "$home/state"
  code=0
  out="$(
    env -i PATH="$fake_path" HOME="$home" FAKE_LOG="$home/docker.log" \
      FAKE_STATE="$home/state" "$@" \
      "$setsid" "$shell" <"$installer" 2>&1
  )" || code=$?
}

calls() { cat "$1/docker.log" 2>/dev/null || true; }
mode() { stat -c %a "$1"; }

# --- FR-INSTALL-003: Docker missing ------------------------------------------

home="$work/no-docker"
mkdir -p "$home"
code=0
out="$(env -i PATH="$bare" HOME="$home" "$setsid" "$shell" <"$installer" 2>&1)" || code=$?
check "FR-INSTALL-003 without Docker it fails and says so" \
  bash -c '[[ $0 -ne 0 && $1 == *"Docker is not installed"* ]]' "$code" "$out"
check "FR-INSTALL-003 without Docker it writes nothing" test ! -e "$home/planrs"

# --- FR-INSTALL-004 to 008, 013: first run, not started ----------------------

home="$work/fresh"
run "$home" PLANRS_START=no
dir="$home/planrs"
check "FR-INSTALL-004 first run exits 0" test "$code" -eq 0
check "FR-INSTALL-004 creates ~/planrs/compose.yml" test -f "$dir/compose.yml"
check "FR-INSTALL-004 creates ~/planrs/.env" test -f "$dir/.env"
# shellcheck disable=SC2012 # the installer writes known, plain names
check "FR-INSTALL-004 leaves no temporary files" \
  test "$(ls -A "$dir" | LC_ALL=C sort | tr '\n' ' ')" = ".env compose.yml "
check "FR-INSTALL-006 .env is readable by its owner only" test "$(mode "$dir/.env")" = 600
password="$(sed -n 's/^POSTGRES_PASSWORD=//p' "$dir/.env")"
check "FR-INSTALL-006 the database password is 48 hex characters" \
  bash -c '[[ $0 =~ ^[0-9a-f]{48}$ ]]' "$password"
check "FR-INSTALL-008 the port defaults to 3000" grep -qx 'PLANRS_PORT=3000' "$dir/.env"
check "FR-INSTALL-008 the port is bound to loopback" grep -qx 'PLANRS_BIND=127.0.0.1' "$dir/.env"
check "FR-INSTALL-005 the image is the published planrs image" \
  grep -qx 'PLANRS_IMAGE=ghcr.io/sonalys/planrs:dev' "$dir/.env"
check "FR-INSTALL-005 both services restart unless stopped" \
  test "$(grep -c 'restart: unless-stopped' "$dir/compose.yml")" -eq 2
check "FR-INSTALL-005 the app waits for a healthy database" \
  grep -q 'condition: service_healthy' "$dir/compose.yml"
check "FR-INSTALL-007 only the app publishes a port" \
  test "$(grep -c '^    ports:' "$dir/compose.yml")" -eq 1
check "FR-INSTALL-013 PLANRS_START=no does not start planrs" \
  bash -c '! grep -q "compose up" "$0"' "$home/docker.log"
check "FR-INSTALL-013 PLANRS_START=no says how to start later" \
  grep -q 'up -d' <<<"$out"

if [[ -n "$real_docker" ]] && "$real_docker" compose version >/dev/null 2>&1; then
  code=0
  out="$("$real_docker" compose --project-directory "$dir" config --quiet 2>&1)" || code=$?
  check "FR-INSTALL-005 docker compose accepts the generated files" test "$code" -eq 0
else
  printf 'skip FR-INSTALL-005 docker compose config (no docker compose here)\n'
fi

# --- FR-INSTALL-006: every install gets its own password ---------------------

home2="$work/fresh-2"
run "$home2" PLANRS_START=no
check "FR-INSTALL-006 a second install gets a different password" \
  test "$password" != "$(sed -n 's/^POSTGRES_PASSWORD=//p' "$home2/planrs/.env")"

# --- FR-INSTALL-009 to 011: busy port and install settings --------------------------

home="$work/busy"
run "$home" PLANRS_START=no FAKE_BUSY_PORTS="3000 3001"
check "FR-INSTALL-009 a busy 3000 moves to the next free port" \
  grep -qx 'PLANRS_PORT=3002' "$home/planrs/.env"

home="$work/settings"
run "$home" PLANRS_START=no PLANRS_DIR="$home/elsewhere" PLANRS_PORT=8080 \
  PLANRS_BIND=0.0.0.0 PLANRS_IMAGE=registry.example.com/planrs:v1
check "FR-INSTALL-010 PLANRS_DIR, PORT, BIND, and IMAGE are honored" \
  bash -c 'grep -qx PLANRS_PORT=8080 "$0" && grep -qx PLANRS_BIND=0.0.0.0 "$0" &&
    grep -qx PLANRS_IMAGE=registry.example.com/planrs:v1 "$0"' "$home/elsewhere/.env"

home="$work/bad-port"
run "$home" PLANRS_START=no PLANRS_PORT=80a
check "FR-INSTALL-011 an invalid PLANRS_PORT is refused before writing" \
  bash -c '[[ $0 -ne 0 ]] && test ! -e "$1"' "$code" "$home/planrs"

# --- FR-INSTALL-021: a folder that is not ours -------------------------------

home="$work/occupied"
mkdir -p "$home/planrs"
echo "services: {}" >"$home/planrs/compose.yaml"
run "$home" PLANRS_START=no
check "FR-INSTALL-021 a non-empty folder is refused" \
  bash -c '[[ $0 -ne 0 && $1 == *"not a planrs install folder"* ]]' "$code" "$out"
check "FR-INSTALL-021 nothing is written into it" test ! -e "$home/planrs/.env"

# --- FR-INSTALL-014: no terminal, no PLANRS_START --------------------------------

home="$work/no-tty"
run "$home"
check "FR-INSTALL-014 without a terminal planrs is not started" \
  bash -c '[[ $0 -eq 0 ]] && ! grep -q "compose up" "$1"' "$code" "$home/docker.log"
check "FR-INSTALL-014 without a terminal it names PLANRS_START=yes" \
  grep -q 'PLANRS_START=yes' <<<"$out"

# --- FR-INSTALL-017, 019, 015: re-run, then start ----------------------------

home="$work/fresh"
dir="$home/planrs"
before="$(cat "$dir/compose.yml" "$dir/.env" | cksum)"
: >"$home/docker.log"
run "$home" PLANRS_START=yes
check "FR-INSTALL-017 a re-run reports the existing install" grep -q 'already set up' <<<"$out"
check "FR-INSTALL-017 a re-run leaves compose.yml and .env unchanged" \
  test "$(cat "$dir/compose.yml" "$dir/.env" | cksum)" = "$before"
check "FR-INSTALL-019 a stopped install is started" grep -qx 'compose up -d' "$home/docker.log"
check "FR-INSTALL-015 once up it prints the address" \
  grep -q 'planrs is running at http://localhost:3000' <<<"$out"
check "FR-INSTALL-015 the exit status is 0" test "$code" -eq 0

# --- FR-INSTALL-018: re-run while running -------------------------------------

: >"$home/docker.log"
run "$home"
check "FR-INSTALL-018 a running install is reported with its address" \
  grep -q 'planrs is running at http://localhost:3000' <<<"$out"
check "FR-INSTALL-018 a running install is not started again" \
  bash -c '! grep -q "compose up" "$0"' "$home/docker.log"
check "FR-INSTALL-018 it prints how to see logs, update, and stop" \
  bash -c '[[ $0 == *"logs -f app"* && $0 == *"pull"* && $0 == *" down"* ]]' "$out"

# --- FR-INSTALL-016: a start that fails ---------------------------------------

home="$work/up-fails"
run "$home" PLANRS_START=yes FAKE_UP_FAILS=1
check "FR-INSTALL-016 a failed start exits non-zero" test "$code" -ne 0
check "FR-INSTALL-016 a failed start shows Docker's error" \
  grep -q 'port is already allocated' <<<"$out"

# --- FR-INSTALL-020: daemon unreachable --------------------------------------

home="$work/daemon-down"
run "$home" PLANRS_START=yes FAKE_DAEMON=down
check "FR-INSTALL-020 a stopped daemon is named, with a non-zero exit" \
  bash -c '[[ $0 -ne 0 && $1 == *"not running"* ]]' "$code" "$out"
check "FR-INSTALL-020 the files stay for the next run" test -f "$home/planrs/compose.yml"

home="$work/daemon-denied"
run "$home" PLANRS_START=yes FAKE_DAEMON=denied
check "FR-INSTALL-020 a permission problem points at the docker group" \
  bash -c '[[ $0 -ne 0 && $1 == *"docker group"* ]]' "$code" "$out"

# --- FR-INSTALL-012: the question is answered on the terminal ----------------

# `script` gives the installer a terminal while its stdin stays the pipe, as in
# `curl ... | sh` typed into a terminal.
if command -v script >/dev/null 2>&1 && grep -q -- '--command' <<<"$(script --help 2>&1)"; then
  for answer in n y; do
    home="$work/tty-$answer"
    mkdir -p "$home/state"
    code=0
    # shellcheck disable=SC2016 # expanded by the shell that script starts
    out="$(
      printf '%s\n' "$answer" | env -i PATH="$fake_path" HOME="$home" TERM=dumb \
        FAKE_LOG="$home/docker.log" FAKE_STATE="$home/state" \
        INSTALLER="$installer" SHELL_UNDER_TEST="$shell" \
        script -qec 'cat "$INSTALLER" | "$SHELL_UNDER_TEST"' /dev/null 2>&1
    )" || code=$?
    check "FR-INSTALL-012 the question is asked on the terminal ($answer)" \
      grep -q 'Start planrs now? \[Y/n\]' <<<"$out"
    if [[ "$answer" == y ]]; then
      check "FR-INSTALL-012 answering y starts planrs" grep -qx 'compose up -d' "$home/docker.log"
    else
      check "FR-INSTALL-012 answering n does not start planrs" \
        bash -c '! grep -q "compose up" "$0"' "$home/docker.log"
    fi
  done
else
  printf 'skip FR-INSTALL-012 terminal prompt (util-linux script not found)\n'
fi

# --- FR-INSTALL-002: a download cut short runs nothing ----------------------

total_lines="$(wc -l <"$installer")"
cut_ran=""
for ((keep = 1; keep < total_lines; keep += 7)); do
  home="$work/cut-$keep"
  mkdir -p "$home/state"
  head -n "$keep" "$installer" |
    env -i PATH="$fake_path" HOME="$home" FAKE_LOG="$home/docker.log" \
      FAKE_STATE="$home/state" PLANRS_START=no "$setsid" "$shell" >/dev/null 2>&1 || true
  if [[ -e "$home/planrs" || -s "$home/docker.log" ]]; then cut_ran="$cut_ran $keep"; fi
done
out="cut after line(s):$cut_ran"
check "FR-INSTALL-002 every cut-short download runs nothing" test -z "$cut_ran"

if ((failures)); then
  printf 'install-test: %d failed (shell: %s)\n' "$failures" "$shell" >&2
  exit 1
fi
printf 'install-test: ok (shell: %s)\n' "$shell"
