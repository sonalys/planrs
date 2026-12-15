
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
  if [ -z "${SCCACHE_SERVER_UDS:-}" ] && [ -z "${SCCACHE_SERVER_PORT:-}" ]; then
    _planrs_sccache_uds="$(bash "$_planrs_env_dir/worktree-target.sh" --sccache-uds)"
    if [ -n "$_planrs_sccache_uds" ]; then
      export SCCACHE_SERVER_UDS="$_planrs_sccache_uds"
    fi
    unset _planrs_sccache_uds
  fi
  if [ -z "${SCCACHE_CACHE_SIZE:-}" ]; then
    export SCCACHE_CACHE_SIZE="25G"
  fi
  if [ -z "${CARGO_INCREMENTAL+x}" ]; then
    export CARGO_INCREMENTAL="0"
  fi
fi

unset _planrs_env_dir
