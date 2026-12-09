# Source this file to configure Cargo target isolation (DR-0041) and shared
# sccache caching (DR-0080). It exports CARGO_TARGET_DIR for linked worktrees,
# and RUSTC_WRAPPER=sccache (with SCCACHE_DIR and SCCACHE_CACHE_SIZE) for both
# the main checkout and linked worktrees when sccache is installed. An override
# already in the environment wins (pass RUSTC_WRAPPER= to disable sccache).
#
#   . scripts/worktree-env.sh

_planrs_env_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ -z "${CARGO_TARGET_DIR:-}" ]; then
  _planrs_target="$(bash "$_planrs_env_dir/worktree-target.sh" --print)"
  if [ -n "$_planrs_target" ]; then
    export CARGO_TARGET_DIR="$_planrs_target"
  fi
  unset _planrs_target
fi

if [ -z "${RUSTC_WRAPPER+x}" ] && command -v sccache >/dev/null 2>&1; then
  RUSTC_WRAPPER="$(command -v sccache)"
  export RUSTC_WRAPPER
  if [ -z "${SCCACHE_DIR:-}" ]; then
    _planrs_sccache_dir="$(bash "$_planrs_env_dir/worktree-target.sh" --sccache-dir)"
    if [ -n "$_planrs_sccache_dir" ]; then
      export SCCACHE_DIR="$_planrs_sccache_dir"
    fi
    unset _planrs_sccache_dir
  fi
  if [ -z "${SCCACHE_CACHE_SIZE:-}" ]; then
    export SCCACHE_CACHE_SIZE="25G"
  fi
  # sccache cannot cache incremental Rust compilations; disabling incremental
  # allows every workspace crate to hit the shared sccache across worktrees.
  if [ -z "${CARGO_INCREMENTAL+x}" ]; then
    export CARGO_INCREMENTAL="0"
  fi
fi

unset _planrs_env_dir
