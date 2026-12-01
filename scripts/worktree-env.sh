# Source this file to build a linked worktree in a Cargo target directory of
# its own (DR-0041). It exports CARGO_TARGET_DIR, and RUSTC_WRAPPER=sccache
# when sccache is installed, so worktrees share compiled dependencies through
# a cache keyed by content. An override already in the environment wins, and
# the main checkout and CI are left as they are.
#
#   . scripts/worktree-env.sh

if [ -z "${CARGO_TARGET_DIR:-}" ]; then
  _planrs_target="$(bash "$(dirname "${BASH_SOURCE[0]}")/worktree-target.sh" --print)"
  if [ -n "$_planrs_target" ]; then
    export CARGO_TARGET_DIR="$_planrs_target"
    if [ -z "${RUSTC_WRAPPER:-}" ] && command -v sccache >/dev/null 2>&1; then
      RUSTC_WRAPPER="$(command -v sccache)"
      export RUSTC_WRAPPER
    fi
  fi
  unset _planrs_target
fi
