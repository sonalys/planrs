#!/usr/bin/env bash
# The Cargo target directory of this checkout's own (DR-0041).
#
# A target directory shared by worktrees of this repository mixes their
# builds. Cargo names a workspace crate's artifacts by its path relative to
# the workspace, so every worktree uses the same names, and it keeps an
# artifact while the worktree's sources are older than it. A worktree whose
# files are older than another worktree's build then runs that branch's code,
# with that worktree's paths compiled in.
#
# Usage:
#   scripts/worktree-target.sh --print  print the directory a linked worktree
#                                       should build into, or nothing where
#                                       Cargo's own choice is already its own
#   scripts/worktree-target.sh --prune  delete the directories of worktrees
#                                       that no longer exist
#
# The directory sits next to the one Cargo would use otherwise:
# `<that directory>/planrs-worktrees/<worktree name>`. The main checkout, CI,
# and a checkout that builds into its own `target/` print nothing.
# `scripts/worktree-env.sh` exports the result as CARGO_TARGET_DIR.

set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"

# The directory Cargo picks without an override, from its own settings.
default_target() {
  env -u CARGO_TARGET_DIR -u CARGO_BUILD_TARGET_DIR \
    cargo metadata --format-version 1 --no-deps |
    grep -o '"target_directory":"[^"]*"' |
    cut -d'"' -f4
}

linked_worktree() {
  local git_dir common_dir
  git_dir=$(git rev-parse --absolute-git-dir 2>/dev/null) || return 1
  common_dir=$(cd "$(git rev-parse --git-common-dir)" && pwd)
  [[ $git_dir != "$common_dir" ]]
}

print_target() {
  linked_worktree || return 0
  local current
  current=$(default_target)
  [[ -n $current && $current != "$root/target" ]] || return 0
  echo "$current/planrs-worktrees/$(basename "$root")"
}

prune() {
  local base
  base="$(default_target)/planrs-worktrees"
  # Only ever delete inside the directory this script names.
  if [[ $base != /*/planrs-worktrees ]]; then
    echo "worktree-target: refusing to prune $base" >&2
    return 1
  fi
  [[ -d $base ]] || return 0
  local live entry name
  live=$(git worktree list --porcelain | sed -n 's/^worktree //p' | xargs -r -n1 basename)
  for entry in "$base"/*/; do
    [[ -d $entry ]] || continue
    name=$(basename "$entry")
    if ! grep -qxF "$name" <<<"$live"; then
      echo "worktree-target: removing $entry (no worktree named $name)" >&2
      rm -rf -- "$entry"
    fi
  done
}

case "${1:-}" in
  --print) print_target ;;
  --prune) prune ;;
  -h | --help) sed -n '2,21p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' ;;
  *)
    echo "usage: scripts/worktree-target.sh --print | --prune" >&2
    exit 2
    ;;
esac
