#!/usr/bin/env bash
# Build this checkout's server binary or WASM package and take a copy that
# nothing else will overwrite.
#
# A linked worktree builds into a Cargo target directory of its own
# (scripts/worktree-env.sh, DR-0041). A checkout that still shares one,
# such as the main checkout with `build.target-dir` in ~/.cargo/config.toml,
# is protected as well: `debug/planrs` and
# `wasm32-unknown-unknown/release/planrs.wasm` are single files there, so the
# build and the copy run under one lock, after forcing this checkout's crate
# to relink. The server binary is copied to a session-owned path, so a later
# build does not replace a binary that is running.

set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/session-build.sh server [OUT]
       scripts/session-build.sh wasm

server  Build the server and copy its binary to OUT, by default
        /tmp/opencode/deployments/<checkout-directory>.planrs. Run the copy,
        never target/debug/planrs.
wasm    Build the WASM core and generate web/src/wasm with wasm-bindgen.
EOF
}

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"

# A linked worktree builds into a target directory of its own (DR-0041).
# shellcheck source=scripts/worktree-env.sh
. scripts/worktree-env.sh

target_dir=$(
  cargo metadata --format-version 1 --no-deps |
    grep -o '"target_directory":"[^"]*"' |
    cut -d'"' -f4
)
if [[ -z "$target_dir" ]]; then
  echo "session-build: could not find the Cargo target directory" >&2
  exit 1
fi
mkdir -p "$target_dir"

# Held until the script exits. Without flock (some minimal CI images) the
# build still works; it is only unprotected against a concurrent worktree.
exec 9>"$target_dir/.planrs-session-build.lock"
if command -v flock >/dev/null 2>&1; then
  if ! flock -n 9; then
    echo "session-build: waiting for another worktree's build to finish" >&2
    flock 9
  fi
fi

build_server() {
  local out=${1:-/tmp/opencode/deployments/$(basename "$root").planrs}
  mkdir -p "$(dirname "$out")"
  # Relink this checkout's binary into debug/planrs even when it is fresh.
  touch src/main.rs
  cargo build -p planrs --bin planrs
  # Replace rather than overwrite: a copy that is running stays intact.
  cp "$target_dir/debug/planrs" "$out.tmp.$$"
  mv -f "$out.tmp.$$" "$out"
  echo "$out"
}

build_wasm() {
  # Rebuild this checkout's crate so release/planrs.wasm is its own.
  touch src/lib.rs
  cargo build -p planrs --target wasm32-unknown-unknown --lib --release
  wasm-bindgen --target web --typescript \
    "$target_dir/wasm32-unknown-unknown/release/planrs.wasm" \
    --out-dir web/src/wasm
}

case "${1:-}" in
  server) build_server "${2:-}" ;;
  wasm) build_wasm ;;
  -h | --help) usage ;;
  *)
    usage >&2
    exit 2
    ;;
esac
