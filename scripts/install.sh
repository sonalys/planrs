#!/bin/sh
# planrs installer: sets up a Docker Compose folder for planrs and starts it.
#
#   curl -fsSL https://raw.githubusercontent.com/sonalys/planrs/main/scripts/install.sh | sh
#
# Run it again at any time. An existing install is never changed: the script
# only checks whether planrs is running and offers to start it.
#
# Read on every run:
#   PLANRS_DIR    install folder                 default ~/planrs
#   PLANRS_START  yes or no: answer "Start planrs now?" without asking
# Read on the first run only (.env holds them afterwards):
#   PLANRS_PORT   port planrs is reachable on    default 3000, or the next free one
#   PLANRS_BIND   IPv4 address of that port      default 127.0.0.1 (this computer only)
#   PLANRS_IMAGE  planrs container image         default ghcr.io/sonalys/planrs:dev
#
# Behavior: scripts/install.spec.md (FR-INSTALL). Why: DR-0055.
#
# Every command with an effect runs inside main(), called on the last line, so
# a download cut short runs nothing (FR-INSTALL-002).

set -eu

INSTALL_URL='https://raw.githubusercontent.com/sonalys/planrs/main/scripts/install.sh'
DEFAULT_IMAGE='ghcr.io/sonalys/planrs:dev'
DEFAULT_PORT=3000
START_TIMEOUT=120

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

# Quote a word for a command people copy; a leading ~/ stays expandable.
shell_quote() {
	case $1 in
	'' | *[!A-Za-z0-9_./:@%+=-]*)
		printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
		;;
	*) printf '%s' "$1" ;;
	esac
}
path_quote() {
	# shellcheck disable=SC2088 # a literal ~/ that the reader's shell expands
	case $1 in
	'~/'*) printf '~/%s' "$(shell_quote "${1#'~/'}")" ;;
	*) shell_quote "$1" ;;
	esac
}

# True when the whitespace-separated list $1 holds the word $2.
has_word() {
	case " $(printf '%s' "$1" | tr '\n\t' '  ') " in
	*" $2 "*) return 0 ;;
	*) return 1 ;;
	esac
}

# Compose v2 or later. Compose v1 and podman-compose (which Podman's
# `docker compose` may hand the call to) answer 1.x and lack what is used here.
compose_v2() {
	case $1 in
	'' | 1.* | v1.* | *podman-compose*) return 1 ;;
	*) return 0 ;;
	esac
}

# FR-INSTALL-003: Docker and Compose v2 are checked before any file is written.
find_compose() {
	command -v docker >/dev/null 2>&1 ||
		die "Docker is not installed. Install Docker (https://docs.docker.com/get-docker/), then run this again."
	if version=$(docker compose version --short 2>/dev/null) && compose_v2 "$version"; then
		compose_cmd='docker compose'
		return 0
	fi
	if command -v docker-compose >/dev/null 2>&1 &&
		version=$(docker-compose version --short 2>/dev/null) && compose_v2 "$version"; then
		compose_cmd='docker-compose'
		return 0
	fi
	die "Docker Compose v2 is not installed (Compose v1 and podman-compose do not work). Install the Compose plugin (https://docs.docker.com/compose/install/), then run this again."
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

# An absolute path without ., .., or repeated and trailing slashes, so the
# folder and its project are named like the folder Compose sees.
normalize_path() {
	printf '%s\n' "$1" | awk -F/ '{
		n = 0
		for (i = 1; i <= NF; i++) {
			if ($i == "" || $i == ".") continue
			if ($i == "..") { if (n > 0) n--; continue }
			part[++n] = $i
		}
		out = ""
		for (i = 1; i <= n; i++) out = out "/" part[i]
		print (out == "" ? "/" : out)
	}'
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
	dir=$(normalize_path "$dir")
	shown_dir=$dir
	if [ -n "${HOME-}" ] && [ "$HOME" != / ]; then
		# shellcheck disable=SC2088 # shown to people, not expanded
		case $dir in
		"$HOME"/*) shown_dir="~${dir#"$HOME"}" ;;
		esac
	fi
	cd_dir="cd $(path_quote "$shown_dir")"
	rerun="curl -fsSL $INSTALL_URL | sh"
	if [ -n "${PLANRS_DIR-}" ]; then
		rerun="curl -fsSL $INSTALL_URL | PLANRS_DIR=$(shell_quote "$dir") sh"
	fi
}

# The name Compose gives the project in a folder: its lowercased name without
# the characters Compose drops.
project_name() {
	name=$(printf '%s' "${1##*/}" | LC_ALL=C tr 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' 'abcdefghijklmnopqrstuvwxyz' |
		LC_ALL=C tr -cd 'a-z0-9_-' | sed 's/^[_-]*//')
	printf '%s' "${name:-planrs}"
}

# FR-INSTALL-023: containers or volumes Docker already keeps for that project.
project_in_use() {
	[ -n "$(docker ps -aq --filter "label=com.docker.compose.project=$1" 2>/dev/null)" ] ||
		[ -n "$(docker volume ls -q --filter "label=com.docker.compose.project=$1" 2>/dev/null)" ]
}

# Four decimal parts of 0 to 255 without leading zeros, as Compose accepts.
ipv4() {
	case $1 in
	'' | *[!0-9.]* | .* | *. | *..*) return 1 ;;
	esac
	saved_ifs=$IFS
	IFS=.
	# shellcheck disable=SC2086 # split on the dots; only digits and dots remain
	set -- $1
	IFS=$saved_ifs
	[ $# -eq 4 ] || return 1
	for part in "$@"; do
		case $part in
		0?* | ????*) return 1 ;;
		esac
		[ "$part" -le 255 ] || return 1
	done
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
			port=$candidate
			[ "$port" = "$DEFAULT_PORT" ] || say "Port $DEFAULT_PORT is in use; planrs will use port $port."
			return 0
		fi
		candidate=$((candidate + 1))
	done
	port=$DEFAULT_PORT
	warn "Ports $DEFAULT_PORT to $((DEFAULT_PORT + 19)) are all in use; planrs cannot start until $DEFAULT_PORT is free or PLANRS_PORT in $shown_dir/.env names another."
}

# FR-INSTALL-006: 192 random bits, hex so it is safe inside DATABASE_URL.
random_password() {
	od -An -N24 -tx1 /dev/urandom | tr -d ' \n'
}

# FR-INSTALL-028: the key that encrypts plugin secrets, 32 random bytes as hex.
random_key() {
	od -An -N32 -tx1 /dev/urandom | tr -d ' \n'
}

# FR-INSTALL-021: a folder planrs may be installed into is missing, empty, or
# holds only a .env (FR-INSTALL-022) and what an interrupted run left behind.
folder_is_free() {
	[ -e "$1" ] || return 0
	[ -d "$1" ] || return 1
	for entry in "$1"/* "$1"/.*; do
		case ${entry##*/} in
		. | .. | .env | .env.tmp | compose.yml.tmp) ;;
		'*' | '.*') [ -e "$entry" ] && return 1 ;;
		*) return 1 ;;
		esac
	done
	return 0
}

# FR-INSTALL-025: install settings only shape a new install; sets ignored to
# the ones given anyway.
collect_ignored_settings() {
	ignored=''
	for setting in PLANRS_PORT PLANRS_BIND PLANRS_IMAGE; do
		eval "value=\${$setting-}"
		# shellcheck disable=SC2154 # set by the eval above
		[ -z "$value" ] || ignored="$ignored $setting"
	done
}

write_env() {
	cat <<EOF
# planrs settings, read by compose.yml in this folder.
# Keep this file private: it holds the database password, which must stay the
# same once the database exists. Apply a change with: docker compose up -d

# Container image. Update with: docker compose pull && docker compose up -d
PLANRS_IMAGE=$image

# IPv4 address and port planrs is reachable on. 127.0.0.1 accepts connections
# from this computer only; 0.0.0.0 accepts them from other devices too (see the
# sign-in note in compose.yml before you do that).
PLANRS_BIND=$bind
PLANRS_PORT=$port

POSTGRES_PASSWORD=$password

# Encrypts the secret settings of plugins (API keys) in the database. Back it
# up with the database: without it, those settings cannot be read again.
PLANRS_SECRET_KEY=$secret_key

# on lets an administrator install WebAssembly plugins from signed indexes, in
# Settings → Plugins (the README shows how to try the weather plugin). Apply a
# change with: docker compose up -d
PLANRS_PLUGINS=off
EOF
}

# FR-INSTALL-005, FR-INSTALL-007: the recommended stack.
write_compose() {
	cat <<EOF
# planrs, set up by https://github.com/sonalys/planrs/blob/main/scripts/install.sh
#
# Values that differ per install (image, address, port, database password) are
# in .env next to this file. After changing either file, apply the change with:
#   docker compose up -d
#
# Back up both volumes together: the database holds the records of the files
# stored in the blobs volume.

# Containers and volumes are named after this, wherever the folder moves.
name: $project
EOF
	cat <<'EOF'

x-logging: &logging
  driver: json-file
  options:
    max-size: "10m"
    max-file: "3"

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
      # Encrypts plugin secrets; set in .env.
      PLANRS_SECRET_KEY: ${PLANRS_SECRET_KEY:-}
      # WebAssembly plugins from signed indexes: PLANRS_PLUGINS=on in .env.
      PLANRS_PLUGINS: ${PLANRS_PLUGINS:-off}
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
    logging: *logging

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
      start_period: 60s
    restart: unless-stopped
    logging: *logging

volumes:
  postgres:
  blobs:
EOF
}

# FR-INSTALL-004 to FR-INSTALL-011, FR-INSTALL-021 to FR-INSTALL-023.
install_folder() {
	folder_is_free "$dir" ||
		die "$shown_dir already exists and is not a planrs install folder. Choose another one with PLANRS_DIR=/path/to/folder."
	project=$(project_name "$dir")

	if [ -f "$dir/.env" ]; then
		# FR-INSTALL-022: its password may already guard a database.
		grep -q '^POSTGRES_PASSWORD=..*' "$dir/.env" ||
			die "$shown_dir already exists and is not a planrs install folder: its .env holds no POSTGRES_PASSWORD. Choose another one with PLANRS_DIR=/path/to/folder."
		keep_env=1
		collect_ignored_settings
		[ -z "$ignored" ] ||
			warn "Ignoring${ignored}: $shown_dir/.env is kept as it is. Change them there, then run: $cd_dir && $compose_cmd up -d"
	else
		keep_env=0
		project_in_use "$project" &&
			die "Docker already has containers or volumes of a Compose project named '$project' (a planrs source checkout, or an install whose folder was deleted), and planrs would take them over. Choose another folder with PLANRS_DIR=/path/to/folder, or, if you no longer need that project or its data: $compose_cmd -p $project down -v"

		image=${PLANRS_IMAGE:-$DEFAULT_IMAGE}
		bind=${PLANRS_BIND:-127.0.0.1}
		case $image in
		'' | *[!A-Za-z0-9._:/@-]*) die "PLANRS_IMAGE is not an image reference: '$image'." ;;
		esac
		ipv4 "$bind" ||
			die "PLANRS_BIND must be an IPv4 address such as 127.0.0.1 or 0.0.0.0, not '$bind'."
		if [ -n "${PLANRS_PORT-}" ]; then
			port=$PLANRS_PORT
			case $port in
			*[!0-9]*) die "PLANRS_PORT must be a port number, not '$port'." ;;
			esac
			[ "$port" -ge 1 ] && [ "$port" -le 65535 ] ||
				die "PLANRS_PORT must be between 1 and 65535, not '$port'."
			if port_in_use "$port"; then
				warn "Port $port is already in use; planrs cannot start until it is free or PLANRS_PORT in $shown_dir/.env names another."
			fi
		else
			choose_port
		fi
		password=$(random_password)
		[ ${#password} -eq 48 ] || die "Could not generate a database password from /dev/urandom."
		secret_key=$(random_key)
		[ ${#secret_key} -eq 64 ] || die "Could not generate a secret key from /dev/urandom."
	fi

	step "Setting up planrs in $shown_dir"
	mkdir -p "$dir"
	# Never write through what an earlier run or anyone else left at these names.
	rm -f "$dir/.env.tmp" "$dir/compose.yml.tmp"
	if [ "$keep_env" -eq 0 ]; then
		(
			umask 077
			write_env >"$dir/.env.tmp"
		)
		# umask alone does not hold under a default ACL.
		chmod 600 "$dir/.env.tmp"
		mv -f "$dir/.env.tmp" "$dir/.env"
	fi
	write_compose >"$dir/compose.yml.tmp"
	# compose.yml marks a finished install, so it is moved into place last.
	mv -f "$dir/compose.yml.tmp" "$dir/compose.yml"
	say "    $shown_dir/compose.yml  the planrs and PostgreSQL services"
	if [ "$keep_env" -eq 0 ]; then
		say "    $shown_dir/.env         port, image, a generated database password and secret key"
	else
		say "    $shown_dir/.env         kept from before"
	fi
}

# FR-INSTALL-024: a compose.yml that is not a planrs stack is left alone.
check_stack() {
	if ! services=$(dc config --services 2>&1); then
		printf '%s\n' "$services" >&2
		die "$shown_dir/compose.yml cannot be read; see the error above."
	fi
	if ! has_word "$services" app || ! has_word "$services" postgres; then
		die "$shown_dir/compose.yml is not a planrs stack (it has no app and postgres services). Choose the planrs folder with PLANRS_DIR=/path/to/folder."
	fi
}

# FR-INSTALL-012 to FR-INSTALL-014: the answer comes from the terminal,
# because stdin is the script itself under curl | sh.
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

# Running means both services run; --filter works with every Compose v2.
is_running() {
	services=$(dc ps --services --filter status=running 2>/dev/null) || services=''
	has_word "$services" app && has_word "$services" postgres
}

# Sets url (what to open), probe (what to poll), and scope (who can connect)
# from the address the app is published on.
read_address() {
	address=$(dc port app 3000 2>/dev/null | head -n 1) || address=''
	[ -n "$address" ] || return 1
	host=${address%:*}
	published=${address##*:}
	case $host in
	127.0.0.1 | localhost)
		scope=local
		url="http://localhost:$published"
		probe="http://127.0.0.1:$published"
		;;
	127.* | '[::1]')
		scope=local
		url="http://$host:$published"
		probe=$url
		;;
	'' | 0.0.0.0 | '[::]' | ::)
		scope=network
		url="http://localhost:$published"
		probe="http://127.0.0.1:$published"
		;;
	*)
		scope=network
		url="http://$host:$published"
		probe=$url
		;;
	esac
}

# Prints the setup status the app answers with. Fails while the app does not
# answer; returns 2 when neither curl nor wget can ask. Proxies are bypassed:
# the app is on this computer.
setup_status() {
	if command -v curl >/dev/null 2>&1; then
		curl -q -fsS --noproxy '*' -m 2 "$probe/api/setup" 2>/dev/null || return 1
	elif command -v wget >/dev/null 2>&1; then
		(
			unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY
			wget -q -T 2 -O - "$probe/api/setup" 2>/dev/null
		) || return 1
	else
		return 2
	fi
}

print_setup_note() {
	case $1 in
	*'"required":true'*)
		say ""
		say "Open $url and create the administrator account."
		;;
	esac
}

# FR-INSTALL-026; $1 is the setup status.
print_access_note() {
	say ""
	if [ "$scope" = local ]; then
		say "planrs accepts connections from this computer only. To use it from other"
		say "devices, serve it over HTTPS through a reverse proxy; see compose.yml."
		return 0
	fi
	case $1 in
	*'"required":true'*)
		warn "planrs accepts connections from other devices, and whoever opens it first creates the administrator account: do that now."
		;;
	*) say "planrs accepts connections from other devices." ;;
	esac
	say "Signing in from them needs HTTPS unless PLANRS_COOKIE_SECURE is off; see compose.yml."
}

print_commands() {
	say ""
	say "  Folder:  $shown_dir"
	say "  Logs:    $cd_dir && $compose_cmd logs -f app"
	say "  Update:  $cd_dir && $compose_cmd pull && $compose_cmd up -d"
	say "  Stop:    $cd_dir && $compose_cmd down"
	say "  Status:  $rerun"
}

show_logs_and_die() {
	dc logs --tail 30 app >&2 || true
	die "$1 Its logs: $cd_dir && $compose_cmd logs app"
}

timed_out() {
	if [ -n "$started_at" ] && now=$(date +%s 2>/dev/null); then
		[ $((now - started_at)) -ge "$START_TIMEOUT" ]
	else
		[ "$waited" -ge "$START_TIMEOUT" ]
	fi
}

# FR-INSTALL-015, FR-INSTALL-016
start_planrs() {
	step "Starting planrs (the first start downloads the images)"
	dc up -d || die "planrs did not start; see the error above. Fix it, then run this again."
	read_address || show_logs_and_die "planrs did not start."
	step "Waiting for planrs to answer at $url"
	started_at=$(date +%s 2>/dev/null) || started_at=''
	waited=0
	while :; do
		status=0
		setup=$(setup_status) || status=$?
		[ "$status" -eq 0 ] && break
		if [ "$status" -eq 2 ]; then
			say "Neither curl nor wget is installed, so planrs could not be checked; it may need a few more seconds."
			setup=''
			break
		fi
		is_running || show_logs_and_die "planrs stopped while starting."
		timed_out && show_logs_and_die "planrs did not answer within $START_TIMEOUT seconds."
		sleep 1
		waited=$((waited + 1))
	done
	ok "planrs is running at $url"
}

enter_folder() {
	cd "$dir"
	# From here on the folder's files decide, not leftover settings.
	unset PLANRS_IMAGE PLANRS_BIND PLANRS_PORT POSTGRES_PASSWORD \
		COMPOSE_FILE COMPOSE_PROJECT_NAME COMPOSE_PROFILES COMPOSE_ENV_FILES
	check_stack
}

main() {
	setup_output
	find_compose
	resolve_dir
	check_daemon

	if [ -f "$dir/compose.yml" ]; then
		# FR-INSTALL-017: never touch an existing install.
		collect_ignored_settings
		enter_folder
		step "planrs is already set up in $shown_dir"
		[ -z "$ignored" ] ||
			warn "Ignoring${ignored}: they apply to a new install only. Change them in $shown_dir/.env, then run: $cd_dir && $compose_cmd up -d"
		fresh=0
	else
		install_folder
		enter_folder
		fresh=1
	fi

	if is_running && read_address; then
		# FR-INSTALL-018
		ok "planrs is running at $url"
		print_setup_note "$(setup_status || true)"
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
		print_setup_note "$setup"
		[ "$fresh" -eq 0 ] || print_access_note "$setup"
		print_commands
	else
		say ""
		say "planrs is set up but not started. Start it with:"
		say "  $cd_dir && $compose_cmd up -d"
		say "or run this again:"
		say "  $rerun"
	fi
}

main "$@"
