#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
installer="$PWD/scripts/install.sh"
shell="${INSTALL_SHELL:-sh}"
real_docker="$(command -v docker || true)"
setsid="$(command -v setsid || true)"
python3_bin="$(command -v python3 || true)"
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
check() {
  local name="$1"
  shift
  if "$@"; then pass "$name"; else fail "$name" "${out-}"; fi
}
says() { grep -qF -- "$1" <<<"$out"; }
no_up() { [[ -f "$1/docker.log" ]] && ! grep -q 'compose up' "$1/docker.log"; }
started() { grep -qx 'compose up -d' "$1/docker.log"; }
mode_600() { [[ -n "$(find "$1" -prune -perm 600)" ]]; }
env_value() { sed -n "s/^$2=//p" "$1/.env"; }

fakes="$work/bin"
standalone="$work/bin-standalone"
mkdir -p "$fakes" "$standalone"

cat >"$fakes/docker" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >>"$FAKE_LOG"
case "$*" in
"compose version --short") ;;
compose*) printf 'PLANRS_PORT=%s PLANRS_SECRET_KEY=%s PLANRS_PUBLIC_URL=%s PLANRS_LINK_PREVIEWS=%s PLANRS_OIDC_ISSUER=%s https_proxy=%s COMPOSE_PROJECT_NAME=%s COMPOSE_FILE=%s\n' \
  "${PLANRS_PORT-unset}" "${PLANRS_SECRET_KEY-unset}" "${PLANRS_PUBLIC_URL-unset}" \
  "${PLANRS_LINK_PREVIEWS-unset}" "${PLANRS_OIDC_ISSUER-unset}" "${https_proxy-unset}" \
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
  if [ -f "$FAKE_STATE/running" ]; then
    printf 'app\npostgres\n'
    if [ -f compose.yml ] && grep -q '^  caddy:$' compose.yml && [ -z "${FAKE_CADDY_STOPPED-}" ] && [ -z "${FAKE_CADDY_CRASHES-}" ]; then
      printf 'caddy\n'
    fi
  elif [ -f "$FAKE_STATE/partial" ]; then
    printf 'postgres\n'
  fi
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
"compose logs --tail 30 app caddy") echo "fake app and caddy logs" ;;
*)
  echo "$*" >>"$FAKE_UNEXPECTED"
  echo "fake docker: unexpected call: $*" >&2
  exit 99
  ;;
esac
EOF

cat >"$standalone/docker-compose" <<'EOF'
#!/bin/sh
case "$*" in
"version --short") echo "$FAKE_COMPOSE_VERSION" ;;
*) exec docker compose "$@" ;;
esac
EOF

cat >"$fakes/curl" <<'EOF'
#!/bin/sh
[ -f "$FAKE_STATE/running" ] || exit 7
echo call >>"$FAKE_STATE/curl-calls"
[ "$(wc -l <"$FAKE_STATE/curl-calls")" -gt "${FAKE_CURL_MISSES:-0}" ] || exit 7
if [ -n "${FAKE_SETUP_DONE-}" ]; then printf '{"required":false}'; else printf '{"required":true}'; fi
EOF

cat >"$fakes/ss" <<'EOF'
#!/bin/sh
echo "State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process"
for port in ${FAKE_BUSY_PORTS-}; do
  echo "LISTEN 0      4096   0.0.0.0:$port       0.0.0.0:*"
done
EOF

cat >"$fakes/sleep" <<'EOF'
#!/bin/sh
exit 0
EOF
chmod +x "$fakes"/* "$standalone"/*
tools="$work/tools"
mkdir -p "$tools"
for tool in sh bash dash busybox "$shell" cat od tr sed awk head tail ls mkdir mv rm chmod touch \
  date sleep find env script grep wc stty; do
  if found="$(command -v "$tool")" && [[ ! -e "$tools/${tool##*/}" ]]; then
    ln -s "$found" "$tools/${tool##*/}"
  fi
done
fake_path="$fakes:$tools"
bare="$tools"
unexpected="$work/unexpected.log"
: >"$unexpected"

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

run_tty() {
  local home="$1"
  local answers="$2"
  local send_eof="${3:-0}"
  shift 3
  mkdir -p "$home/state"
  code=0
  out="$(
    env -i PATH="$fake_path" HOME="$home" TERM=dumb \
      FAKE_LOG="$home/docker.log" FAKE_ENV_LOG="$home/env.log" FAKE_STATE="$home/state" \
      FAKE_UNEXPECTED="$unexpected" INSTALLER="$installer" SHELL_UNDER_TEST="$shell" \
      TTY_ANSWERS="$answers" TTY_SEND_EOF="$send_eof" "$@" \
      "$python3_bin" -c '
import os, pty, select, sys, termios, time

installer = os.environ["INSTALLER"]
shell = os.environ["SHELL_UNDER_TEST"]
raw_answers = os.environ["TTY_ANSWERS"]
send_eof = os.environ.get("TTY_SEND_EOF", "0") == "1"
if raw_answers == "__NONE__":
    lines = []
else:
    if raw_answers.endswith("\n__END__"):
        raw_answers = raw_answers[:-len("\n__END__")]
    elif raw_answers == "__END__":
        raw_answers = ""
    lines = raw_answers.split("\n")

with open(installer, "rb") as f:
    script_bytes = f.read()

in_r, in_w = os.pipe()
pid, master_fd = pty.fork()
if pid == 0:
    os.close(in_w)
    os.dup2(in_r, 0)
    os.close(in_r)
    os.execvp(shell, [shell])

os.close(in_r)
os.set_blocking(in_w, False)
os.set_blocking(master_fd, False)
buf = bytearray()
line_idx = 0
eof_sent = False
written = 0
sent_at_len = 0
prompt_seen_at = None
deadline = time.monotonic() + 20.0
timed_out = True

def waiting_for_prompt(data, after_pos):
    if len(data) <= after_pos:
        return False, False
    tail = data[after_pos:].decode("utf-8", errors="replace")
    last_line = tail.rsplit("\n", 1)[-1].lstrip("\r")
    if not last_line:
        return False, False
    is_prompt = (
        last_line.endswith(": ")
        or last_line.endswith("[Y/n] ")
        or last_line.endswith("[y/N] ")
    )
    is_secret = (
        is_prompt
        and "OIDC client secret" in last_line
        and "input will be visible" not in last_line
    )
    return is_prompt, is_secret

while time.monotonic() < deadline:
    rlist = [master_fd]
    wlist = [in_w] if written < len(script_bytes) else []
    r, w, _ = select.select(rlist, wlist, [], 0.02)
    if w:
        try:
            n = os.write(in_w, script_bytes[written:written + 8192])
            written += n
            if written >= len(script_bytes):
                os.close(in_w)
        except OSError:
            try:
                os.close(in_w)
            except OSError:
                pass
            written = len(script_bytes)
    if r:
        try:
            chunk = os.read(master_fd, 4096)
            if not chunk:
                timed_out = False
                break
            buf.extend(chunk)
        except OSError:
            timed_out = False
            break
    if written >= len(script_bytes):
        is_prompt, is_secret = waiting_for_prompt(buf, sent_at_len)
        if is_prompt:
            ready = True
            if is_secret:
                if prompt_seen_at is None:
                    prompt_seen_at = time.monotonic()
                try:
                    echo_on = bool(termios.tcgetattr(master_fd)[3] & termios.ECHO)
                except termios.error:
                    echo_on = False
                if echo_on and (time.monotonic() - prompt_seen_at) < 1.0:
                    ready = False
            if ready:
                prompt_seen_at = None
                if line_idx < len(lines):
                    try:
                        os.write(master_fd, (lines[line_idx] + "\n").encode())
                    except OSError:
                        timed_out = False
                        break
                    line_idx += 1
                    sent_at_len = len(buf)
                elif send_eof and not eof_sent:
                    try:
                        os.write(master_fd, b"\x04")
                    except OSError:
                        timed_out = False
                        break
                    eof_sent = True
                    sent_at_len = len(buf)
        else:
            prompt_seen_at = None
    wpid, status = os.waitpid(pid, os.WNOHANG)
    if wpid == pid:
        while True:
            try:
                chunk = os.read(master_fd, 4096)
                if not chunk:
                    break
                buf.extend(chunk)
            except OSError:
                break
        sys.stdout.buffer.write(buf)
        sys.stdout.buffer.flush()
        os.close(master_fd)
        sys.exit(os.waitstatus_to_exitcode(status))

if timed_out:
    os.kill(pid, 9)
    os.waitpid(pid, 0)
    sys.stdout.buffer.write(buf)
    sys.stdout.buffer.flush()
    os.close(master_fd)
    sys.exit(124)

_, status = os.waitpid(pid, 0)
sys.stdout.buffer.write(buf)
sys.stdout.buffer.flush()
os.close(master_fd)
sys.exit(os.waitstatus_to_exitcode(status))
' 2>&1
  )" || code=$?
}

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
check "FR-INSTALL-030 .env defaults cookie secure, link previews, and web push" \
  bash -c 'test "$0 $1 $2" = "true on true"' \
  "$(env_value "$dir" PLANRS_COOKIE_SECURE)" "$(env_value "$dir" PLANRS_LINK_PREVIEWS)" "$(env_value "$dir" PLANRS_WEB_PUSH)"
check "FR-INSTALL-030 compose.yml wires cookie, link previews, web push, and OIDC env vars" \
  bash -c 'grep -qF "PLANRS_COOKIE_SECURE: \${PLANRS_COOKIE_SECURE:-true}" "$0" &&
    grep -qF "PLANRS_LINK_PREVIEWS: \${PLANRS_LINK_PREVIEWS:-on}" "$0" &&
    grep -qF "PLANRS_WEB_PUSH: \${PLANRS_WEB_PUSH:-true}" "$0" &&
    grep -qF "PLANRS_OIDC_ISSUER: \${PLANRS_OIDC_ISSUER:-}" "$0"' "$dir/compose.yml"
check "FR-INSTALL-008 the port defaults to 3000" test "$(env_value "$dir" PLANRS_PORT)" = 3000
check "FR-INSTALL-008 the port is bound to loopback" test "$(env_value "$dir" PLANRS_BIND)" = 127.0.0.1
check "FR-INSTALL-005 the image is the published planrs image" \
  test "$(env_value "$dir" PLANRS_IMAGE)" = ghcr.io/sonalys/planrs:latest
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

home="$work/dot-dir"
mkdir -p "$home/work-dir"
run "$home" PLANRS_START=no PLANRS_DIR="$home/work-dir/."
check "FR-INSTALL-010 PLANRS_DIR ending in /. names the project after the folder" \
  grep -qx 'name: work-dir' "$home/work-dir/compose.yml"
run "$home" PLANRS_START=no PLANRS_DIR="$home/a/../b//"
check "FR-INSTALL-010 .. and extra slashes in PLANRS_DIR are resolved" \
  bash -c 'grep -qx "name: b" "$0/b/compose.yml" && test ! -e "$0/a"' "$home"

home="$work/http-lan"
run "$home" PLANRS_START=yes PLANRS_PUBLIC_URL=http://192.168.1.50:8080/ PLANRS_LINK_PREVIEWS=off \
  PLANRS_PLUGINS=on PLANRS_WEB_PUSH=false
dir="$home/planrs"
check "FR-INSTALL-031 plain HTTP LAN derives port 8080 from URL, sets bind 0.0.0.0 and cookie secure false" \
  bash -c 'test "$0 $1 $2 $3 $4 $5 $6" = "0.0.0.0 8080 false http://192.168.1.50:8080 off on false"' \
  "$(env_value "$dir" PLANRS_BIND)" "$(env_value "$dir" PLANRS_PORT)" \
  "$(env_value "$dir" PLANRS_COOKIE_SECURE)" "$(env_value "$dir" PLANRS_PUBLIC_URL)" \
  "$(env_value "$dir" PLANRS_LINK_PREVIEWS)" "$(env_value "$dir" PLANRS_PLUGINS)" \
  "$(env_value "$dir" PLANRS_WEB_PUSH)"
check "FR-INSTALL-031 plain HTTP LAN reports the public URL and plain HTTP note" \
  bash -c '[[ $0 == *"planrs is running at http://192.168.1.50:8080"* && $0 == *"PLANRS_COOKIE_SECURE=false"* ]]' "$out"

home="$work/https-proxy"
run "$home" PLANRS_START=yes PLANRS_PUBLIC_URL=https://notes.example.com https_proxy=http://proxy.corp:3128
dir="$home/planrs"
check "FR-INSTALL-032 HTTPS external proxy keeps 2 services and sets secure defaults" \
  bash -c 'test ! -e "$0/Caddyfile" && test "$1 $2 $3 $4" = "127.0.0.1 true https://notes.example.com https://notes.example.com"' \
  "$dir" "$(env_value "$dir" PLANRS_BIND)" "$(env_value "$dir" PLANRS_COOKIE_SECURE)" \
  "$(env_value "$dir" PLANRS_PUBLIC_URL)" "$(env_value "$dir" PLANRS_VAPID_SUBJECT)"
check "FR-INSTALL-032 exported https_proxy environment variable is preserved for child commands" \
  bash -c 'test -s "$0" && ! grep -qv "https_proxy=http://proxy.corp:3128" "$0"' "$home/env.log"
check "FR-INSTALL-032 HTTPS external proxy prints public URL and reverse proxy note" \
  bash -c '[[ $0 == *"planrs is running at https://notes.example.com"* && $0 == *"Point your reverse proxy for https://notes.example.com at http://127.0.0.1:3000"* ]]' "$out"

home="$work/https-caddy"
run "$home" PLANRS_START=yes PLANRS_PUBLIC_URL=https://notes.example.com PLANRS_HTTPS_PROXY=caddy \
  PLANRS_TLS_EMAIL=ops@example.com PLANRS_BIND=0.0.0.0 FAKE_BUSY_PORTS="80 443"
dir="$home/planrs"
check "FR-INSTALL-033 HTTPS Caddy creates compose.yml, Caddyfile, and .env" \
  test "$(cd "$dir" && find . -mindepth 1 | LC_ALL=C sort | tr '\n' ' ')" = "./.env ./Caddyfile ./compose.yml "
check "FR-INSTALL-033 Caddy .env records domain, TLS email, and mailto VAPID subject" \
  bash -c 'test "$0 $1 $2 $3" = "notes.example.com ops@example.com mailto:ops@example.com true"' \
  "$(env_value "$dir" PLANRS_DOMAIN)" "$(env_value "$dir" PLANRS_TLS_EMAIL)" \
  "$(env_value "$dir" PLANRS_VAPID_SUBJECT)" "$(env_value "$dir" PLANRS_COOKIE_SECURE)"
check "FR-INSTALL-033 Caddyfile wires PLANRS_TLS_EMAIL env var and proxies domain to app:3000" \
  bash -c 'grep -qF "email {\$PLANRS_TLS_EMAIL}" "$0/Caddyfile" &&
    grep -qF "{\$PLANRS_DOMAIN}" "$0/Caddyfile" &&
    grep -q "reverse_proxy app:3000" "$0/Caddyfile"' "$dir"
check "FR-INSTALL-033 compose.yml adds caddy service with PLANRS_TLS_EMAIL and volumes" \
  bash -c 'grep -q "^  caddy:$" "$0/compose.yml" &&
    grep -q "caddy:2-alpine" "$0/compose.yml" &&
    grep -qF "PLANRS_TLS_EMAIL: \${PLANRS_TLS_EMAIL:-}" "$0/compose.yml" &&
    grep -q "caddy_data:" "$0/compose.yml"' "$dir"
check "FR-INSTALL-033 busy ports 80/443 and non-loopback bind produce warnings" \
  bash -c '[[ $0 == *"Port 80 is already in use"* && $0 == *"Port 443 is already in use"* && $0 == *"bypassing Caddy"* ]]' "$out"
check "FR-INSTALL-033 Caddy install reports HTTPS URL and DNS note" \
  bash -c '[[ $0 == *"planrs is running at https://notes.example.com"* && $0 == *"Make sure DNS for https://notes.example.com"* ]]' "$out"
if [[ -n "$real_docker" ]] && "$real_docker" compose version >/dev/null 2>&1; then
  code=0
  out="$("$real_docker" compose --project-directory "$dir" config --quiet 2>&1)" || code=$?
  check "FR-INSTALL-033 docker compose accepts the generated Caddy stack" test "$code" -eq 0
fi
: >"$home/docker.log"
run "$home" PLANRS_START=yes FAKE_CADDY_STOPPED=1
check "FR-INSTALL-033 a Caddy install with caddy stopped is reported not running and restarted" \
  bash -c '[[ $0 == *"planrs is not running."* ]] && grep -qx "compose up -d" "$1/docker.log"' "$out" "$home"

home="$work/caddy-crashes"
run "$home" PLANRS_START=yes PLANRS_PUBLIC_URL=https://notes.example.com PLANRS_HTTPS_PROXY=caddy FAKE_CADDY_CRASHES=1
check "FR-INSTALL-033 a crashed Caddy container fails startup even when app answers and shows Caddy logs" \
  bash -c '[[ $0 -ne 0 && $1 == *"stopped while starting"* && $1 == *"fake app and caddy logs"* ]]' "$code" "$out"

home="$work/caddy-adopt"
mkdir -p "$home/planrs"
printf 'POSTGRES_PASSWORD=keepme\nPLANRS_DOMAIN=adopted.example.com\nPLANRS_TLS_EMAIL=a@example.com\nPLANRS_BIND=127.0.0.1\nPLANRS_PORT=3000\n' >"$home/planrs/.env"
before="$(cksum <"$home/planrs/.env")"
run "$home" PLANRS_START=yes
check "FR-INSTALL-033 adopting a Caddy .env keeps .env, writes caddy stack, and prints https domain" \
  bash -c '[[ $0 -eq 0 ]] && test "$(cksum <"$1/.env")" = "$2" &&
    grep -q "^  caddy:$" "$1/compose.yml" && test -f "$1/Caddyfile" &&
    [[ $3 == *"planrs is running at https://adopted.example.com"* && $3 == *"Make sure DNS for https://adopted.example.com"* ]]' \
  "$code" "$home/planrs" "$before" "$out"

home="$work/caddy-adopt-bad-domain"
mkdir -p "$home/planrs"
printf 'POSTGRES_PASSWORD=keepme\nPLANRS_DOMAIN=bad domain\n' >"$home/planrs/.env"
run "$home" PLANRS_START=no
check "FR-INSTALL-033 adopting a .env with invalid PLANRS_DOMAIN is refused before writing" \
  bash -c '[[ $0 -ne 0 && $1 == *"invalid PLANRS_DOMAIN"* ]] && test ! -e "$2/Caddyfile" && test ! -e "$2/compose.yml"' \
  "$code" "$out" "$home/planrs"

home="$work/caddy-adopt-bad-email"
mkdir -p "$home/planrs"
printf 'POSTGRES_PASSWORD=keepme\nPLANRS_DOMAIN=adopted.example.com\nPLANRS_TLS_EMAIL=bad@x.com } evil\n' >"$home/planrs/.env"
run "$home" PLANRS_START=no
check "FR-INSTALL-033 adopting a .env with invalid PLANRS_TLS_EMAIL is refused before writing" \
  bash -c '[[ $0 -ne 0 && $1 == *"invalid PLANRS_TLS_EMAIL"* ]] && test ! -e "$2/Caddyfile" && test ! -e "$2/compose.yml"' \
  "$code" "$out" "$home/planrs"

home="$work/oidc-full"
run "$home" PLANRS_START=yes PLANRS_PUBLIC_URL=https://notes.example.com \
  PLANRS_OIDC_ISSUER=https://auth.example.com/application/o/planrs/ \
  PLANRS_OIDC_CLIENT_ID=planrs-client \
  'PLANRS_OIDC_CLIENT_SECRET=sec$ret#1 "x"\' \
  "PLANRS_OIDC_NAME=O'Reilly \$SSO" \
  PLANRS_OIDC_USERNAME_CLAIM=email \
  PLANRS_OIDC_GROUPS_CLAIM=roles \
  PLANRS_OIDC_ALLOW_NEW_USERS=true \
  PLANRS_OIDC_LINK_EXISTING_USERS=true \
  PLANRS_OIDC_AUTO_REDIRECT=true \
  PLANRS_OIDC_DISABLE_PASSWORD_LOGIN=true \
  PLANRS_OIDC_GROUP_SYNC=true \
  PLANRS_OIDC_DEFAULT_GROUP=guest \
  'PLANRS_OIDC_GROUP_MAP=Admins=admin, Everyone='
dir="$home/planrs"
check "FR-INSTALL-034 full OIDC derives redirect URL from public URL and adds groups scope" \
  bash -c 'test "$0" = "https://notes.example.com/api/auth/oidc/callback" &&
    test "$1" = "'\''openid profile email groups'\''" &&
    test "$2 $3 $4 $5 $6 $7" = "true true true true true guest"' \
  "$(env_value "$dir" PLANRS_OIDC_REDIRECT_URL)" \
  "$(env_value "$dir" PLANRS_OIDC_SCOPES)" \
  "$(env_value "$dir" PLANRS_OIDC_ALLOW_NEW_USERS)" \
  "$(env_value "$dir" PLANRS_OIDC_LINK_EXISTING_USERS)" \
  "$(env_value "$dir" PLANRS_OIDC_AUTO_REDIRECT)" \
  "$(env_value "$dir" PLANRS_OIDC_DISABLE_PASSWORD_LOGIN)" \
  "$(env_value "$dir" PLANRS_OIDC_GROUP_SYNC)" \
  "$(env_value "$dir" PLANRS_OIDC_DEFAULT_GROUP)"
check "FR-INSTALL-034 OIDC install prints the callback URL reminder" \
  says 'Register this OIDC callback URL in your identity provider: https://notes.example.com/api/auth/oidc/callback'
if [[ -n "$real_docker" ]] && "$real_docker" compose version >/dev/null 2>&1; then
  code=0
  out="$("$real_docker" compose --project-directory "$dir" config 2>&1)" || code=$?
  check "FR-INSTALL-034 docker compose preserves trailing backslash and special characters in OIDC .env values" \
    bash -c '[[ $0 -eq 0 && $1 == *"sec\$\$ret#1 \"x\"\\"* && $1 == *"O'\''Reilly \$\$SSO"* && $1 == *"Admins=admin, Everyone="* ]]' \
    "$code" "$out"
fi

home="$work/oidc-false-flags"
run "$home" PLANRS_START=no PLANRS_OIDC_DISABLE_PASSWORD_LOGIN=false PLANRS_OIDC_ALLOW_NEW_USERS=false
check "FR-INSTALL-034 false OIDC booleans without issuer leave OIDC disabled" \
  bash -c '[[ $0 -eq 0 ]] && ! grep -q "^PLANRS_OIDC_ISSUER=" "$1/planrs/.env"' "$code" "$home"

declare -a bad_items=(
  PLANRS_PORT=80a PLANRS_PORT=0 PLANRS_PORT=03000 PLANRS_PORT=65536
  PLANRS_PORT=999999999999999999999 PLANRS_BIND=localhost
  PLANRS_BIND=::1 PLANRS_BIND=1.2.3 PLANRS_BIND=1.2.3.4.5 PLANRS_BIND=999.1.1.1
  PLANRS_BIND=010.0.0.1 PLANRS_BIND=1.2.3.4. "PLANRS_IMAGE=bad image" 'PLANRS_IMAGE=x$(id)'
  PLANRS_PUBLIC_URL=ftp://example.com PLANRS_PUBLIC_URL=https://example.com/path
  PLANRS_PUBLIC_URL=https://user@example.com PLANRS_HTTPS_PROXY=nginx
  PLANRS_HTTPS_PROXY=caddy PLANRS_HTTPS_PROXY=external PLANRS_TLS_EMAIL=not-an-email
  "PLANRS_TLS_EMAIL=bad@x.com } evil" 'PLANRS_TLS_EMAIL=ops@example.com\'
  PLANRS_COOKIE_SECURE=maybe PLANRS_LINK_PREVIEWS=true PLANRS_PLUGINS=yes
  PLANRS_WEB_PUSH=maybe PLANRS_VAPID_SUBJECT=http://insecure.example.com
  PLANRS_OIDC_DISABLE_PASSWORD_LOGIN=true PLANRS_OIDC_ALLOW_NEW_USERS=bogus
  PLANRS_OIDC_CLIENT_ID=planrs PLANRS_OIDC_ISSUER=not-a-url PLANRS_NONINTERACTIVE=maybe
)
for i in "${!bad_items[@]}"; do
  bad="${bad_items[$i]}"
  bhome="$work/bad-$((i + 1))"
  (
    mkdir -p "$bhome/state"
    rc=0
    env -i PATH="$fake_path" HOME="$bhome" FAKE_LOG="$bhome/docker.log" \
      FAKE_ENV_LOG="$bhome/env.log" FAKE_STATE="$bhome/state" \
      FAKE_UNEXPECTED="$bhome/unexpected.log" PLANRS_START=no "$bad" \
      "$setsid" "$shell" <"$installer" >"$bhome/out.log" 2>&1 || rc=$?
    printf '%s\n' "$rc" >"$bhome/rc"
  ) &
done
wait
for i in "${!bad_items[@]}"; do
  bad="${bad_items[$i]}"
  bhome="$work/bad-$((i + 1))"
  if [[ -s "$bhome/unexpected.log" ]]; then
    cat "$bhome/unexpected.log" >>"$unexpected"
  fi
  code="$(cat "$bhome/rc")"
  out="$(cat "$bhome/out.log")"
  check "FR-INSTALL-011 $bad is refused before anything is written" \
    bash -c '[[ $0 -ne 0 && $2 != *"integer expected"* && $2 != *"syntax error"* ]] && test ! -e "$1"' \
    "$code" "$bhome/planrs" "$out"
done

home="$work/bad-caddy-ip"
run "$home" PLANRS_START=no PLANRS_PUBLIC_URL=https://192.168.1.50 PLANRS_HTTPS_PROXY=caddy
check "FR-INSTALL-011 Caddy with an IP address is refused before writing" \
  bash -c '[[ $0 -ne 0 ]] && test ! -e "$1"' "$code" "$home/planrs"

home="$work/bad-caddy-port"
run "$home" PLANRS_START=no PLANRS_PUBLIC_URL=https://notes.example.com:8443 PLANRS_HTTPS_PROXY=caddy
check "FR-INSTALL-011 Caddy with a custom port is refused before writing" \
  bash -c '[[ $0 -ne 0 ]] && test ! -e "$1"' "$code" "$home/planrs"

home="$work/bad-proxy-http"
run "$home" PLANRS_START=no PLANRS_PUBLIC_URL=http://notes.example.com PLANRS_HTTPS_PROXY=external
check "FR-INSTALL-011 external HTTPS proxy with http:// URL is refused" \
  bash -c '[[ $0 -ne 0 ]] && test ! -e "$1"' "$code" "$home/planrs"

home="$work/bad-https-none"
run "$home" PLANRS_START=no PLANRS_PUBLIC_URL=https://notes.example.com PLANRS_HTTPS_PROXY=none
check "FR-INSTALL-011 PLANRS_HTTPS_PROXY=none with https:// URL is refused" \
  bash -c '[[ $0 -ne 0 ]] && test ! -e "$1"' "$code" "$home/planrs"

home="$work/bad-oidc-missing-id"
run "$home" PLANRS_START=no PLANRS_OIDC_ISSUER=https://id.example.com
check "FR-INSTALL-011 OIDC without client ID is refused" \
  bash -c '[[ $0 -ne 0 && $1 == *"PLANRS_OIDC_CLIENT_ID"* ]] && test ! -e "$2"' "$code" "$out" "$home/planrs"

home="$work/bad-oidc-blank-id"
run "$home" PLANRS_START=no PLANRS_PUBLIC_URL=https://notes.example.com \
  PLANRS_OIDC_ISSUER=https://id.example.com "PLANRS_OIDC_CLIENT_ID=   "
check "FR-INSTALL-011 whitespace-only OIDC client ID is refused" \
  bash -c '[[ $0 -ne 0 && $1 == *"PLANRS_OIDC_CLIENT_ID"* ]] && test ! -e "$2"' "$code" "$out" "$home/planrs"

home="$work/bad-oidc-missing-redirect"
run "$home" PLANRS_START=no PLANRS_OIDC_ISSUER=https://id.example.com PLANRS_OIDC_CLIENT_ID=planrs
check "FR-INSTALL-011 OIDC without redirect URL or public URL is refused" \
  bash -c '[[ $0 -ne 0 && $1 == *"PLANRS_OIDC_REDIRECT_URL"* ]] && test ! -e "$2"' "$code" "$out" "$home/planrs"

home="$work/bad-oidc-group"
run "$home" PLANRS_START=no PLANRS_PUBLIC_URL=https://notes.example.com \
  PLANRS_OIDC_ISSUER=https://id.example.com PLANRS_OIDC_CLIENT_ID=planrs PLANRS_OIDC_DEFAULT_GROUP=public
check "FR-INSTALL-011 OIDC default group 'public' is refused" \
  bash -c '[[ $0 -ne 0 && $1 == *"PLANRS_OIDC_DEFAULT_GROUP"* ]] && test ! -e "$2"' "$code" "$out" "$home/planrs"

home="$work/bad-oidc-map"
run "$home" PLANRS_START=no PLANRS_PUBLIC_URL=https://notes.example.com \
  PLANRS_OIDC_ISSUER=https://id.example.com PLANRS_OIDC_CLIENT_ID=planrs PLANRS_OIDC_GROUP_MAP=Admins=public
check "FR-INSTALL-011 OIDC group map targeting 'public' is refused" \
  bash -c '[[ $0 -ne 0 && $1 == *"PLANRS_OIDC_GROUP_MAP"* ]] && test ! -e "$2"' "$code" "$out" "$home/planrs"

home="$work/occupied"
mkdir -p "$home/planrs"
echo "services: {}" >"$home/planrs/compose.yaml"
run "$home" PLANRS_START=no
check "FR-INSTALL-021 a folder holding other files is refused" \
  bash -c '[[ $0 -ne 0 && $1 == *"not a planrs install folder"* ]] && test ! -e "$2"' \
  "$code" "$out" "$home/planrs/.env"

home="$work/caddy-only"
mkdir -p "$home/planrs"
echo "example.com {}" >"$home/planrs/Caddyfile"
run "$home" PLANRS_START=no
check "FR-INSTALL-021 a folder holding only a Caddyfile is refused" \
  bash -c '[[ $0 -ne 0 ]] && test ! -e "$1"' "$code" "$home/planrs/.env"

home="$work/env-dir"
mkdir -p "$home/planrs/.env"
run "$home" PLANRS_START=no
check "FR-INSTALL-021 a directory named .env is refused" \
  bash -c '[[ $0 -ne 0 ]] && test ! -e "$1"' "$code" "$home/planrs/compose.yml"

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

home="$work/no-tty"
run "$home"
check "FR-INSTALL-014 without a terminal planrs is not started" \
  bash -c '[[ $0 -eq 0 ]]' "$code"
check "FR-INSTALL-014 nothing is started" no_up "$home"
check "FR-INSTALL-014 it names PLANRS_START=yes" says 'PLANRS_START=yes'

home="$work/no-tty-ni-no"
run "$home" PLANRS_NONINTERACTIVE=no
check "FR-INSTALL-014 PLANRS_NONINTERACTIVE=no without a terminal reports no terminal" \
  bash -c '[[ $0 -eq 0 && $1 == *"No terminal to ask on"* && $1 != *"Non-interactive mode"* ]]' "$code" "$out"

home="$work/fresh"
dir="$home/planrs"
before="$(cat "$dir/compose.yml" "$dir/.env" | cksum)"
files_before="$(cd "$dir" && find . | LC_ALL=C sort)"
: >"$home/docker.log"
: >"$home/env.log"
run "$home" PLANRS_START=yes PLANRS_PORT=9999 PLANRS_SECRET_KEY=leaked \
  PLANRS_PUBLIC_URL=https://ignored.example.com PLANRS_LINK_PREVIEWS=off \
  PLANRS_OIDC_ISSUER=https://ignored.example.com \
  COMPOSE_PROJECT_NAME=other COMPOSE_FILE=other.yml
check "FR-INSTALL-017 a re-run reports the existing install" says 'already set up'
check "FR-INSTALL-017 a re-run leaves compose.yml and .env unchanged" \
  test "$(cat "$dir/compose.yml" "$dir/.env" | cksum)" = "$before"
check "FR-INSTALL-017 a re-run adds no file" test "$(cd "$dir" && find . | LC_ALL=C sort)" = "$files_before"
check "FR-INSTALL-017 .env stays private" mode_600 "$dir/.env"
check "FR-INSTALL-025 install settings on a re-run are reported" \
  bash -c '[[ $0 == *"Ignoring"* && $0 == *"PLANRS_PORT"* && $0 == *"PLANRS_PUBLIC_URL"* && $0 == *"PLANRS_LINK_PREVIEWS"* && $0 == *"PLANRS_OIDC_ISSUER"* ]]' "$out"
check "FR-INSTALL-025 with where to change them" says 'Change them in ~/planrs/.env'
check "FR-INSTALL-025 and never reach Compose, nor do PLANRS_SECRET_KEY or COMPOSE_* variables" \
  bash -c 'test -s "$0" &&
    ! grep -qv "PLANRS_PORT=unset PLANRS_SECRET_KEY=unset PLANRS_PUBLIC_URL=unset PLANRS_LINK_PREVIEWS=unset PLANRS_OIDC_ISSUER=unset https_proxy=unset COMPOSE_PROJECT_NAME=unset COMPOSE_FILE=unset" "$0"' "$home/env.log"
check "FR-INSTALL-019 a stopped install is reported as not running" says 'planrs is not running.'
check "FR-INSTALL-019 a stopped install is started" started "$home"
check "FR-INSTALL-015 once up it prints the address" says 'planrs is running at http://localhost:3000'
check "FR-INSTALL-027 it says to create the administrator" says 'create the administrator account'
check "FR-INSTALL-015 the exit status is 0" test "$code" -eq 0

: >"$home/docker.log"
run "$home" FAKE_SETUP_DONE=1
check "FR-INSTALL-018 a running install is reported with its address" \
  says 'planrs is running at http://localhost:3000'
check "FR-INSTALL-018 a running install is not started again" no_up "$home"
check "FR-INSTALL-018 it prints how to see logs, update, and stop" \
  bash -c '[[ $0 == *"logs -f app"* && $0 == *"pull"* && $0 == *" down"* ]]' "$out"
check "FR-INSTALL-027 once set up it no longer asks for the administrator" \
  bash -c '[[ $0 != *"create the administrator"* ]]' "$out"
rm "$home/state/running"
touch "$home/state/partial"
: >"$home/docker.log"
run "$home" PLANRS_START=yes
check "FR-INSTALL-019 an install with only the database up is started" started "$home"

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

home="$work/daemon-down"
run "$home" PLANRS_START=yes FAKE_DAEMON=down
check "FR-INSTALL-020 a stopped daemon is named, with a non-zero exit" \
  bash -c '[[ $0 -ne 0 && $1 == *"not running"* ]]' "$code" "$out"
check "FR-INSTALL-020 nothing is written" test ! -e "$home/planrs"

home="$work/daemon-denied"
run "$home" PLANRS_START=yes FAKE_DAEMON=denied
check "FR-INSTALL-020 a permission problem points at the docker group" \
  bash -c '[[ $0 -ne 0 && $1 == *"docker group"* ]]' "$code" "$out"

if [[ -n "$python3_bin" ]]; then
  for answer in n y empty; do
    home="$work/tty-$answer"
    typed="$answer"
    [[ "$answer" == empty ]] && typed=""
    answers="$(printf '\n\n\n\n\n\n%s\n__END__' "$typed")"
    run_tty "$home" "$answers" 0
    check "FR-INSTALL-012 wizard asks setup questions and start prompt ($answer)" \
      bash -c '[[ $0 == *"How will you access planrs?"* && $0 == *"Fetch link previews for pasted URLs?"* && $0 == *"Configure OpenID Connect (OIDC) single sign-on?"* && $0 == *"Start planrs now? [Y/n]"* ]]' "$out"
    check "FR-INSTALL-012 the installer exits 0 ($answer)" test "$code" -eq 0
    if [[ "$answer" == n ]]; then
      check "FR-INSTALL-012 answering n does not start planrs" no_up "$home"
    else
      check "FR-INSTALL-012 answering $answer starts planrs" started "$home"
    fi
  done

  home="$work/tty-n"
  : >"$home/docker.log"
  run_tty "$home" "y" 0
  check "FR-INSTALL-019 interactive re-run skips setup wizard and asks only to start" \
    bash -c '[[ $0 -eq 0 && $1 != *"How will you access planrs?"* && $1 == *"Start it now? [Y/n]"* ]] && grep -qx "compose up -d" "$2/docker.log"' \
    "$code" "$out" "$home"

  home="$work/tty-lan"
  answers="$(printf '2\n0.0.0.0\n8080\n192.168.1.50:8080\nn\ny\n\nn\ny')"
  run_tty "$home" "$answers" 0
  dir="$home/planrs"
  check "FR-INSTALL-035 interactive LAN HTTP wizard writes bind, port, URL, and toggles" \
    bash -c '[[ $0 -eq 0 ]] && test "$1 $2 $3 $4 $5 $6 $7" = "0.0.0.0 8080 http://192.168.1.50:8080 false off on false"' \
    "$code" "$(env_value "$dir" PLANRS_BIND)" "$(env_value "$dir" PLANRS_PORT)" \
    "$(env_value "$dir" PLANRS_PUBLIC_URL)" "$(env_value "$dir" PLANRS_COOKIE_SECURE)" \
    "$(env_value "$dir" PLANRS_LINK_PREVIEWS)" "$(env_value "$dir" PLANRS_PLUGINS)" \
    "$(env_value "$dir" PLANRS_WEB_PUSH)"
  check "FR-INSTALL-035 interactive LAN HTTP starts and prints public URL" \
    bash -c '[[ $0 == *"planrs is running at http://192.168.1.50:8080"* ]]' "$out"

  home="$work/tty-caddy-oidc"
  answers="$(printf '3\nplanrs.example.com\n2\nadmin@example.com\ny\ny\ny\n\ny\nhttps://auth.example.com\nplanrs-web\ns$ecret#1\n\nPocket ID\ny\ny\ny\nn\ny\nroles\nAdmins=admin, Guests=\nguest\n\nemail\ny')"
  run_tty "$home" "$answers" 0
  dir="$home/planrs"
  check "FR-INSTALL-036 interactive HTTPS Caddy + full OIDC wizard exits 0 and starts" \
    bash -c '[[ $0 -eq 0 ]] && grep -qx "compose up -d" "$1/docker.log"' "$code" "$home"
  check "FR-INSTALL-036 interactive Caddy + OIDC writes Caddyfile and all .env values" \
    bash -c 'test -f "$0/Caddyfile" &&
      test "$1 $2 $3" = "https://planrs.example.com planrs.example.com mailto:admin@example.com" &&
      test "$4 $5 $6" = "https://auth.example.com planrs-web https://planrs.example.com/api/auth/oidc/callback" &&
      test "$7 $8" = "'\''Pocket ID'\'' '\''openid profile email groups'\''" &&
      test "$9 ${10} ${11} ${12} ${13}" = "true true true false true" &&
      test "${14} ${15} ${16}" = "email roles guest" &&
      test "${17}" = "'\''Admins=admin, Guests='\''"' \
    "$dir" \
    "$(env_value "$dir" PLANRS_PUBLIC_URL)" "$(env_value "$dir" PLANRS_DOMAIN)" \
    "$(env_value "$dir" PLANRS_VAPID_SUBJECT)" "$(env_value "$dir" PLANRS_OIDC_ISSUER)" \
    "$(env_value "$dir" PLANRS_OIDC_CLIENT_ID)" "$(env_value "$dir" PLANRS_OIDC_REDIRECT_URL)" \
    "$(env_value "$dir" PLANRS_OIDC_NAME)" "$(env_value "$dir" PLANRS_OIDC_SCOPES)" \
    "$(env_value "$dir" PLANRS_OIDC_ALLOW_NEW_USERS)" "$(env_value "$dir" PLANRS_OIDC_LINK_EXISTING_USERS)" \
    "$(env_value "$dir" PLANRS_OIDC_AUTO_REDIRECT)" "$(env_value "$dir" PLANRS_OIDC_DISABLE_PASSWORD_LOGIN)" \
    "$(env_value "$dir" PLANRS_OIDC_GROUP_SYNC)" "$(env_value "$dir" PLANRS_OIDC_USERNAME_CLAIM)" \
    "$(env_value "$dir" PLANRS_OIDC_GROUPS_CLAIM)" "$(env_value "$dir" PLANRS_OIDC_DEFAULT_GROUP)" \
    "$(env_value "$dir" PLANRS_OIDC_GROUP_MAP)"
  check "FR-INSTALL-036 OIDC client secret is saved safely and not echoed on the terminal" \
    bash -c 'test "$0" = "'\''s\$ecret#1'\''" && [[ $1 != *"s\$ecret#1"* ]]' \
    "$(env_value "$dir" PLANRS_OIDC_CLIENT_SECRET)" "$out"
  if [[ -n "$real_docker" ]] && "$real_docker" compose version >/dev/null 2>&1; then
    code=0
    out="$("$real_docker" compose --project-directory "$dir" config --quiet 2>&1)" || code=$?
    check "FR-INSTALL-036 docker compose validates the interactive Caddy + OIDC stack" test "$code" -eq 0
  fi

  home="$work/tty-reprompt"
  answers="$(printf '9\n3\nhttp://plain.example.com\nhttps://proxy.example.com\n1\nnot-an-ip\n127.0.0.1\n99999\n4000\n\n\n\n\n\nn')"
  run_tty "$home" "$answers" 0
  dir="$home/planrs"
  check "FR-INSTALL-037 invalid answers re-prompt cleanly and produce a valid external HTTPS proxy install" \
    bash -c '[[ $0 -eq 0 ]] && test ! -e "$1/Caddyfile" &&
      test "$2 $3 $4" = "https://proxy.example.com 127.0.0.1 4000" &&
      [[ $5 == *"between 1 and 3"* && $5 == *"https:// URL"* && $5 == *"IPv4 address"* && $5 == *"between 1 and 65535"* ]]' \
    "$code" "$dir" "$(env_value "$dir" PLANRS_PUBLIC_URL)" \
    "$(env_value "$dir" PLANRS_BIND)" "$(env_value "$dir" PLANRS_PORT)" "$out"

  home="$work/tty-partial-env"
  answers="$(printf '\n\n\n\nhttps://auth.example.com\nplanrs\n\n\n\n\n\n\n\n\n\nn\n__END__')"
  run_tty "$home" "$answers" 0 PLANRS_PUBLIC_URL=http://localhost:8080 \
    PLANRS_OIDC_REDIRECT_URL=https://custom.example.com/cb
  dir="$home/planrs"
  check "FR-INSTALL-037 interactive partial env overrides suggest port 8080 and display custom OIDC callback" \
    bash -c '[[ $0 -eq 0 && $1 == *"Port [8080]:"* && $1 == *"Callback URL to register in your OIDC provider: https://custom.example.com/cb"* ]] &&
      test "$2 $3" = "8080 https://custom.example.com/cb"' \
    "$code" "$out" "$(env_value "$dir" PLANRS_PORT)" "$(env_value "$dir" PLANRS_OIDC_REDIRECT_URL)"

  home="$work/tty-proxy-none"
  answers="$(printf '1\n\n\n\n\n\nn\n__END__')"
  run_tty "$home" "$answers" 0 PLANRS_HTTPS_PROXY=none
  check "FR-INSTALL-037 interactive PLANRS_HTTPS_PROXY=none omits the HTTPS menu choice" \
    bash -c '[[ $0 -eq 0 && $1 != *"3) HTTPS"* ]] && test -f "$2/planrs/compose.yml"' "$code" "$out" "$home"

  home="$work/tty-noninteractive"
  run_tty "$home" "__NONE__" 0 PLANRS_NONINTERACTIVE=yes PLANRS_START=no
  check "FR-INSTALL-038 PLANRS_NONINTERACTIVE=yes skips prompts even on a terminal" \
    bash -c '[[ $0 -eq 0 && $1 != *"How will you access planrs?"* ]] && test -f "$2/planrs/compose.yml"' \
    "$code" "$out" "$home"

  home="$work/tty-eof"
  run_tty "$home" "1" 1
  check "FR-INSTALL-039 EOF during setup cancels cleanly without writing files" \
    bash -c '[[ $0 -ne 0 && $1 == *"Setup cancelled"* ]] && test ! -e "$2/planrs"' \
    "$code" "$out" "$home"
else
  printf 'skip FR-INSTALL-012 terminal prompt (python3 not found)\n'
fi

pipe_lines() {
  local dir="$1" count="$2" unexp="${3:-$unexpected}"
  mkdir -p "$dir/state"
  head -n "$count" "$installer" |
    env -i PATH="$fake_path" HOME="$dir" FAKE_LOG="$dir/docker.log" FAKE_ENV_LOG="$dir/env.log" \
      FAKE_STATE="$dir/state" FAKE_UNEXPECTED="$unexp" PLANRS_START=no \
      "$setsid" "$shell" >/dev/null 2>&1 || true
}
total_lines="$(wc -l <"$installer")"
pipe_lines "$work/cut-control" "$total_lines"
check "FR-INSTALL-002 control: the whole download through the same pipe installs" \
  test -f "$work/cut-control/planrs/compose.yml"
cut_jobs=0
cut_max_jobs=12
declare -A cut_seen=()
declare -a cut_keeps=()
add_cut() {
  local k="$1"
  if ((k >= 1 && k < total_lines)) && [[ -z "${cut_seen[$k]+x}" ]]; then
    cut_seen[$k]=1
    cut_keeps+=("$k")
  fi
}
for ((keep = 1; keep < total_lines; keep += 7)); do
  add_cut "$keep"
done
while IFS= read -r top_line; do
  add_cut "$top_line"
done < <(awk '
  /^[a-zA-Z_][a-zA-Z0-9_]*\(\) \{$/ { in_fn = 1; next }
  in_fn && /^\}$/ { in_fn = 0; print NR; next }
  !in_fn { print NR }
' "$installer")
add_cut $((total_lines - 1))
for keep in "${cut_keeps[@]}"; do
  pipe_lines "$work/cut-$keep" "$keep" "$work/cut-$keep/unexpected.log" &
  cut_jobs=$((cut_jobs + 1))
  if ((cut_jobs >= cut_max_jobs)); then
    wait -n || true
    cut_jobs=$((cut_jobs - 1))
  fi
done
wait
cut_ran=""
for keep in "${cut_keeps[@]}"; do
  if [[ -s "$work/cut-$keep/unexpected.log" ]]; then
    cat "$work/cut-$keep/unexpected.log" >>"$unexpected"
  fi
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
