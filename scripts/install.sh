#!/bin/sh
set -eu

INSTALL_URL='https://raw.githubusercontent.com/sonalys/planrs/main/scripts/install.sh'
DEFAULT_IMAGE='ghcr.io/sonalys/planrs:latest'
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
tty_say() { printf '%s\n' "$*" >/dev/tty; }

shell_quote() {
	case $1 in
	'' | *[!A-Za-z0-9_./:@%+=-]*)
		printf "'%s'" "$(printf '%s\n' "$1" | sed "s/'/'\\\\''/g")"
		;;
	*) printf '%s' "$1" ;;
	esac
}
path_quote() {
	case $1 in
	'~/'*) printf '~/%s' "$(shell_quote "${1#'~/'}")" ;;
	*) shell_quote "$1" ;;
	esac
}
env_quote() {
	case $1 in
	'') ;;
	*[!A-Za-z0-9_./:@%+=-]*)
		case $1 in
		*"'"* | *\\)
			printf '"%s"' "$(printf '%s\n' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g; s/\$/\\$/g')"
			;;
		*)
			printf "'%s'" "$1"
			;;
		esac
		;;
	*) printf '%s' "$1" ;;
	esac
}
has_word() {
	case " $(printf '%s' "$1" | tr '\n\t' '  ') " in
	*" $2 "*) return 0 ;;
	*) return 1 ;;
	esac
}
lower() {
	printf '%s' "$1" | LC_ALL=C tr 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' 'abcdefghijklmnopqrstuvwxyz'
}
no_ctrl() {
	cleaned=$(printf '%sX' "$1" | LC_ALL=C tr -d '\001-\037\177')
	[ "$cleaned" = "${1}X" ]
}
no_ctrl_or_space() {
	cleaned=$(printf '%sX' "$1" | LC_ALL=C tr -d '\001-\040\177')
	[ "$cleaned" = "${1}X" ]
}
has_non_space() {
	stripped=$(printf '%s' "$1" | LC_ALL=C tr -d ' \t')
	[ -n "$stripped" ]
}
parse_bool() {
	case $(lower "$1") in
	true | 1 | yes | on)
		parsed_bool=true
		return 0
		;;
	false | 0 | no | off)
		parsed_bool=false
		return 0
		;;
	*) return 1 ;;
	esac
}
parse_switch() {
	case $1 in
	on | off) return 0 ;;
	*) return 1 ;;
	esac
}
valid_port() {
	case $1 in
	'' | 0* | *[!0-9]* | ??????*) return 1 ;;
	esac
	[ "$1" -ge 1 ] && [ "$1" -le 65535 ]
}
compose_v2() {
	case $1 in
	'' | 1.* | v1.* | *podman-compose*) return 1 ;;
	*) return 0 ;;
	esac
}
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

project_name() {
	name=$(printf '%s\n' "${1##*/}" | LC_ALL=C tr 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' 'abcdefghijklmnopqrstuvwxyz' |
		LC_ALL=C tr -cd 'a-z0-9_\n-' | sed 's/^[_-]*//')
	printf '%s' "${name:-planrs}"
}
project_in_use() {
	[ -n "$(docker ps -aq --filter "label=com.docker.compose.project=$1" 2>/dev/null)" ] ||
		[ -n "$(docker volume ls -q --filter "label=com.docker.compose.project=$1" 2>/dev/null)" ]
}
ipv4() {
	case $1 in
	'' | *[!0-9.]* | .* | *. | *..*) return 1 ;;
	esac
	saved_ifs=$IFS
	IFS=.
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
valid_hostname() {
	case $1 in
	'' | *[!A-Za-z0-9.-]* | .* | *. | -* | *- | *..* | *.-* | *-.*) return 1 ;;
	esac
	[ "${#1}" -le 253 ]
}
valid_domain() {
	valid_hostname "$1" || return 1
	! ipv4 "$1" || return 1
	host_lc=$(lower "$1")
	case $host_lc in
	localhost | *.localhost) return 1 ;;
	*.*) return 0 ;;
	*) return 1 ;;
	esac
}
valid_ipv6_bracket() {
	case $1 in
	'['*']') ;;
	*) return 1 ;;
	esac
	v6_inner=${1#'['}
	v6_inner=${v6_inner%']'}
	case $v6_inner in
	'' | *[!0-9A-Fa-f:]*) return 1 ;;
	*:*) return 0 ;;
	*) return 1 ;;
	esac
}
parse_authority() {
	auth_in=$1
	auth_host=''
	auth_port=''
	case $auth_in in
	'' | *@*) return 1 ;;
	'['*)
		case $auth_in in
		*']'*) ;;
		*) return 1 ;;
		esac
		auth_host=${auth_in%%']'*}]
		auth_after=${auth_in#*']'}
		valid_ipv6_bracket "$auth_host" || return 1
		case $auth_after in
		'') ;;
		:*)
			auth_port=${auth_after#:}
			valid_port "$auth_port" || return 1
			;;
		*) return 1 ;;
		esac
		;;
	*:*:*) return 1 ;;
	*:*)
		auth_host=${auth_in%:*}
		auth_port=${auth_in#*:}
		valid_hostname "$auth_host" || return 1
		valid_port "$auth_port" || return 1
		;;
	*)
		auth_host=$auth_in
		valid_hostname "$auth_host" || return 1
		;;
	esac
}
parse_origin_url() {
	raw_url=$1
	[ -n "$raw_url" ] && no_ctrl_or_space "$raw_url" || return 1
	while :; do
		case $raw_url in
		http:// | https://) return 1 ;;
		*/) raw_url=${raw_url%/} ;;
		*) break ;;
		esac
	done
	case $raw_url in
	http://*)
		url_scheme=http
		url_rest=${raw_url#http://}
		;;
	https://*)
		url_scheme=https
		url_rest=${raw_url#https://}
		;;
	*) return 1 ;;
	esac
	case $url_rest in
	'' | */* | *\?* | *'#'*) return 1 ;;
	esac
	parse_authority "$url_rest" || return 1
	url_host=$auth_host
	url_port=$auth_port
	url_host_lc=$(lower "$url_host")
	url_is_local=0
	case $url_host_lc in
	localhost | *.localhost | '[::1]') url_is_local=1 ;;
	127.*)
		if ipv4 "$url_host_lc"; then
			url_is_local=1
		fi
		;;
	esac
	url_normalized=$raw_url
	return 0
}
valid_http_url() {
	[ -n "$1" ] && no_ctrl_or_space "$1" || return 1
	case $1 in
	http://?*) u_rest=${1#http://} ;;
	https://?*) u_rest=${1#https://} ;;
	*) return 1 ;;
	esac
	u_auth=${u_rest%%/*}
	u_auth=${u_auth%%\?*}
	u_auth=${u_auth%%'#'*}
	parse_authority "$u_auth"
}
valid_email() {
	[ -n "$1" ] && no_ctrl_or_space "$1" || return 1
	case $1 in
	*'{'* | *'}'* | *';'* | *'#'* | *'"'* | *"'"* | *\\* | *@*@*) return 1 ;;
	?*@?*.?*) return 0 ;;
	*) return 1 ;;
	esac
}
valid_vapid_subject() {
	[ -n "$1" ] && no_ctrl_or_space "$1" || return 1
	[ "${#1}" -le 256 ] || return 1
	case $1 in
	mailto:?*) return 0 ;;
	https://?*) valid_http_url "$1" ;;
	*) return 1 ;;
	esac
}
valid_group_name() {
	case $1 in
	'' | public | all | *[!a-z0-9_-]*) return 1 ;;
	esac
	[ "${#1}" -le 64 ]
}
valid_group_map() {
	no_ctrl "$1" || return 1
	printf '%s\n' "$1" | awk '
		function trim(s) {
			sub(/^[ \t]+/, "", s)
			sub(/[ \t]+$/, "", s)
			return s
		}
		{
			n = split($0, items, /[,;]/)
			for (i = 1; i <= n; i++) {
				entry = trim(items[i])
				if (entry == "") continue
				eq = 0
				for (j = length(entry); j >= 1; j--) {
					if (substr(entry, j, 1) == "=") {
						eq = j
						break
					}
				}
				if (eq == 0) exit 1
				left = trim(substr(entry, 1, eq - 1))
				right = trim(substr(entry, eq + 1))
				if (left == "") exit 1
				if (right != "") {
					if (length(right) > 64 || right == "public" || right == "all" || right !~ /^[a-z0-9_-]+$/) exit 1
				}
			}
		}
	'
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
find_free_port() {
	candidate=$DEFAULT_PORT
	while [ "$candidate" -lt $((DEFAULT_PORT + 20)) ]; do
		if ! port_in_use "$candidate"; then
			free_port=$candidate
			return 0
		fi
		candidate=$((candidate + 1))
	done
	free_port=$DEFAULT_PORT
	return 1
}
choose_port() {
	if find_free_port; then
		port=$free_port
		[ "$port" = "$DEFAULT_PORT" ] || say "Port $DEFAULT_PORT is in use; planrs will use port $port."
		return 0
	fi
	port=$DEFAULT_PORT
	warn "Ports $DEFAULT_PORT to $((DEFAULT_PORT + 19)) are all in use; planrs cannot start until $DEFAULT_PORT is free or PLANRS_PORT in $shown_dir/.env names another."
}
random_password() {
	od -An -N24 -tx1 /dev/urandom | tr -d ' \n'
}
random_key() {
	od -An -N32 -tx1 /dev/urandom | tr -d ' \n'
}
read_env_file_value() {
	[ -f "$1" ] || return 1
	raw_val=$(sed -n "s/^$2=//p" "$1" | tail -n 1 | tr -d '\r')
	case $raw_val in
	"'"*"'")
		raw_val=${raw_val#"'"}
		raw_val=${raw_val%"'"}
		;;
	'"'*'"')
		raw_val=${raw_val#'"'}
		raw_val=${raw_val%'"'}
		raw_val=$(printf '%s\n' "$raw_val" | sed 's/\\"/"/g; s/\\\$/$/g; s/\\\\/\\/g')
		;;
	esac
	printf '%s' "$raw_val"
}
folder_is_free() {
	if [ ! -e "$1" ]; then
		[ ! -L "$1" ]
		return $?
	fi
	[ -d "$1" ] || return 1
	for entry in "$1"/* "$1"/.*; do
		case ${entry##*/} in
		. | .. | .env.tmp | compose.yml.tmp | Caddyfile.tmp) ;;
		.env)
			[ -f "$entry" ] && [ ! -L "$entry" ] || return 1
			;;
		Caddyfile)
			[ -f "$1/.env" ] && [ ! -L "$1/.env" ] && [ -f "$entry" ] && [ ! -L "$entry" ] || return 1
			;;
		'*' | '.*')
			if [ -e "$entry" ] || [ -L "$entry" ]; then
				return 1
			fi
			;;
		*) return 1 ;;
		esac
	done
	return 0
}
INSTALL_SETTINGS='PLANRS_PORT PLANRS_BIND PLANRS_IMAGE PLANRS_PUBLIC_URL PLANRS_HTTPS_PROXY PLANRS_TLS_EMAIL PLANRS_COOKIE_SECURE PLANRS_LINK_PREVIEWS PLANRS_PLUGINS PLANRS_WEB_PUSH PLANRS_VAPID_SUBJECT PLANRS_OIDC_ISSUER PLANRS_OIDC_CLIENT_ID PLANRS_OIDC_CLIENT_SECRET PLANRS_OIDC_REDIRECT_URL PLANRS_OIDC_NAME PLANRS_OIDC_SCOPES PLANRS_OIDC_USERNAME_CLAIM PLANRS_OIDC_GROUPS_CLAIM PLANRS_OIDC_ALLOW_NEW_USERS PLANRS_OIDC_LINK_EXISTING_USERS PLANRS_OIDC_AUTO_REDIRECT PLANRS_OIDC_DISABLE_PASSWORD_LOGIN PLANRS_OIDC_GROUP_SYNC PLANRS_OIDC_DEFAULT_GROUP PLANRS_OIDC_GROUP_MAP'

collect_ignored_settings() {
	ignored=''
	for setting in $INSTALL_SETTINGS; do
		eval "value=\${$setting-}"
		[ -z "$value" ] || ignored="$ignored $setting"
	done
}

can_prompt() {
	noninteractive_mode=0
	if [ -n "${PLANRS_NONINTERACTIVE-}" ]; then
		parse_bool "$PLANRS_NONINTERACTIVE" ||
			die "PLANRS_NONINTERACTIVE must be yes or no, not '$PLANRS_NONINTERACTIVE'."
		if [ "$parsed_bool" = true ]; then
			noninteractive_mode=1
			return 1
		fi
	fi
	(: </dev/tty) 2>/dev/null
}
ask_yes_no() {
	prompt_q=$1
	prompt_def=$2
	if [ "$prompt_def" = y ]; then
		prompt_hint='[Y/n]'
	else
		prompt_hint='[y/N]'
	fi
	while :; do
		printf '%s %s ' "$prompt_q" "$prompt_hint" >/dev/tty
		answer=''
		if ! read -r answer </dev/tty; then
			printf '\n' >/dev/tty
			die "Setup cancelled."
		fi
		case $answer in
		'')
			[ "$prompt_def" = y ]
			return $?
			;;
		[Yy] | [Yy][Ee][Ss]) return 0 ;;
		[Nn] | [Nn][Oo]) return 1 ;;
		esac
		tty_say "Please answer y or n."
	done
}
ask_choice() {
	choice_def=$1
	choice_max=$2
	while :; do
		printf 'Choice [%s]: ' "$choice_def" >/dev/tty
		answer=''
		if ! read -r answer </dev/tty; then
			printf '\n' >/dev/tty
			die "Setup cancelled."
		fi
		[ -n "$answer" ] || answer=$choice_def
		case $answer in
		'' | 0* | *[!0-9]* | ??*) ;;
		*)
			if [ "$answer" -ge 1 ] && [ "$answer" -le "$choice_max" ]; then
				REPLY=$answer
				return 0
			fi
			;;
		esac
		tty_say "Please enter a number between 1 and $choice_max."
	done
}
ask_text() {
	prompt_label=$1
	prompt_default=${2-}
	if [ -n "$prompt_default" ]; then
		printf '%s [%s]: ' "$prompt_label" "$prompt_default" >/dev/tty
	else
		printf '%s: ' "$prompt_label" >/dev/tty
	fi
	answer=''
	if ! read -r answer </dev/tty; then
		printf '\n' >/dev/tty
		die "Setup cancelled."
	fi
	if [ -n "$answer" ]; then
		REPLY=$answer
	else
		REPLY=$prompt_default
	fi
}
ask_secret() {
	secret_val=''
	if command -v stty >/dev/null 2>&1 && stty -echo </dev/tty 2>/dev/null; then
		printf '%s: ' "$1" >/dev/tty
		trap 'stty echo </dev/tty 2>/dev/null || true; printf "\n" >/dev/tty 2>/dev/null || true; exit 130' INT
		trap 'stty echo </dev/tty 2>/dev/null || true; printf "\n" >/dev/tty 2>/dev/null || true; exit 143' TERM
		if ! IFS= read -r secret_val </dev/tty; then
			stty echo </dev/tty 2>/dev/null || true
			trap - INT TERM
			printf '\n' >/dev/tty
			die "Setup cancelled."
		fi
		stty echo </dev/tty 2>/dev/null || true
		trap - INT TERM
		printf '\n' >/dev/tty
	else
		printf '%s (input will be visible): ' "$1" >/dev/tty
		if ! IFS= read -r secret_val </dev/tty; then
			printf '\n' >/dev/tty
			die "Setup cancelled."
		fi
	fi
	REPLY=$secret_val
}

resolve_env_port() {
	port=$PLANRS_PORT
	valid_port "$port" || die "PLANRS_PORT must be a port number between 1 and 65535, not '$port'."
	if port_in_use "$port"; then
		warn "Port $port is already in use; planrs cannot start until it is free or PLANRS_PORT in $shown_dir/.env names another."
	fi
}
resolve_cookie_secure() {
	if [ -n "${PLANRS_COOKIE_SECURE-}" ]; then
		parse_bool "$PLANRS_COOKIE_SECURE" ||
			die "PLANRS_COOKIE_SECURE must be true or false, not '$PLANRS_COOKIE_SECURE'."
		cookie_secure=$parsed_bool
	else
		cookie_secure=$1
	fi
}
prompt_port() {
	preferred_port=${1-}
	if [ -n "${PLANRS_PORT-}" ]; then
		resolve_env_port
		return 0
	fi
	if [ -n "$preferred_port" ]; then
		suggested_port=$preferred_port
	elif find_free_port; then
		suggested_port=$free_port
		[ "$suggested_port" = "$DEFAULT_PORT" ] ||
			tty_say "Port $DEFAULT_PORT is in use; suggesting port $suggested_port."
	else
		suggested_port=$DEFAULT_PORT
		warn "Ports $DEFAULT_PORT to $((DEFAULT_PORT + 19)) are all in use."
	fi
	while :; do
		ask_text "Port" "$suggested_port"
		if valid_port "$REPLY"; then
			port=$REPLY
			if port_in_use "$port"; then
				warn "Port $port is already in use; planrs cannot start until it is free or PLANRS_PORT in $shown_dir/.env names another."
			fi
			return 0
		fi
		tty_say "Port must be a number between 1 and 65535."
	done
}
prompt_bind() {
	bind_prompt=$1
	bind_default=$2
	if [ -n "${PLANRS_BIND-}" ]; then
		bind=$PLANRS_BIND
		ipv4 "$bind" ||
			die "PLANRS_BIND must be an IPv4 address such as 127.0.0.1 or 0.0.0.0, not '$bind'."
		return 0
	fi
	while :; do
		ask_text "$bind_prompt" "$bind_default"
		if ipv4 "$REPLY"; then
			bind=$REPLY
			return 0
		fi
		tty_say "Please enter an IPv4 address such as 127.0.0.1 or 0.0.0.0."
	done
}
warn_caddy_ports() {
	if port_in_use 80; then
		warn "Port 80 is already in use; Caddy needs ports 80 and 443 free for automatic HTTPS."
	fi
	if port_in_use 443; then
		warn "Port 443 is already in use; Caddy needs ports 80 and 443 free for automatic HTTPS."
	fi
}
warn_caddy_bind() {
	case $1 in
	127.*) ;;
	*)
		warn "PLANRS_BIND=$1 exposes app directly over plain HTTP, bypassing Caddy. Use 127.0.0.1 to keep traffic behind Caddy."
		;;
	esac
}

configure_access() {
	public_url=''
	https_proxy_mode=none
	domain=''
	tls_email=''
	cookie_secure=true
	bind=''
	port=''
	url_scheme=''
	url_host=''
	url_port=''
	url_is_local=0

	if [ -n "${PLANRS_HTTPS_PROXY-}" ]; then
		case $PLANRS_HTTPS_PROXY in
		none | external | caddy) ;;
		*) die "PLANRS_HTTPS_PROXY must be none, external, or caddy, not '$PLANRS_HTTPS_PROXY'." ;;
		esac
	fi
	if [ -n "${PLANRS_PUBLIC_URL-}" ]; then
		parse_origin_url "$PLANRS_PUBLIC_URL" ||
			die "PLANRS_PUBLIC_URL must be an http:// or https:// origin URL without a path, not '$PLANRS_PUBLIC_URL'."
		public_url=$url_normalized
	fi
	if [ -n "${PLANRS_TLS_EMAIL-}" ]; then
		valid_email "$PLANRS_TLS_EMAIL" ||
			die "PLANRS_TLS_EMAIL must be a valid email address, not '$PLANRS_TLS_EMAIL'."
		tls_email=$PLANRS_TLS_EMAIL
	fi
	case ${PLANRS_HTTPS_PROXY-} in
	caddy)
		if [ -n "$public_url" ]; then
			[ "$url_scheme" = https ] && [ -z "$url_port" ] && valid_domain "$url_host" ||
				die "PLANRS_HTTPS_PROXY=caddy requires an https:// PLANRS_PUBLIC_URL with a domain name and no custom port, not '$public_url'."
		elif [ "$interactive" -eq 0 ]; then
			die "PLANRS_HTTPS_PROXY=caddy requires an https:// PLANRS_PUBLIC_URL with a domain name and no custom port."
		fi
		;;
	external)
		if [ -n "$public_url" ]; then
			[ "$url_scheme" = https ] ||
				die "PLANRS_HTTPS_PROXY=external requires an https:// PLANRS_PUBLIC_URL, not '$public_url'."
		elif [ "$interactive" -eq 0 ]; then
			die "PLANRS_HTTPS_PROXY=external requires an https:// PLANRS_PUBLIC_URL."
		fi
		;;
	none)
		if [ -n "$public_url" ] && [ "$url_scheme" = https ]; then
			die "PLANRS_HTTPS_PROXY=none cannot be used with an https:// PLANRS_PUBLIC_URL."
		fi
		;;
	esac

	if [ "$interactive" -eq 1 ]; then
		step "Configure planrs (press Enter to keep the default in [brackets])"
		access_mode=''
		if [ -n "$public_url" ]; then
			if [ "$url_scheme" = https ]; then
				access_mode=https
			elif [ "$url_is_local" -eq 1 ]; then
				access_mode=local
			else
				access_mode=http
			fi
		elif [ "${PLANRS_HTTPS_PROXY-}" = external ] || [ "${PLANRS_HTTPS_PROXY-}" = caddy ]; then
			access_mode=https
		fi
		if [ -z "$access_mode" ]; then
			tty_say ""
			tty_say "How will you access planrs?"
			tty_say "  1) Local computer only (http://localhost)"
			tty_say "  2) Plain HTTP on your local network (LAN / VPN)"
			if [ "${PLANRS_HTTPS_PROXY-}" = none ]; then
				ask_choice 1 2
			else
				tty_say "  3) HTTPS with a domain name (recommended for phones & remote access)"
				ask_choice 1 3
			fi
			case $REPLY in
			1) access_mode=local ;;
			2) access_mode=http ;;
			3) access_mode=https ;;
			esac
		fi
		case $access_mode in
		local)
			https_proxy_mode=none
			bind=${PLANRS_BIND:-127.0.0.1}
			ipv4 "$bind" ||
				die "PLANRS_BIND must be an IPv4 address such as 127.0.0.1 or 0.0.0.0, not '$bind'."
			prompt_port "$url_port"
			resolve_cookie_secure true
			;;
		http)
			https_proxy_mode=none
			prompt_bind "Bind IPv4 address" "0.0.0.0"
			prompt_port "$url_port"
			if [ -z "$public_url" ]; then
				while :; do
					ask_text "Public URL (e.g. http://192.168.1.50:$port, optional)" ""
					if [ -z "$REPLY" ]; then
						public_url=''
						url_is_local=0
						break
					fi
					candidate_url=$REPLY
					case $candidate_url in
					*://*) ;;
					*) candidate_url="http://$candidate_url" ;;
					esac
					if parse_origin_url "$candidate_url" && [ "$url_scheme" = http ]; then
						public_url=$url_normalized
						break
					fi
					tty_say "Please enter an http:// URL without a path (e.g. http://192.168.1.50:$port)."
				done
			fi
			if [ -n "$public_url" ] && [ "$url_is_local" -eq 1 ]; then
				resolve_cookie_secure true
			else
				resolve_cookie_secure false
				[ "$cookie_secure" = true ] || [ -n "${PLANRS_COOKIE_SECURE-}" ] ||
					tty_say "    Note: Secure cookies will be disabled (PLANRS_COOKIE_SECURE=false) so sign-in works over plain HTTP."
			fi
			;;
		https)
			if [ -z "$public_url" ]; then
				while :; do
					ask_text "Public URL (e.g. https://planrs.example.com)" ""
					candidate_url=$REPLY
					case $candidate_url in
					'')
						tty_say "Please enter an https:// URL (e.g. https://planrs.example.com)."
						continue
						;;
					*://*) ;;
					*) candidate_url="https://$candidate_url" ;;
					esac
					if parse_origin_url "$candidate_url" && [ "$url_scheme" = https ]; then
						if [ "${PLANRS_HTTPS_PROXY-}" = caddy ] && { [ -n "$url_port" ] || ! valid_domain "$url_host"; }; then
							tty_say "Built-in Caddy requires an https:// domain name on port 443 (no IP address, localhost, or custom port)."
							continue
						fi
						public_url=$url_normalized
						break
					fi
					tty_say "Please enter an https:// URL without a path (e.g. https://planrs.example.com)."
				done
			fi
			if [ -n "${PLANRS_HTTPS_PROXY-}" ]; then
				https_proxy_mode=$PLANRS_HTTPS_PROXY
			else
				while :; do
					tty_say "How should HTTPS be handled?"
					tty_say "  1) Existing reverse proxy (Nginx, Caddy, Traefik, Cloudflare Tunnel, etc.)"
					tty_say "  2) Built-in Caddy container in compose.yml (automatic Let's Encrypt TLS on ports 80/443)"
					ask_choice 1 2
					if [ "$REPLY" = 1 ]; then
						https_proxy_mode=external
						break
					fi
					if [ -z "$url_port" ] && valid_domain "$url_host"; then
						https_proxy_mode=caddy
						break
					fi
					tty_say "Built-in Caddy with Let's Encrypt requires a domain name on port 443 (not localhost, an IP address, or a custom port)."
				done
			fi
			if [ "$https_proxy_mode" = caddy ]; then
				domain=$url_host
				if [ -z "$tls_email" ]; then
					while :; do
						ask_text "Email for Let's Encrypt notices (optional)" ""
						if [ -z "$REPLY" ]; then
							tls_email=''
							break
						fi
						if valid_email "$REPLY"; then
							tls_email=$REPLY
							break
						fi
						tty_say "Please enter a valid email address (or leave empty)."
					done
				fi
				bind=${PLANRS_BIND:-127.0.0.1}
				ipv4 "$bind" ||
					die "PLANRS_BIND must be an IPv4 address such as 127.0.0.1 or 0.0.0.0, not '$bind'."
				warn_caddy_bind "$bind"
				if [ -n "${PLANRS_PORT-}" ]; then
					resolve_env_port
				else
					choose_port
				fi
				warn_caddy_ports
			else
				prompt_bind "Bind IPv4 address for reverse proxy" "127.0.0.1"
				prompt_port
			fi
			resolve_cookie_secure true
			;;
		esac
		return 0
	fi

	if [ -n "${PLANRS_HTTPS_PROXY-}" ]; then
		https_proxy_mode=$PLANRS_HTTPS_PROXY
	elif [ "$url_scheme" = https ]; then
		https_proxy_mode=external
	else
		https_proxy_mode=none
	fi
	if [ "$https_proxy_mode" = caddy ]; then
		domain=$url_host
		warn_caddy_ports
	fi

	if [ -n "${PLANRS_BIND-}" ]; then
		bind=$PLANRS_BIND
	elif [ -n "$public_url" ] && [ "$url_scheme" = http ] && [ "$url_is_local" -eq 0 ]; then
		bind=0.0.0.0
	else
		bind=127.0.0.1
	fi
	ipv4 "$bind" ||
		die "PLANRS_BIND must be an IPv4 address such as 127.0.0.1 or 0.0.0.0, not '$bind'."
	[ "$https_proxy_mode" != caddy ] || warn_caddy_bind "$bind"

	if [ -n "${PLANRS_PORT-}" ]; then
		resolve_env_port
	elif [ "$https_proxy_mode" = none ] && [ "$url_scheme" = http ] && [ -n "$url_port" ]; then
		port=$url_port
		if port_in_use "$port"; then
			warn "Port $port is already in use; planrs cannot start until it is free or PLANRS_PORT in $shown_dir/.env names another."
		fi
	else
		choose_port
	fi

	if [ -n "$public_url" ] && [ "$url_scheme" = http ] && [ "$url_is_local" -eq 0 ]; then
		resolve_cookie_secure false
	else
		resolve_cookie_secure true
	fi
}

configure_features() {
	if [ -n "${PLANRS_LINK_PREVIEWS-}" ]; then
		parse_switch "$PLANRS_LINK_PREVIEWS" ||
			die "PLANRS_LINK_PREVIEWS must be on or off, not '$PLANRS_LINK_PREVIEWS'."
		link_previews=$PLANRS_LINK_PREVIEWS
	elif [ "$interactive" -eq 1 ]; then
		if ask_yes_no "Fetch link previews for pasted URLs?" y; then
			link_previews=on
		else
			link_previews=off
		fi
	else
		link_previews=on
	fi

	if [ -n "${PLANRS_PLUGINS-}" ]; then
		parse_switch "$PLANRS_PLUGINS" ||
			die "PLANRS_PLUGINS must be on or off, not '$PLANRS_PLUGINS'."
		plugins=$PLANRS_PLUGINS
	elif [ "$interactive" -eq 1 ]; then
		if ask_yes_no "Enable WebAssembly plugins?" n; then
			plugins=on
		else
			plugins=off
		fi
	else
		plugins=off
	fi

	if [ -n "${PLANRS_WEB_PUSH-}" ]; then
		parse_bool "$PLANRS_WEB_PUSH" ||
			die "PLANRS_WEB_PUSH must be true or false, not '$PLANRS_WEB_PUSH'."
		web_push=$parsed_bool
	elif [ "$interactive" -eq 1 ]; then
		if [ "$cookie_secure" = false ]; then
			if ask_yes_no "Enable Web Push notifications (requires HTTPS in browsers)?" n; then
				web_push=true
			else
				web_push=false
			fi
		else
			if ask_yes_no "Enable Web Push notifications?" y; then
				web_push=true
			else
				web_push=false
			fi
		fi
	else
		web_push=true
	fi

	vapid_subject=''
	if [ -n "${PLANRS_VAPID_SUBJECT-}" ]; then
		valid_vapid_subject "$PLANRS_VAPID_SUBJECT" ||
			die "PLANRS_VAPID_SUBJECT must start with mailto: or https://, not '$PLANRS_VAPID_SUBJECT'."
		vapid_subject=$PLANRS_VAPID_SUBJECT
	elif [ "$web_push" = true ]; then
		default_vapid=''
		if [ "$https_proxy_mode" = caddy ] && [ -n "$tls_email" ]; then
			default_vapid="mailto:$tls_email"
		else
			case $public_url in
			https://*) default_vapid=$public_url ;;
			esac
		fi
		if [ "$interactive" -eq 1 ] && [ -n "$default_vapid" ]; then
			while :; do
				ask_text "VAPID contact for push notifications (mailto:... or https://...)" "$default_vapid"
				candidate_vapid=$REPLY
				case $candidate_vapid in
				mailto:* | https://*) ;;
				*@*) candidate_vapid="mailto:$candidate_vapid" ;;
				esac
				if valid_vapid_subject "$candidate_vapid"; then
					vapid_subject=$candidate_vapid
					break
				fi
				tty_say "Please enter a mailto: address or https:// URL."
			done
		else
			vapid_subject=$default_vapid
		fi
	fi
}

oidc_bool_option() {
	env_name=$1
	prompt_text=$2
	eval "env_val=\${$env_name-}"
	if [ -n "$env_val" ]; then
		parse_bool "$env_val" || die "$env_name must be true or false, not '$env_val'."
		REPLY=$parsed_bool
		return 0
	fi
	if [ "$interactive" -eq 1 ]; then
		if ask_yes_no "$prompt_text" n; then
			REPLY=true
		else
			REPLY=false
		fi
	else
		REPLY=false
	fi
}
oidc_text_option() {
	env_name=$1
	prompt_text=$2
	opt_default=$3
	ask_flag=$4
	eval "env_val=\${$env_name-}"
	if [ -n "$env_val" ]; then
		no_ctrl "$env_val" || die "$env_name contains invalid characters."
		REPLY=$env_val
	elif [ "$interactive" -eq 1 ] && [ "$ask_flag" -eq 1 ]; then
		while :; do
			ask_text "$prompt_text" "$opt_default"
			if no_ctrl "$REPLY"; then
				return 0
			fi
			tty_say "Input contains invalid control characters; please try again."
		done
	else
		REPLY=$opt_default
	fi
}

configure_oidc() {
	oidc_enabled=0
	oidc_issuer=''
	oidc_client_id=''
	oidc_client_secret=''
	oidc_redirect_url=''
	oidc_name=SSO
	oidc_scopes='openid profile email'
	oidc_username_claim=preferred_username
	oidc_groups_claim=groups
	oidc_allow_new_users=false
	oidc_link_existing_users=false
	oidc_auto_redirect=false
	oidc_disable_password_login=false
	oidc_group_sync=false
	oidc_default_group=member
	oidc_group_map=''

	any_oidc_env=0
	for var_name in PLANRS_OIDC_CLIENT_ID PLANRS_OIDC_CLIENT_SECRET PLANRS_OIDC_REDIRECT_URL \
		PLANRS_OIDC_NAME PLANRS_OIDC_SCOPES PLANRS_OIDC_USERNAME_CLAIM PLANRS_OIDC_GROUPS_CLAIM \
		PLANRS_OIDC_DEFAULT_GROUP PLANRS_OIDC_GROUP_MAP; do
		eval "var_val=\${$var_name-}"
		[ -z "$var_val" ] || any_oidc_env=1
	done
	for bool_var in PLANRS_OIDC_ALLOW_NEW_USERS PLANRS_OIDC_LINK_EXISTING_USERS \
		PLANRS_OIDC_AUTO_REDIRECT PLANRS_OIDC_DISABLE_PASSWORD_LOGIN PLANRS_OIDC_GROUP_SYNC; do
		eval "var_val=\${$bool_var-}"
		if [ -n "$var_val" ]; then
			parse_bool "$var_val" || die "$bool_var must be true or false, not '$var_val'."
			[ "$parsed_bool" = false ] || any_oidc_env=1
		fi
	done

	if [ -n "${PLANRS_OIDC_ISSUER-}" ]; then
		oidc_enabled=1
	elif [ "$any_oidc_env" -eq 1 ]; then
		if [ -n "${PLANRS_OIDC_DISABLE_PASSWORD_LOGIN-}" ] &&
			parse_bool "$PLANRS_OIDC_DISABLE_PASSWORD_LOGIN" &&
			[ "$parsed_bool" = true ] &&
			[ "$interactive" -eq 0 ]; then
			die "PLANRS_OIDC_DISABLE_PASSWORD_LOGIN needs PLANRS_OIDC_ISSUER, or nobody could sign in."
		fi
		if [ "$interactive" -eq 1 ]; then
			oidc_enabled=1
		else
			die "OIDC settings require PLANRS_OIDC_ISSUER."
		fi
	elif [ "$interactive" -eq 1 ]; then
		if ask_yes_no "Configure OpenID Connect (OIDC) single sign-on?" n; then
			oidc_enabled=1
		fi
	fi

	[ "$oidc_enabled" -eq 1 ] || return 0

	if [ -n "$public_url" ]; then
		default_redirect="$public_url/api/auth/oidc/callback"
	else
		default_redirect="http://localhost:$port/api/auth/oidc/callback"
	fi

	if [ -n "${PLANRS_OIDC_REDIRECT_URL-}" ]; then
		valid_http_url "$PLANRS_OIDC_REDIRECT_URL" ||
			die "PLANRS_OIDC_REDIRECT_URL must be an absolute http:// or https:// URL, not '$PLANRS_OIDC_REDIRECT_URL'."
	fi

	if [ "$interactive" -eq 1 ]; then
		shown_redirect=${PLANRS_OIDC_REDIRECT_URL:-$default_redirect}
		tty_say "    Callback URL to register in your OIDC provider: $shown_redirect"
	fi

	if [ -n "${PLANRS_OIDC_ISSUER-}" ]; then
		valid_http_url "$PLANRS_OIDC_ISSUER" ||
			die "PLANRS_OIDC_ISSUER must be an absolute http:// or https:// URL, not '$PLANRS_OIDC_ISSUER'."
		oidc_issuer=$PLANRS_OIDC_ISSUER
	else
		while :; do
			ask_text "OIDC issuer URL (e.g. https://id.example.com)" ""
			if valid_http_url "$REPLY"; then
				oidc_issuer=$REPLY
				break
			fi
			tty_say "Please enter an absolute http:// or https:// URL."
		done
	fi

	if [ -n "${PLANRS_OIDC_CLIENT_ID-}" ]; then
		has_non_space "$PLANRS_OIDC_CLIENT_ID" && no_ctrl "$PLANRS_OIDC_CLIENT_ID" ||
			die "PLANRS_OIDC_CLIENT_ID must not be empty or contain invalid characters."
		oidc_client_id=$PLANRS_OIDC_CLIENT_ID
	elif [ "$interactive" -eq 1 ]; then
		while :; do
			ask_text "OIDC client ID" ""
			if has_non_space "$REPLY" && no_ctrl "$REPLY"; then
				oidc_client_id=$REPLY
				break
			fi
			tty_say "OIDC client ID is required."
		done
	else
		die "PLANRS_OIDC_CLIENT_ID is required when PLANRS_OIDC_ISSUER is set."
	fi

	if [ -n "${PLANRS_OIDC_CLIENT_SECRET-}" ]; then
		no_ctrl "$PLANRS_OIDC_CLIENT_SECRET" || die "PLANRS_OIDC_CLIENT_SECRET contains invalid characters."
		oidc_client_secret=$PLANRS_OIDC_CLIENT_SECRET
	elif [ "$interactive" -eq 1 ]; then
		while :; do
			ask_secret "OIDC client secret (leave empty for public PKCE client)"
			if no_ctrl "$REPLY"; then
				oidc_client_secret=$REPLY
				break
			fi
			tty_say "Client secret contains invalid control characters."
		done
	fi

	if [ -n "${PLANRS_OIDC_REDIRECT_URL-}" ]; then
		valid_http_url "$PLANRS_OIDC_REDIRECT_URL" ||
			die "PLANRS_OIDC_REDIRECT_URL must be an absolute http:// or https:// URL, not '$PLANRS_OIDC_REDIRECT_URL'."
		oidc_redirect_url=$PLANRS_OIDC_REDIRECT_URL
	elif [ "$interactive" -eq 1 ]; then
		while :; do
			ask_text "OIDC redirect URL" "$default_redirect"
			if valid_http_url "$REPLY"; then
				oidc_redirect_url=$REPLY
				break
			fi
			tty_say "Please enter an absolute http:// or https:// URL."
		done
	elif [ -n "$public_url" ]; then
		oidc_redirect_url=$default_redirect
	else
		die "PLANRS_OIDC_REDIRECT_URL (or PLANRS_PUBLIC_URL) is required when PLANRS_OIDC_ISSUER is set."
	fi

	oidc_text_option PLANRS_OIDC_NAME "OIDC button display name" "SSO" 1
	oidc_name=$REPLY

	oidc_bool_option PLANRS_OIDC_ALLOW_NEW_USERS "Allow new users to sign in via OIDC?"
	oidc_allow_new_users=$REPLY

	oidc_bool_option PLANRS_OIDC_LINK_EXISTING_USERS "Link existing local users by username claim?"
	oidc_link_existing_users=$REPLY

	oidc_bool_option PLANRS_OIDC_AUTO_REDIRECT "Automatically redirect sign-in page to OIDC provider?"
	oidc_auto_redirect=$REPLY

	oidc_bool_option PLANRS_OIDC_DISABLE_PASSWORD_LOGIN "Disable password login (OIDC-only)?"
	oidc_disable_password_login=$REPLY

	oidc_bool_option PLANRS_OIDC_GROUP_SYNC "Sync workspace groups from OIDC claims?"
	oidc_group_sync=$REPLY

	ask_groups=0
	[ "$oidc_group_sync" != true ] || ask_groups=1
	oidc_text_option PLANRS_OIDC_GROUPS_CLAIM "OIDC groups claim" "groups" "$ask_groups"
	oidc_groups_claim=$REPLY

	if [ -n "${PLANRS_OIDC_GROUP_MAP-}" ]; then
		valid_group_map "$PLANRS_OIDC_GROUP_MAP" ||
			die "PLANRS_OIDC_GROUP_MAP must use ProviderGroup=group entries separated by commas, not '$PLANRS_OIDC_GROUP_MAP'."
		oidc_group_map=$PLANRS_OIDC_GROUP_MAP
	elif [ "$interactive" -eq 1 ] && [ "$oidc_group_sync" = true ]; then
		while :; do
			ask_text "OIDC group map (e.g. Admins=admin, Ignored=)" ""
			if valid_group_map "$REPLY"; then
				oidc_group_map=$REPLY
				break
			fi
			tty_say "Entries must look like ProviderGroup=group (lowercase letters, digits, - and _, or empty after = to ignore)."
		done
	fi

	if [ -n "${PLANRS_OIDC_DEFAULT_GROUP-}" ]; then
		valid_group_name "$PLANRS_OIDC_DEFAULT_GROUP" ||
			die "PLANRS_OIDC_DEFAULT_GROUP must be a valid group name (lowercase letters, digits, - and _), not '$PLANRS_OIDC_DEFAULT_GROUP'."
		oidc_default_group=$PLANRS_OIDC_DEFAULT_GROUP
	elif [ "$interactive" -eq 1 ] && { [ "$oidc_allow_new_users" = true ] || [ "$oidc_group_sync" = true ]; }; then
		while :; do
			ask_text "Default workspace group for OIDC users" "member"
			if valid_group_name "$REPLY"; then
				oidc_default_group=$REPLY
				break
			fi
			tty_say "Group name must use lowercase letters, digits, - or _ (not 'public' or 'all')."
		done
	fi

	default_scopes='openid profile email'
	if [ "$oidc_group_sync" = true ]; then
		default_scopes='openid profile email groups'
	fi
	oidc_text_option PLANRS_OIDC_SCOPES "OIDC scopes" "$default_scopes" 1
	oidc_scopes=$REPLY

	oidc_text_option PLANRS_OIDC_USERNAME_CLAIM "OIDC username claim" "preferred_username" 1
	oidc_username_claim=$REPLY
}

write_env() {
	cat <<EOF
# planrs settings, read by compose.yml in this folder.
# Keep this file private: it holds secrets (database password, encryption key,
# and any OIDC client secret). The database password must stay the same once
# the database exists. Apply a change with: docker compose up -d

# Container image. Update with: docker compose pull && docker compose up -d
PLANRS_IMAGE=$(env_quote "$image")
EOF
	if [ -n "$public_url" ]; then
		cat <<EOF

# Public URL where browsers reach planrs.
PLANRS_PUBLIC_URL=$(env_quote "$public_url")
EOF
	else
		cat <<'EOF'

# Optional public URL where browsers reach planrs (e.g. https://planrs.example.com).
# PLANRS_PUBLIC_URL=https://planrs.example.com
EOF
	fi
	if [ "$https_proxy_mode" = caddy ]; then
		cat <<EOF

# Domain served with automatic HTTPS by the bundled Caddy service.
PLANRS_DOMAIN=$(env_quote "$domain")
EOF
		if [ -n "$tls_email" ]; then
			cat <<EOF
PLANRS_TLS_EMAIL=$(env_quote "$tls_email")
EOF
		fi
	fi
	cat <<EOF

# IPv4 address and port planrs listens on. 127.0.0.1 accepts connections
# from this computer only; 0.0.0.0 accepts them from other devices too.
PLANRS_BIND=$bind
PLANRS_PORT=$port

# Keep Secure cookies enabled over HTTPS or localhost. Set to false only when
# signing in over plain HTTP on a network you trust.
PLANRS_COOKIE_SECURE=$cookie_secure

POSTGRES_PASSWORD=$password

# Encrypts the secret settings of plugins (API keys) in the database. Back it
# up with the database: without it, those settings cannot be read again.
PLANRS_SECRET_KEY=$secret_key

# Fetch pasted URLs on the server to show link previews (on or off).
PLANRS_LINK_PREVIEWS=$link_previews

# on lets an administrator install WebAssembly plugins from signed indexes, in
# Settings -> Plugins. Apply a change with: docker compose up -d
PLANRS_PLUGINS=$plugins

# Browser push notifications (true or false; browsers require HTTPS or localhost).
PLANRS_WEB_PUSH=$web_push
EOF
	if [ -n "$vapid_subject" ]; then
		cat <<EOF
PLANRS_VAPID_SUBJECT=$(env_quote "$vapid_subject")
EOF
	else
		cat <<'EOF'
# Contact URI (mailto:... or https://...) for Web Push VAPID headers.
# PLANRS_VAPID_SUBJECT=mailto:admin@example.com
EOF
	fi
	if [ "$oidc_enabled" -eq 1 ]; then
		cat <<EOF

# OpenID Connect (OIDC) single sign-on.
PLANRS_OIDC_ISSUER=$(env_quote "$oidc_issuer")
PLANRS_OIDC_CLIENT_ID=$(env_quote "$oidc_client_id")
PLANRS_OIDC_CLIENT_SECRET=$(env_quote "$oidc_client_secret")
PLANRS_OIDC_REDIRECT_URL=$(env_quote "$oidc_redirect_url")
PLANRS_OIDC_NAME=$(env_quote "$oidc_name")
PLANRS_OIDC_SCOPES=$(env_quote "$oidc_scopes")
PLANRS_OIDC_USERNAME_CLAIM=$(env_quote "$oidc_username_claim")
PLANRS_OIDC_GROUPS_CLAIM=$(env_quote "$oidc_groups_claim")
PLANRS_OIDC_ALLOW_NEW_USERS=$oidc_allow_new_users
PLANRS_OIDC_LINK_EXISTING_USERS=$oidc_link_existing_users
PLANRS_OIDC_AUTO_REDIRECT=$oidc_auto_redirect
PLANRS_OIDC_DISABLE_PASSWORD_LOGIN=$oidc_disable_password_login
PLANRS_OIDC_GROUP_SYNC=$oidc_group_sync
PLANRS_OIDC_DEFAULT_GROUP=$oidc_default_group
PLANRS_OIDC_GROUP_MAP=$(env_quote "$oidc_group_map")
EOF
	else
		example_redirect="${public_url:-http://localhost:$port}/api/auth/oidc/callback"
		cat <<EOF

# OpenID Connect (OIDC) single sign-on (leave PLANRS_OIDC_ISSUER unset to disable).
# PLANRS_OIDC_ISSUER=https://id.example.com
# PLANRS_OIDC_CLIENT_ID=planrs
# PLANRS_OIDC_CLIENT_SECRET=
# PLANRS_OIDC_REDIRECT_URL=$example_redirect
# PLANRS_OIDC_NAME=SSO
# PLANRS_OIDC_SCOPES='openid profile email'
# PLANRS_OIDC_USERNAME_CLAIM=preferred_username
# PLANRS_OIDC_GROUPS_CLAIM=groups
# PLANRS_OIDC_ALLOW_NEW_USERS=false
# PLANRS_OIDC_LINK_EXISTING_USERS=false
# PLANRS_OIDC_AUTO_REDIRECT=false
# PLANRS_OIDC_DISABLE_PASSWORD_LOGIN=false
# PLANRS_OIDC_GROUP_SYNC=false
# PLANRS_OIDC_DEFAULT_GROUP=member
# PLANRS_OIDC_GROUP_MAP='Admins=admin'
EOF
	fi
}

write_caddyfile() {
	if [ -n "$tls_email" ]; then
		cat <<'EOF'
{
	email {$PLANRS_TLS_EMAIL}
}

EOF
	else
		cat <<'EOF'
# To receive Let's Encrypt expiry notices, set PLANRS_TLS_EMAIL in .env and add:
# {
# 	email {$PLANRS_TLS_EMAIL}
# }

EOF
	fi
	cat <<'EOF'
{$PLANRS_DOMAIN} {
	reverse_proxy app:3000
}
EOF
}

write_compose() {
	cat <<EOF
# planrs, set up by https://github.com/sonalys/planrs/blob/main/scripts/install.sh
#
# Values that differ per install are in .env next to this file. After changing
# either file, apply the change with:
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
    image: ${PLANRS_IMAGE:-ghcr.io/sonalys/planrs:latest}
    environment:
      DATABASE_URL: postgres://planrs:${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD in .env}@postgres:5432/planrs
      # Sign-in cookies are Secure by default (HTTPS or localhost). Change in .env.
      PLANRS_COOKIE_SECURE: ${PLANRS_COOKIE_SECURE:-true}
      # Fetch pasted links to render previews (on or off); change in .env.
      PLANRS_LINK_PREVIEWS: ${PLANRS_LINK_PREVIEWS:-on}
      # Encrypts plugin secrets; set in .env.
      PLANRS_SECRET_KEY: ${PLANRS_SECRET_KEY:-}
      # WebAssembly plugins from signed indexes: PLANRS_PLUGINS=on in .env.
      PLANRS_PLUGINS: ${PLANRS_PLUGINS:-off}
      # Browser push notifications (true or false) and optional VAPID contact.
      PLANRS_WEB_PUSH: ${PLANRS_WEB_PUSH:-true}
      PLANRS_VAPID_SUBJECT: ${PLANRS_VAPID_SUBJECT:-}
      # OpenID Connect (OIDC) single sign-on; configure in .env.
      PLANRS_OIDC_ISSUER: ${PLANRS_OIDC_ISSUER:-}
      PLANRS_OIDC_CLIENT_ID: ${PLANRS_OIDC_CLIENT_ID:-}
      PLANRS_OIDC_CLIENT_SECRET: ${PLANRS_OIDC_CLIENT_SECRET:-}
      PLANRS_OIDC_REDIRECT_URL: ${PLANRS_OIDC_REDIRECT_URL:-}
      PLANRS_OIDC_NAME: ${PLANRS_OIDC_NAME:-}
      PLANRS_OIDC_SCOPES: ${PLANRS_OIDC_SCOPES:-}
      PLANRS_OIDC_USERNAME_CLAIM: ${PLANRS_OIDC_USERNAME_CLAIM:-}
      PLANRS_OIDC_GROUPS_CLAIM: ${PLANRS_OIDC_GROUPS_CLAIM:-}
      PLANRS_OIDC_ALLOW_NEW_USERS: ${PLANRS_OIDC_ALLOW_NEW_USERS:-}
      PLANRS_OIDC_LINK_EXISTING_USERS: ${PLANRS_OIDC_LINK_EXISTING_USERS:-}
      PLANRS_OIDC_AUTO_REDIRECT: ${PLANRS_OIDC_AUTO_REDIRECT:-}
      PLANRS_OIDC_DISABLE_PASSWORD_LOGIN: ${PLANRS_OIDC_DISABLE_PASSWORD_LOGIN:-}
      PLANRS_OIDC_GROUP_SYNC: ${PLANRS_OIDC_GROUP_SYNC:-}
      PLANRS_OIDC_DEFAULT_GROUP: ${PLANRS_OIDC_DEFAULT_GROUP:-}
      PLANRS_OIDC_GROUP_MAP: ${PLANRS_OIDC_GROUP_MAP:-}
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
EOF
	if [ "$https_proxy_mode" = caddy ]; then
		cat <<'EOF'

  caddy:
    image: caddy:2-alpine
    environment:
      PLANRS_DOMAIN: ${PLANRS_DOMAIN:?set PLANRS_DOMAIN in .env}
      PLANRS_TLS_EMAIL: ${PLANRS_TLS_EMAIL:-}
    ports:
      - "80:80"
      - "443:443"
      - "443:443/udp"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config
    depends_on:
      app:
        condition: service_started
    restart: unless-stopped
    logging: *logging

volumes:
  postgres:
  blobs:
  caddy_data:
  caddy_config:
EOF
	else
		cat <<'EOF'

volumes:
  postgres:
  blobs:
EOF
	fi
}

install_folder() {
	folder_is_free "$dir" ||
		die "$shown_dir already exists and is not a planrs install folder. Choose another one with PLANRS_DIR=/path/to/folder."
	project=$(project_name "$dir")
	https_proxy_mode=none
	domain=''
	tls_email=''

	if [ -f "$dir/.env" ]; then
		grep -q '^POSTGRES_PASSWORD=..*' "$dir/.env" ||
			die "$shown_dir already exists and is not a planrs install folder: its .env holds no POSTGRES_PASSWORD. Choose another one with PLANRS_DIR=/path/to/folder."
		keep_env=1
		existing_domain=$(read_env_file_value "$dir/.env" PLANRS_DOMAIN || true)
		if [ -n "$existing_domain" ]; then
			valid_domain "$existing_domain" ||
				die "$shown_dir/.env has an invalid PLANRS_DOMAIN: '$existing_domain'."
			https_proxy_mode=caddy
			domain=$existing_domain
			tls_email=$(read_env_file_value "$dir/.env" PLANRS_TLS_EMAIL || true)
			if [ -n "$tls_email" ]; then
				valid_email "$tls_email" ||
					die "$shown_dir/.env has an invalid PLANRS_TLS_EMAIL: '$tls_email'."
			fi
		fi
		collect_ignored_settings
		[ -z "$ignored" ] ||
			warn "Ignoring${ignored}: $shown_dir/.env is kept as it is. Change them there, then run: $cd_dir && $compose_cmd up -d"
	else
		keep_env=0
		project_in_use "$project" &&
			die "Docker already has containers or volumes of a Compose project named '$project' (a planrs source checkout, or an install whose folder was deleted), and planrs would take them over. Choose another folder with PLANRS_DIR=/path/to/folder, or, if you no longer need that project or its data: $compose_cmd -p $project down -v"

		image=${PLANRS_IMAGE:-$DEFAULT_IMAGE}
		case $image in
		'' | *[!A-Za-z0-9._:/@-]*) die "PLANRS_IMAGE is not an image reference: '$image'." ;;
		esac

		interactive=0
		if can_prompt; then
			interactive=1
		fi

		configure_access
		configure_features
		configure_oidc

		password=$(random_password)
		[ ${#password} -eq 48 ] || die "Could not generate a database password from /dev/urandom."
		secret_key=$(random_key)
		[ ${#secret_key} -eq 64 ] || die "Could not generate a secret key from /dev/urandom."
	fi

	step "Setting up planrs in $shown_dir"
	mkdir -p "$dir"
	rm -f "$dir/.env.tmp" "$dir/compose.yml.tmp" "$dir/Caddyfile.tmp"
	if [ "$keep_env" -eq 0 ]; then
		(
			umask 077
			write_env >"$dir/.env.tmp"
		)
		chmod 600 "$dir/.env.tmp"
		mv -f "$dir/.env.tmp" "$dir/.env"
	fi
	if [ "$https_proxy_mode" = caddy ] && [ ! -f "$dir/Caddyfile" ]; then
		write_caddyfile >"$dir/Caddyfile.tmp"
		mv -f "$dir/Caddyfile.tmp" "$dir/Caddyfile"
	fi
	write_compose >"$dir/compose.yml.tmp"
	mv -f "$dir/compose.yml.tmp" "$dir/compose.yml"
	if [ "$https_proxy_mode" = caddy ]; then
		say "    $shown_dir/compose.yml  the planrs, PostgreSQL, and Caddy services"
		say "    $shown_dir/Caddyfile    automatic HTTPS reverse proxy for $domain"
	else
		say "    $shown_dir/compose.yml  the planrs and PostgreSQL services"
	fi
	if [ "$keep_env" -eq 0 ]; then
		say "    $shown_dir/.env         your settings, database password, and secret key"
	else
		say "    $shown_dir/.env         kept from before"
	fi
}

check_stack() {
	if ! stack_services=$(dc config --services 2>&1); then
		printf '%s\n' "$stack_services" >&2
		die "$shown_dir/compose.yml cannot be read; see the error above."
	fi
	if ! has_word "$stack_services" app || ! has_word "$stack_services" postgres; then
		die "$shown_dir/compose.yml is not a planrs stack (it has no app and postgres services). Choose the planrs folder with PLANRS_DIR=/path/to/folder."
	fi
}
confirm_start() {
	case ${PLANRS_START-} in
	[Yy] | [Yy][Ee][Ss] | 1 | [Tt][Rr][Uu][Ee]) return 0 ;;
	[Nn] | [Nn][Oo] | 0 | [Ff][Aa][Ll][Ss][Ee]) return 1 ;;
	'') ;;
	*) die "PLANRS_START must be yes or no, not '$PLANRS_START'." ;;
	esac
	if ! can_prompt; then
		if [ "${noninteractive_mode:-0}" -eq 1 ]; then
			say "Non-interactive mode: planrs was not started. Set PLANRS_START=yes to start it automatically."
		else
			say "No terminal to ask on, so planrs was not started. Set PLANRS_START=yes to start it without asking."
		fi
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
is_running() {
	running_services=$(dc ps --services --filter status=running 2>/dev/null) || running_services=''
	has_word "$running_services" app && has_word "$running_services" postgres || return 1
	if has_word "${stack_services-}" caddy; then
		has_word "$running_services" caddy || return 1
	fi
}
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
	configured_url=$(read_env_file_value .env PLANRS_PUBLIC_URL || true)
	if [ -n "$configured_url" ]; then
		url=$configured_url
	fi
	if has_word "${stack_services-}" caddy; then
		scope=caddy
		if [ -z "$configured_url" ]; then
			configured_domain=$(read_env_file_value .env PLANRS_DOMAIN || true)
			[ -z "$configured_domain" ] || url="https://$configured_domain"
		fi
	else
		case $configured_url in
		https://*) scope=proxy ;;
		esac
	fi
}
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
print_access_note() {
	say ""
	case $scope in
	local)
		say "planrs accepts connections from this computer only. To use it from other"
		say "devices, serve it over HTTPS through a reverse proxy, or adjust PLANRS_BIND"
		say "and PLANRS_COOKIE_SECURE in .env."
		;;
	caddy)
		case $1 in
		*'"required":true'*)
			warn "planrs is served over HTTPS by Caddy, and whoever opens it first creates the administrator account: do that now."
			;;
		*) say "planrs is served over HTTPS by Caddy on ports 80 and 443." ;;
		esac
		say "Make sure DNS for $url points to this server and ports 80 and 443 are open."
		;;
	proxy)
		case $1 in
		*'"required":true'*)
			warn "planrs is configured for HTTPS behind a reverse proxy, and whoever opens it first creates the administrator account: do that now."
			;;
		*) say "planrs is configured for HTTPS behind a reverse proxy." ;;
		esac
		say "Point your reverse proxy for $url at $probe (with WebSocket support and X-Forwarded-Proto / X-Forwarded-Host headers)."
		;;
	*)
		case $1 in
		*'"required":true'*)
			warn "planrs accepts connections from other devices, and whoever opens it first creates the administrator account: do that now."
			;;
		*) say "planrs accepts connections from other devices." ;;
		esac
		cookie_setting=$(read_env_file_value .env PLANRS_COOKIE_SECURE || true)
		if [ -n "$cookie_setting" ] && parse_bool "$cookie_setting" && [ "$parsed_bool" = false ]; then
			say "Plain HTTP sign-in is enabled (PLANRS_COOKIE_SECURE=false). Use HTTPS for Web Push notifications or remote access."
		else
			say "Signing in from them needs HTTPS unless PLANRS_COOKIE_SECURE=false in .env."
		fi
		;;
	esac
	oidc_cb=$(read_env_file_value .env PLANRS_OIDC_REDIRECT_URL || true)
	if [ -n "$oidc_cb" ]; then
		say "Register this OIDC callback URL in your identity provider: $oidc_cb"
	fi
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
	if has_word "${stack_services-}" caddy; then
		dc logs --tail 30 app caddy >&2 || true
		die "$1 Its logs: $cd_dir && $compose_cmd logs app caddy"
	fi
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
start_planrs() {
	step "Starting planrs (the first start downloads the images)"
	dc up -d || die "planrs did not start; see the error above. Fix it, then run this again."
	read_address || show_logs_and_die "planrs did not start."
	step "Waiting for planrs to answer at $url"
	started_at=$(date +%s 2>/dev/null) || started_at=''
	waited=0
	while :; do
		is_running || show_logs_and_die "planrs stopped while starting."
		status=0
		setup=$(setup_status) || status=$?
		if [ "$status" -eq 0 ]; then
			is_running || show_logs_and_die "planrs stopped while starting."
			break
		fi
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
	unset POSTGRES_PASSWORD PLANRS_SECRET_KEY PLANRS_DOMAIN \
		COMPOSE_FILE COMPOSE_PROJECT_NAME COMPOSE_PROFILES COMPOSE_ENV_FILES
	for setting in $INSTALL_SETTINGS; do
		unset "$setting"
	done
	check_stack
}

main() {
	setup_output
	find_compose
	resolve_dir
	check_daemon

	if [ -f "$dir/compose.yml" ]; then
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
		ok "planrs is running at $url"
		print_setup_note "$(setup_status || true)"
		print_commands
		return 0
	fi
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
