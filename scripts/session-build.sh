#!/usr/bin/env bash
# Build this checkout's server binary or WASM package and take a copy that
# nothing else will overwrite (DR-0041, DR-0080).
#
# A linked worktree builds into a Cargo target directory of its own
# (scripts/worktree-env.sh, DR-0041). A checkout that still shares one,
# such as the main checkout with `build.target-dir` in ~/.cargo/config.toml,
# is protected as well: `debug/planrs` and
# `wasm32-unknown-unknown/wasm-release/planrs.wasm` are single files there, so
# the build and the copy run under one lock, forcing a relink only when the
# target directory is shared. The server binary is copied to a session-owned
# path, so a later build does not replace a binary that is running.
#
# WASM builds are cached by content hash across worktrees
# (scripts/worktree-target.sh --wasm-cache-dir), so new worktrees with
# unchanged Rust sources restore web/src/wasm in milliseconds instead of
# running a cold fat-LTO build.

set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/session-build.sh server [OUT]
       scripts/session-build.sh wasm [--if-stale] [--no-cache]

server  Build the server and copy its binary to OUT, by default
        /tmp/opencode/deployments/<checkout-directory>.planrs. Run the copy,
        never target/debug/planrs.
wasm    Build the WASM core and generate web/src/wasm with wasm-bindgen.
        With --if-stale, only when web/src/wasm/planrs_bg.wasm is missing
        or older than a WASM-compiled Rust source or manifest; otherwise it
        returns at once. With --no-cache, bypasses the shared WASM artifact
        cache and refreshes it.
EOF
}

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"

wasm_dir=web/src/wasm
wasm_bin=$wasm_dir/planrs_bg.wasm

# Files that compile into planrs.wasm (matches src/lib.rs cfg(not(wasm32))
# exclusions and workspace crates compiled for wasm32-unknown-unknown).
wasm_input_files() {
  local extra=()
  [[ -f Cargo.toml ]] && extra+=(Cargo.toml)
  [[ -f Cargo.lock ]] && extra+=(Cargo.lock)
  [[ -f .cargo/config.toml ]] && extra+=(.cargo/config.toml)
  {
    printf '%s\n' "${extra[@]}"
    find src -type f \
      ! -name '*.md' \
      ! -path 'src/main.rs' \
      ! -path 'src/adapters.rs' ! -path 'src/adapters/*' \
      ! -path 'src/controller.rs' ! -path 'src/controller/*' \
      ! -path 'src/oidc.rs' ! -path 'src/oidc/*' \
      ! -path 'src/plugins.rs' ! -path 'src/plugins/*' \
      ! -path 'src/ports.rs' ! -path 'src/ports/*' \
      ! -path 'src/seed.rs' ! -path 'src/seed/*' \
      ! -path 'src/telemetry.rs' ! -path 'src/telemetry/*' \
      2>/dev/null || true
    find crates -type f \
      ! -name '*.md' \
      ! -path 'crates/*/tests/*' \
      ! -path 'crates/planrs-plugins/src/*' \
      ! -path 'crates/planrs-link-preview/src/*' \
      2>/dev/null || true
  } | LC_ALL=C sort -u
}

# The WASM core needs a build when it is missing, or older than any WASM-bound
# Rust source or manifest.
wasm_stale() {
  [[ -f $wasm_bin && -f $wasm_dir/planrs.js ]] || return 0
  local f
  while IFS= read -r f; do
    [[ -n $f && $f -nt $wasm_bin ]] && return 0
  done < <(wasm_input_files)
  return 1
}

wasm_cache_key() {
  local rustc_ver bindgen_ver opt_ver
  rustc_ver=$(rustc --version --verbose 2>/dev/null || echo unknown)
  bindgen_ver=$(wasm-bindgen --version 2>/dev/null || echo unknown)
  opt_ver=$(wasm-opt --version 2>/dev/null || echo none)
  {
    printf 'v1\n'
    printf 'rustc=%s\n' "$rustc_ver"
    printf 'wasm-bindgen=%s\n' "$bindgen_ver"
    printf 'wasm-opt=%s\n' "$opt_ver"
    printf 'RUSTFLAGS=%s\n' "${RUSTFLAGS:-}"
    printf 'CARGO_ENCODED_RUSTFLAGS=%s\n' "${CARGO_ENCODED_RUSTFLAGS:-}"
    sha256sum scripts/session-build.sh
    wasm_input_files | xargs -d '\n' -r sha256sum
  } | sha256sum | awk '{print $1}'
}

install_wasm_dir() {
  local src_dir=$1
  mkdir -p "$wasm_dir"
  local stage file
  stage=$(mktemp -d "$wasm_dir/.build.XXXXXX")
  for file in "$src_dir"/*; do
    [[ -f $file ]] || continue
    [[ $(basename "$file") == .complete ]] && continue
    cp "$file" "$stage/" || { rm -rf "$stage"; return 1; }
  done
  for file in "$stage"/*; do
    [[ -f $file ]] || continue
    [[ $file == */planrs_bg.wasm ]] || mv -f "$file" "$wasm_dir/" || { rm -rf "$stage"; return 1; }
  done
  # Touch planrs_bg.wasm before moving it into place last so wasm_stale()
  # sees it newer than freshly checked-out worktree files.
  touch "$stage/planrs_bg.wasm"
  mv -f "$stage/planrs_bg.wasm" "$wasm_bin" || { rm -rf "$stage"; return 1; }
  rm -rf "$stage"
}

store_wasm_cache() {
  local cache_base=$1 key=$2 src_dir=$3
  [[ -n $cache_base ]] || return 0
  mkdir -p "$cache_base" 2>/dev/null || return 0
  [[ -w $cache_base ]] || return 0

  local dest="$cache_base/$key"
  local tmp="$cache_base/.tmp.$key.$$"
  rm -rf "$tmp"
  mkdir -p "$tmp"
  local file
  for file in "$src_dir"/*; do
    [[ -f $file ]] || continue
    cp "$file" "$tmp/"
  done
  : >"$tmp/.complete"

  if [[ -d $dest ]]; then
    # Replace on explicit refresh (--no-cache) or clean up race winner.
    if [[ -n $no_cache ]]; then
      local old="$cache_base/.old.$key.$$"
      mv "$dest" "$old" 2>/dev/null || true
      mv "$tmp" "$dest" 2>/dev/null || rm -rf "$tmp"
      rm -rf "$old"
    else
      rm -rf "$tmp"
      touch "$dest/.complete" 2>/dev/null || true
    fi
  else
    mv "$tmp" "$dest" 2>/dev/null || rm -rf "$tmp"
  fi

  # Retain the 10 most recently used entries.
  local count=0 entry
  while IFS= read -r entry; do
    [[ -n $entry && -d $entry ]] || continue
    count=$((count + 1))
    if ((count > 10)); then
      rm -rf -- "$entry"
    fi
  done < <(
    for d in "$cache_base"/*/; do
      [[ -d $d ]] || continue
      local stamp=$d
      [[ -f "$d/.complete" ]] && stamp="$d/.complete"
      printf '%s\t%s\n' "$(stat -c '%Y' "$stamp" 2>/dev/null || echo 0)" "${d%/}"
    done | sort -rn | cut -f2-
  )
}

cmd=${1:-}
if_stale=''
no_cache=''

case "$cmd" in
  server)
    server_out=${2:-}
    ;;
  wasm)
    shift
    while (($#)); do
      case $1 in
        --if-stale) if_stale=1 ;;
        --no-cache) no_cache=1 ;;
        *)
          usage >&2
          exit 2
          ;;
      esac
      shift
    done
    if [[ -n $if_stale ]] && ! wasm_stale; then
      exit 0
    fi
    ;;
  -h | --help)
    usage
    exit 0
    ;;
  *)
    usage >&2
    exit 2
    ;;
esac

# Fast path for WASM cache hit before acquiring any Cargo target lock.
wasm_cache_base=''
wasm_key=''
wasm_tmp=''
if [[ $cmd == wasm ]]; then
  wasm_cache_base=$(bash scripts/worktree-target.sh --wasm-cache-dir 2>/dev/null || true)
  if [[ -n $wasm_cache_base ]]; then
    wasm_key=$(wasm_cache_key)
    if [[ -z $no_cache && -f "$wasm_cache_base/$wasm_key/.complete" && -f "$wasm_cache_base/$wasm_key/planrs_bg.wasm" ]]; then
      install_wasm_dir "$wasm_cache_base/$wasm_key"
      touch "$wasm_cache_base/$wasm_key/.complete" 2>/dev/null || true
      echo "session-build: restored $wasm_dir from cache (${wasm_key:0:12})" >&2
      exit 0
    fi
  fi
  if [[ -n $if_stale ]]; then
    if [[ -f $wasm_bin ]]; then
      echo "session-build: $wasm_dir is older than the Rust sources; rebuilding it with \`bun run build:wasm\`…" >&2
    else
      echo "session-build: $wasm_bin is missing; building it with \`bun run build:wasm\` (once per worktree)…" >&2
    fi
  fi
fi

# A linked worktree builds into a target directory of its own (DR-0041) and
# shares compiled dependencies via sccache (DR-0080).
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

# True when $target_dir is owned exclusively by this checkout (so forcing a
# relink via `touch` is unnecessary).
is_isolated_target() {
  [[ $target_dir == "$root/target" || $target_dir == */planrs-worktrees/"$(basename "$root")" ]]
}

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
  if ! is_isolated_target; then
    # Shared target directory: relink this checkout's binary even when mtimes look fresh.
    touch src/main.rs
  fi
  cargo build -p planrs --bin planrs
  local built="$target_dir/debug/planrs"
  # Skip copying the ~490 MiB binary when the session copy already matches the built artifact.
  if [[ -x $out ]] &&
    [[ $(stat -c '%Y:%s' "$out" 2>/dev/null) == "$(stat -c '%Y:%s' "$built" 2>/dev/null)" ]]; then
    echo "$out"
    return 0
  fi
  # Replace rather than overwrite: a copy that is running stays intact.
  cp -p "$built" "$out.tmp.$$"
  mv -f "$out.tmp.$$" "$out"
  echo "$out"
}

build_wasm() {
  # A run that waited for the lock may find it built by the run it waited on.
  if [[ -n $if_stale ]] && ! wasm_stale; then
    return 0
  fi
  if [[ -z $no_cache && -n $wasm_cache_base && -n $wasm_key && -f "$wasm_cache_base/$wasm_key/.complete" && -f "$wasm_cache_base/$wasm_key/planrs_bg.wasm" ]]; then
    install_wasm_dir "$wasm_cache_base/$wasm_key"
    touch "$wasm_cache_base/$wasm_key/.complete" 2>/dev/null || true
    echo "session-build: restored $wasm_dir from cache (${wasm_key:0:12})" >&2
    return 0
  fi
  if ! is_isolated_target; then
    # Shared target directory: rebuild this checkout's crate so wasm-release/planrs.wasm is its own.
    touch src/lib.rs
  fi
  cargo build -p planrs --target wasm32-unknown-unknown --lib --profile wasm-release
  # Generate beside the output, then rename each file into place, the
  # binary last: a test run reading web/src/wasm meanwhile never sees a
  # half-written file, and a binary newer than the sources has its
  # bindings beside it.
  mkdir -p "$wasm_dir"
  wasm_tmp=$(mktemp -d "$wasm_dir/.build.XXXXXX")
  trap '[[ -n ${wasm_tmp:-} ]] && rm -rf "$wasm_tmp"' EXIT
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
  if [[ -n $wasm_cache_base && -n $wasm_key ]]; then
    store_wasm_cache "$wasm_cache_base" "$wasm_key" "$wasm_tmp"
  fi
  local file
  for file in "$wasm_tmp"/*; do
    [[ $file == */planrs_bg.wasm ]] || mv -f "$file" "$wasm_dir/"
  done
  mv -f "$wasm_tmp/planrs_bg.wasm" "$wasm_bin"
}

case "$cmd" in
  server) build_server "$server_out" ;;
  wasm) build_wasm ;;
esac
