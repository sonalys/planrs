#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "usage: scripts/worktree-new.sh [--install] <slug> [base-ref]" >&2
}

install=0
positional=()
while (($#)); do
  case $1 in
    --install) install=1 ;;
    -h | --help)
      usage
      exit 0
      ;;
    -*)
      echo "worktree-new: unknown option '$1'" >&2
      usage
      exit 2
      ;;
    *) positional+=("$1") ;;
  esac
  shift
done

if ((${#positional[@]} < 1 || ${#positional[@]} > 2)); then
  usage
  exit 2
fi

slug=${positional[0]}
base_ref=${positional[1]:-}

if [[ ! $slug =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]]; then
  echo "worktree-new: invalid slug '$slug' (use [A-Za-z0-9][A-Za-z0-9_.-]*, no slashes)" >&2
  exit 2
fi

if [[ $slug == "main" || $slug == "master" || $slug == "develop" ]]; then
  echo "worktree-new: refusing to create a worktree named '$slug'" >&2
  exit 2
fi

common_dir=$(cd "$(git rev-parse --git-common-dir)" && pwd)
main_root=$(dirname "$common_dir")
if [[ -z $base_ref ]]; then
  if git -C "$main_root" rev-parse --verify --quiet "refs/heads/develop^{commit}" >/dev/null 2>&1; then
    base_ref=develop
  else
    base_ref=main
  fi
fi
wt_root="$main_root/.worktrees"
wt_dir="$wt_root/$slug"
if [[ -f $wt_dir/.git ]]; then
  if ((install)); then
    bash "$wt_dir/scripts/web-install.sh" >&2
  fi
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

if ((install)); then
  bash "$wt_dir/scripts/web-install.sh" >&2
fi

printf '%s\n' "$wt_dir"
