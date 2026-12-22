#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/session-build.sh server [OUT]
       scripts/session-build.sh wasm [--if-stale] [--no-cache] [--release]

server  Build the server and copy its binary to OUT, by default
        /tmp/opencode/deployments/<checkout-directory>.planrs. Run the copy,
        never target/debug/planrs.
wasm    Build the WASM core and generate web/src/wasm with wasm-bindgen.
        Defaults to the fast `wasm-dev` profile locally (or `wasm-release`
        with `--release`, `CI=true`, or `PLANRS_WASM_PROFILE=wasm-release`).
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
WASM_CRATES=(
  authz
  planrs-api
  planrs-auth
  planrs-automation
  planrs-crdt
  planrs-local-graphql
  planrs-richtext
  planrs-themes
  planrs-wasm
)
wasm_input_files() {
  local extra=() crate
  [[ -f Cargo.toml ]] && extra+=(Cargo.toml)
  [[ -f Cargo.lock ]] && extra+=(Cargo.lock)
  [[ -f .cargo/config.toml ]] && extra+=(.cargo/config.toml)
  {
    printf '%s\n' "${extra[@]}"
    for crate in "${WASM_CRATES[@]}"; do
      [[ -d "crates/$crate" ]] || continue
      find "crates/$crate" -type f \
        ! -name '*.md' \
        ! -path "crates/$crate/tests/*" \
        2>/dev/null || true
    done
  } | LC_ALL=C sort -u
}
wasm_stale() {
  [[ -f $wasm_bin && -f $wasm_dir/planrs.js ]] || return 0
  local f
  while IFS= read -r f; do
    [[ -n $f && $f -nt $wasm_bin ]] && return 0
  done < <(wasm_input_files)
  return 1
}

wasm_opt_min_version=120
wasm_opt_version() {
  local ver
  ver=$(wasm-opt --version 2>/dev/null || true)
  if [[ $ver =~ version[[:space:]]+([0-9]+) ]]; then
    printf '%s\n' "${BASH_REMATCH[1]}"
  fi
}
wasm_opt_supported() {
  local maj
  maj=$(wasm_opt_version)
  [[ -n $maj ]] && ((maj >= wasm_opt_min_version))
}

wasm_cache_key() {
  local rustc_ver bindgen_ver opt_ver
  rustc_ver=$(rustc --version --verbose 2>/dev/null || echo unknown)
  bindgen_ver=$(wasm-bindgen --version 2>/dev/null || echo unknown)
  if [[ $wasm_profile == "wasm-release" ]]; then
    if wasm_opt_supported; then
      opt_ver=$(wasm-opt --version 2>/dev/null || echo none)
    else
      opt_ver=none
    fi
  else
    opt_ver=skipped
  fi
  {
    printf 'v2\n'
    printf 'profile=%s\n' "$wasm_profile"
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
if [[ -n ${PLANRS_WASM_PROFILE:-} ]]; then
  wasm_profile=$PLANRS_WASM_PROFILE
elif [[ ${CI:-} == "true" || ${CI:-} == "1" ]]; then
  wasm_profile=wasm-release
else
  wasm_profile=wasm-dev
fi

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
        --release) wasm_profile=wasm-release ;;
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
is_isolated_target() {
  [[ $target_dir == "$root/target" || $target_dir == */planrs-worktrees/"$(basename "$root")" ]]
}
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
    touch src/main.rs
  fi
  cargo build -p planrs --bin planrs
  local built="$target_dir/debug/planrs"
  if [[ -x $out ]] &&
    [[ $(stat -c '%Y:%s' "$out" 2>/dev/null) == "$(stat -c '%Y:%s' "$built" 2>/dev/null)" ]]; then
    echo "$out"
    return 0
  fi
  cp -p "$built" "$out.tmp.$$"
  mv -f "$out.tmp.$$" "$out"
  echo "$out"
}

build_wasm() {
  if [[ -n $if_stale ]] && ! wasm_stale; then
    return 0
  fi
  if [[ -z $no_cache && -n $wasm_cache_base && -n $wasm_key && -f "$wasm_cache_base/$wasm_key/.complete" && -f "$wasm_cache_base/$wasm_key/planrs_bg.wasm" ]]; then
    install_wasm_dir "$wasm_cache_base/$wasm_key"
    touch "$wasm_cache_base/$wasm_key/.complete" 2>/dev/null || true
    echo "session-build: restored $wasm_dir from cache (${wasm_key:0:12})" >&2
    return 0
  fi
  local wasm_target_dir="$target_dir"
  if is_isolated_target; then
    wasm_target_dir="$target_dir/wasm-target"
    mkdir -p "$wasm_target_dir"
  fi
  if ! is_isolated_target; then
    touch crates/planrs-wasm/src/lib.rs
  fi
  CARGO_TARGET_DIR="$wasm_target_dir" \
    cargo build -p planrs-wasm --target wasm32-unknown-unknown --lib --profile "$wasm_profile"
  mkdir -p "$wasm_dir"
  wasm_tmp=$(mktemp -d "$wasm_dir/.build.XXXXXX")
  trap '[[ -n ${wasm_tmp:-} ]] && rm -rf "$wasm_tmp"' EXIT
  wasm-bindgen --target web --typescript \
    --out-name planrs \
    --remove-name-section --remove-producers-section \
    "$wasm_target_dir/wasm32-unknown-unknown/$wasm_profile/planrs_wasm.wasm" \
    --out-dir "$wasm_tmp"
  if [[ $wasm_profile == "wasm-release" ]] && command -v wasm-opt >/dev/null 2>&1; then
    if wasm_opt_supported; then
      if wasm-opt -O3 \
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
    else
      echo "session-build: skipping wasm-opt (need version >= $wasm_opt_min_version, found $(wasm-opt --version 2>/dev/null || echo unknown))" >&2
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
