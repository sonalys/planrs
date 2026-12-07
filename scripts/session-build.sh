#!/usr/bin/env bash
# Build this checkout's server binary or WASM package and take a copy that
# nothing else will overwrite.
#
# A linked worktree builds into a Cargo target directory of its own
# (scripts/worktree-env.sh, DR-0041). A checkout that still shares one,
# such as the main checkout with `build.target-dir` in ~/.cargo/config.toml,
# is protected as well: `debug/planrs` and
# `wasm32-unknown-unknown/wasm-release/planrs.wasm` are single files there, so the
# build and the copy run under one lock, after forcing this checkout's crate
# to relink. The server binary is copied to a session-owned path, so a later
# build does not replace a binary that is running.

set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/session-build.sh server [OUT]
       scripts/session-build.sh wasm [--if-stale]

server  Build the server and copy its binary to OUT, by default
        /tmp/opencode/deployments/<checkout-directory>.planrs. Run the copy,
        never target/debug/planrs.
wasm    Build the WASM core and generate web/src/wasm with wasm-bindgen.
        With --if-stale, only when web/src/wasm/planrs_bg.wasm is missing
        or older than a Rust source or manifest; otherwise it returns at
        once. The web test runs and the agent preview use this.
EOF
}

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"

wasm_dir=web/src/wasm
wasm_bin=$wasm_dir/planrs_bg.wasm

# The WASM core needs a build when it is missing, or older than a Rust
# source or manifest it may be built from (src/main.rs is the server's).
wasm_stale() {
  [[ -f $wasm_bin && -f $wasm_dir/planrs.js ]] || return 0
  [[ -n $(find src crates Cargo.toml Cargo.lock -type f \
    \( -name '*.rs' -o -name Cargo.toml -o -name Cargo.lock \) \
    ! -path src/main.rs -newer "$wasm_bin" -print -quit 2>/dev/null) ]]
}

if_stale=''
if [[ ${1:-} == wasm && ${2:-} == --if-stale ]]; then
  if_stale=1
  wasm_stale || exit 0
  if [[ -f $wasm_bin ]]; then
    echo "session-build: $wasm_dir is older than the Rust sources; rebuilding it with \`bun run build:wasm\`…" >&2
  else
    echo "session-build: $wasm_bin is missing; building it with \`bun run build:wasm\` (once per worktree)…" >&2
  fi
fi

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
    echo "session-build: waiting for another build to finish" >&2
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
  # A run that waited for the lock may find it built by the run it waited on.
  if [[ -n $if_stale ]] && ! wasm_stale; then
    return 0
  fi
  # Rebuild this checkout's crate so wasm-release/planrs.wasm is its own.
  touch src/lib.rs
  cargo build -p planrs --target wasm32-unknown-unknown --lib --profile wasm-release
  # Generate beside the output, then rename each file into place, the
  # binary last: a test run reading web/src/wasm meanwhile never sees a
  # half-written file, and a binary newer than the sources has its
  # bindings beside it.
  mkdir -p "$wasm_dir"
  wasm_tmp=$(mktemp -d "$wasm_dir/.build.XXXXXX")
  trap 'rm -rf "$wasm_tmp"' EXIT
  wasm-bindgen --target web --typescript \
    --remove-name-section --remove-producers-section \
    "$target_dir/wasm32-unknown-unknown/wasm-release/planrs.wasm" \
    --out-dir "$wasm_tmp"
  if command -v wasm-opt >/dev/null 2>&1; then
    if wasm-opt -Oz \
      --enable-bulk-memory \
      --enable-sign-ext \
      --enable-nontrapping-float-to-int \
      --enable-reference-types \
      --enable-multivalue \
      "$wasm_tmp/planrs_bg.wasm" -o "$wasm_tmp/planrs_bg.opt.wasm"; then
      mv -f "$wasm_tmp/planrs_bg.opt.wasm" "$wasm_tmp/planrs_bg.wasm"
    else
      rm -f "$wasm_tmp/planrs_bg.opt.wasm"
      echo "session-build: skipping wasm-opt (installed version failed to optimize planrs_bg.wasm)" >&2
    fi
  fi
  local file
  for file in "$wasm_tmp"/*; do
    [[ $file == */planrs_bg.wasm ]] || mv -f "$file" "$wasm_dir/"
  done
  mv -f "$wasm_tmp/planrs_bg.wasm" "$wasm_bin"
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
