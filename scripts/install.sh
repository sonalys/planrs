#!/bin/sh
# planrs installer: sets up a Docker Compose folder for planrs and starts it.
#
#   curl -fsSL https://raw.githubusercontent.com/sonalys/planrs/main/scripts/install.sh | sh
#
# Run it again at any time. An existing install is never changed: the script
# only checks whether planrs is running and offers to start it.
#
# Read on the first run only (the files hold them afterwards):
#   PLANRS_DIR    install folder                 default ~/planrs
#   PLANRS_PORT   port planrs is reachable on    default 3000, or the next free one
#   PLANRS_BIND   address that port is bound to  default 127.0.0.1 (this computer only)
#   PLANRS_IMAGE  planrs container image         default ghcr.io/sonalys/planrs:dev
# Read on every run:
#   PLANRS_START  yes or no: answer "Start planrs now?" without asking
#
# Behavior: scripts/install.spec.md (FR-INSTALL). Why: DR-0055.
#
# Everything happens inside main(), called on the last line, so a download cut
# short runs nothing (FR-INSTALL-002).

set -eu

INSTALL_URL='https://raw.githubusercontent.com/sonalys/planrs/main/scripts/install.sh'
DEFAULT_IMAGE='ghcr.io/sonalys/planrs:dev'
DEFAULT_PORT=3000

setup_output() {
	if [ -t 1 ] && [ -z "${NO_COLOR-}" ] && [ "${TERM-dumb}" != dumb ]; then
		bold=$(printf '\033[1m')
		red=$(printf '\033[31m')
		green=$(printf '\033[32m')
		yellow=$(printf '\033[33m')
		reset=$(printf '\033[0m')
	else
		bold='' red='' green='' yellow='' reset=''
	fi
}

say() { printf '%s\n' "$*"; }
step() { printf '%s==>%s %s\n' "$bold" "$reset" "$*"; }
ok() { printf '%s==>%s %s\n' "$green" "$reset" "$*"; }
warn() { printf '%swarning:%s %s\n' "$yellow" "$reset" "$*" >&2; }
die() {
	printf '%serror:%s %s\n' "$red" "$reset" "$*" >&2
	exit 1
}

# FR-INSTALL-003: Docker and Compose are checked before any file is written.
find_compose() {
	command -v docker >/dev/null 2>&1 ||
		die "Docker is not installed. Install Docker (https://docs.docker.com/get-docker/), then run this again."
	if docker compose version >/dev/null 2>&1; then
		compose_cmd='docker compose'
	elif command -v docker-compose >/dev/null 2>&1 && docker-compose version >/dev/null 2>&1; then
		compose_cmd='docker-compose'
	else
		die "Docker Compose is not installed. Install the Compose plugin (https://docs.docker.com/compose/install/), then run this again."
	fi
}

dc() {
	if [ "$compose_cmd" = 'docker compose' ]; then
		docker compose "$@"
	else
		docker-compose "$@"
	fi
}

# FR-INSTALL-020: tell a stopped daemon from one this user may not use.
check_daemon() {
	if ! daemon_error=$(docker info 2>&1 >/dev/null); then
		case $daemon_error in
		*[Pp]ermission\ denied*)
			die "This user may not use Docker. Add it to the docker group (sudo usermod -aG docker \"\$USER\"), log in again, then run this again."
			;;
		*)
			die "Docker is installed but not running. Start it (sudo systemctl start docker, or open Docker Desktop), then run this again."
			;;
		esac
	fi
}

resolve_dir() {
	if [ -n "${PLANRS_DIR-}" ]; then
		dir=$PLANRS_DIR
	elif [ -n "${HOME-}" ]; then
		dir=$HOME/planrs
	else
		die "HOME is not set; choose an install folder with PLANRS_DIR=/path/to/planrs."
	fi
	case $dir in
	/*) ;;
	*) dir=$(pwd)/$dir ;;
	esac
	shown_dir=$dir
	rerun="curl -fsSL $INSTALL_URL | sh"
	if [ -n "${PLANRS_DIR-}" ]; then
		rerun="curl -fsSL $INSTALL_URL | PLANRS_DIR='$dir' sh"
	fi
	if [ -n "${HOME-}" ]; then
		# shellcheck disable=SC2088 # shown to people, not expanded
		case $dir in
		"$HOME"/*) shown_dir="~${dir#"$HOME"}" ;;
		esac
	fi
}

port_in_use() {
	if command -v ss >/dev/null 2>&1; then
		ss -ltn 2>/dev/null | awk -v port="$1" '
			{ n = split($4, part, ":"); if (part[n] == port) found = 1 }
			END { exit found ? 0 : 1 }'
	elif command -v lsof >/dev/null 2>&1; then
		lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
	elif command -v nc >/dev/null 2>&1; then
		nc -z 127.0.0.1 "$1" >/dev/null 2>&1
	else
		return 1
	fi
}

# FR-INSTALL-009: the default port, or the next free one after it.
choose_port() {
	candidate=$DEFAULT_PORT
	while [ "$candidate" -lt $((DEFAULT_PORT + 20)) ]; do
		if ! port_in_use "$candidate"; then
			printf '%s' "$candidate"
			return 0
		fi
		candidate=$((candidate + 1))
	done
	printf '%s' "$DEFAULT_PORT"
}

# FR-INSTALL-006: 192 random bits, hex so it is safe inside DATABASE_URL.
random_password() {
	od -An -N24 -tx1 /dev/urandom | tr -d ' \n'
}

# A folder planrs may be installed into: missing, empty, or holding only what
# an interrupted run of this script left behind.
folder_is_free() {
	[ -e "$1" ] || return 0
	[ -d "$1" ] || return 1
	for entry in "$1"/* "$1"/.*; do
		case ${entry##*/} in
		. | .. | '*' | '.*' | .env | .env.tmp | compose.yml.tmp) ;;
		*) return 1 ;;
		esac
	done
	return 0
}

write_env() {
	cat <<EOF
# planrs settings, read by compose.yml in this folder.
# Keep this file private: it holds the database password, which must stay the
# same once the database exists. Apply a change with: docker compose up -d

# Container image. Update with: docker compose pull && docker compose up -d
PLANRS_IMAGE=$image

# Address and port planrs is reachable on. 127.0.0.1 accepts connections from
# this computer only; 0.0.0.0 accepts them from other devices too (see the
# sign-in note in compose.yml before you do that).
PLANRS_BIND=$bind
PLANRS_PORT=$port

POSTGRES_PASSWORD=$password
EOF
}

# FR-INSTALL-005, FR-INSTALL-007: the recommended stack.
write_compose() {
	cat <<'EOF'
# planrs, set up by https://github.com/sonalys/planrs/blob/main/scripts/install.sh
#
# Values that differ per install (image, address, port, database password) are
# in .env next to this file. After changing either file, apply the change with:
#   docker compose up -d
#
# Back up both volumes together: the database holds the records of the files
# stored in the blobs volume.

services:
  app:
    image: ${PLANRS_IMAGE:-ghcr.io/sonalys/planrs:dev}
    environment:
      DATABASE_URL: postgres://planrs:${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD in .env}@postgres:5432/planrs
      # Sign-in cookies are Secure: browsers keep them only over HTTPS or on
      # localhost. Serve planrs through an HTTPS reverse proxy to use it from
      # other devices. To sign in over plain HTTP on a network you trust
      # instead, set PLANRS_BIND=0.0.0.0 in .env and uncomment this line:
      # PLANRS_COOKIE_SECURE: "false"
      #
      # Keep the server from fetching pasted links to show their previews:
      # PLANRS_LINK_PREVIEWS: "off"
      #
      # Single sign-on (OpenID Connect) and every other setting:
      # https://github.com/sonalys/planrs#configuration
    ports:
      - "${PLANRS_BIND:-127.0.0.1}:${PLANRS_PORT:-3000}:3000"
    volumes:
      # Uploaded files; their records are in the database.
      - blobs:/app/data/blobs
    depends_on:
      postgres:
        condition: service_healthy
    restart: unless-stopped
    # Time to finish requests and save open documents on shutdown.
    stop_grace_period: 45s

  postgres:
    image: postgres:19-alpine
    # No ports: only the app reaches the database.
    environment:
      POSTGRES_DB: planrs
      POSTGRES_USER: planrs
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD in .env}
    volumes:
      - postgres:/var/lib/postgresql
    healthcheck:
      test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-p", "5432", "-U", "planrs"]
      interval: 5s
      timeout: 5s
      retries: 10
    restart: unless-stopped

volumes:
  postgres:
  blobs:
EOF
}

# FR-INSTALL-004 to FR-INSTALL-011, FR-INSTALL-021.
install_folder() {
	folder_is_free "$dir" ||
		die "$shown_dir already exists and is not a planrs install folder. Choose another one with PLANRS_DIR=/path/to/folder."

	image=${PLANRS_IMAGE:-$DEFAULT_IMAGE}
	bind=${PLANRS_BIND:-127.0.0.1}
	case $image in
	'' | *[!A-Za-z0-9._:/@-]*) die "PLANRS_IMAGE is not an image reference: '$image'." ;;
	esac
	case $bind in
	'' | *[!A-Za-z0-9.:-]*) die "PLANRS_BIND is not an address: '$bind'." ;;
	esac
	if [ -n "${PLANRS_PORT-}" ]; then
		port=$PLANRS_PORT
		case $port in
		'' | *[!0-9]*) die "PLANRS_PORT must be a port number, not '$port'." ;;
		esac
		[ "$port" -ge 1 ] && [ "$port" -le 65535 ] ||
			die "PLANRS_PORT must be between 1 and 65535, not '$port'."
		if port_in_use "$port"; then
			warn "Port $port is already in use; planrs cannot start until it is free or PLANRS_PORT in $shown_dir/.env names another."
		fi
	else
		port=$(choose_port)
		[ "$port" = "$DEFAULT_PORT" ] || say "Port $DEFAULT_PORT is in use; planrs will use port $port."
	fi
	password=$(random_password)
	[ ${#password} -eq 48 ] || die "Could not generate a database password from /dev/urandom."

	step "Setting up planrs in $shown_dir"
	mkdir -p "$dir"
	(
		umask 077
		write_env >"$dir/.env.tmp"
	)
	chmod 600 "$dir/.env.tmp"
	mv -f "$dir/.env.tmp" "$dir/.env"
	write_compose >"$dir/compose.yml.tmp"
	# compose.yml marks a finished install, so it is moved into place last.
	mv -f "$dir/compose.yml.tmp" "$dir/compose.yml"
	say "    $shown_dir/compose.yml  the planrs and PostgreSQL services"
	say "    $shown_dir/.env         port, image, and a generated database password"
}

# FR-INSTALL-012 to FR-INSTALL-014: the answer comes from the terminal, because
# stdin is the script itself under curl | sh.
confirm_start() {
	case ${PLANRS_START-} in
	[Yy] | [Yy][Ee][Ss] | 1 | [Tt][Rr][Uu][Ee]) return 0 ;;
	[Nn] | [Nn][Oo] | 0 | [Ff][Aa][Ll][Ss][Ee]) return 1 ;;
	'') ;;
	*) die "PLANRS_START must be yes or no, not '$PLANRS_START'." ;;
	esac
	if ! (: </dev/tty) 2>/dev/null; then
		say "No terminal to ask on, so planrs was not started. Set PLANRS_START=yes to start it without asking."
		return 1
	fi
	while :; do
		printf '%s [Y/n] ' "$1" >/dev/tty
		answer=''
		if ! read -r answer </dev/tty; then
			printf '\n' >/dev/tty
			return 1
		fi
		case $answer in
		'' | [Yy] | [Yy][Ee][Ss]) return 0 ;;
		[Nn] | [Nn][Oo]) return 1 ;;
		esac
	done
}

running_services() {
	dc ps --services --status running 2>/dev/null || true
}

is_running() {
	services=" $(running_services | tr '\n' ' ') "
	case $services in
	*" app "*) ;;
	*) return 1 ;;
	esac
	case $services in
	*" postgres "*) return 0 ;;
	*) return 1 ;;
	esac
}

# Sets url (what to open) and probe (what to poll) from the published port.
read_address() {
	address=$(dc port app 3000 2>/dev/null | head -n 1) || address=''
	[ -n "$address" ] || return 1
	host=${address%:*}
	published=${address##*:}
	case $host in
	'' | 0.0.0.0 | 127.0.0.1 | '[::]' | '::' | '[::1]' | localhost)
		url="http://localhost:$published"
		probe="http://127.0.0.1:$published/"
		;;
	*)
		url="http://$host:$published"
		probe="$url/"
		;;
	esac
}

# 0 when the app answers HTTP, 1 when it does not yet, 2 when it cannot be told.
http_answers() {
	if command -v curl >/dev/null 2>&1; then
		code=$(curl -s -o /dev/null -m 2 -w '%{http_code}' "$1" 2>/dev/null) || true
		[ "${code:-000}" != 000 ]
	elif command -v wget >/dev/null 2>&1; then
		wget -q -T 2 -O /dev/null "$1" >/dev/null 2>&1
	else
		return 2
	fi
}

print_commands() {
	say ""
	say "  Folder:  $shown_dir"
	say "  Logs:    cd $shown_dir && $compose_cmd logs -f app"
	say "  Update:  cd $shown_dir && $compose_cmd pull && $compose_cmd up -d"
	say "  Stop:    cd $shown_dir && $compose_cmd down"
	say "  Status:  $rerun"
}

print_access_note() {
	case $url in
	http://localhost:*)
		say ""
		say "planrs accepts connections from this computer only. To use it from other"
		say "devices, serve it over HTTPS through a reverse proxy; see compose.yml."
		;;
	esac
}

# FR-INSTALL-015, FR-INSTALL-016
start_planrs() {
	step "Starting planrs (the first start downloads the images)"
	dc up -d || die "planrs did not start; see the error above. Fix it, then run this again."
	read_address || {
		dc logs --tail 30 app >&2 || true
		die "planrs did not start. Its logs: cd $shown_dir && $compose_cmd logs app"
	}
	step "Waiting for planrs to answer at $url"
	waited=0
	while :; do
		status=0
		http_answers "$probe" || status=$?
		[ "$status" -eq 0 ] && break
		if [ "$status" -eq 2 ]; then
			say "Neither curl nor wget is installed, so planrs could not be checked; it may need a few more seconds."
			break
		fi
		if [ "$waited" -ge 120 ] || ! is_running; then
			dc logs --tail 30 app >&2 || true
			die "planrs did not come up. Its logs: cd $shown_dir && $compose_cmd logs app"
		fi
		sleep 1
		waited=$((waited + 1))
	done
	ok "planrs is running at $url"
}

main() {
	setup_output
	find_compose
	resolve_dir

	if [ -f "$dir/compose.yml" ]; then
		# FR-INSTALL-017: never touch an existing install.
		step "planrs is already set up in $shown_dir"
		fresh=0
	else
		install_folder
		fresh=1
	fi

	cd "$dir"
	# From here on .env decides; leftover install settings must not override it.
	unset PLANRS_IMAGE PLANRS_BIND PLANRS_PORT POSTGRES_PASSWORD

	check_daemon

	if is_running && read_address; then
		# FR-INSTALL-018
		ok "planrs is running at $url"
		print_commands
		return 0
	fi

	# FR-INSTALL-019
	if [ "$fresh" -eq 1 ]; then
		question='Start planrs now?'
	else
		say "planrs is not running."
		question='Start it now?'
	fi
	if confirm_start "$question"; then
		start_planrs
		if [ "$fresh" -eq 1 ]; then
			say ""
			say "Open $url and create the administrator account."
			print_access_note
		fi
		print_commands
	else
		say ""
		say "planrs is set up but not started. Start it with:"
		say "  cd $shown_dir && $compose_cmd up -d"
		say "or run this again:"
		say "  $rerun"
	fi
}

main "$@"
