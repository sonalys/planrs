#!/usr/bin/env bash
# Create or reuse a linked git worktree under <main-checkout>/.worktrees/<slug>.
#
# Usage:
#   scripts/worktree-new.sh <slug> [base-ref]
#
# - Places the worktree inside the workspace on the same filesystem as
#   ~/.bun/install/cache (fast hardlinked node_modules) and inside agent
#   sandboxes.
# - Validates <slug> so container/target names (agent-env.sh, worktree-target.sh)
#   always succeed.
# - Prints the absolute worktree path on stdout.
set -euo pipefail

usage() {
  echo "usage: scripts/worktree-new.sh <slug> [base-ref]" >&2
}

if (($# < 1 || $# > 2)); then
  usage
  exit 2
fi

slug=$1
base_ref=${2:-main}

if [[ ! $slug =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]]; then
  echo "worktree-new: invalid slug '$slug' (use [A-Za-z0-9][A-Za-z0-9_.-]*, no slashes)" >&2
  exit 2
fi

if [[ $slug == "main" || $slug == "master" ]]; then
  echo "worktree-new: refusing to create a worktree named '$slug'" >&2
  exit 2
fi

common_dir=$(cd "$(git rev-parse --git-common-dir)" && pwd)
main_root=$(dirname "$common_dir")
wt_root="$main_root/.worktrees"
wt_dir="$wt_root/$slug"

# Idempotent reuse when this worktree already exists.
if [[ -f $wt_dir/.git ]]; then
  printf '%s\n' "$wt_dir"
  exit 0
fi

if [[ -e $wt_dir ]]; then
  echo "worktree-new: '$wt_dir' exists but is not a linked git worktree" >&2
  exit 1
fi

mkdir -p "$wt_root"

if git -C "$main_root" show-ref --verify --quiet "refs/heads/$slug"; then
  git -C "$main_root" worktree add "$wt_dir" "$slug" >&2
else
  git -C "$main_root" worktree add -b "$slug" "$wt_dir" "$base_ref" >&2
fi

printf '%s\n' "$wt_dir"
