#!/usr/bin/env bash
# Antigravity lifecycle hook guarding the main checkout against direct edits.
#
# Configured in .agents/hooks.json for:
#   - SessionStart: emits a one-line notice only when starting in the main
#     checkout on `main` (silent inside linked worktrees or feature branches).
#   - PreToolUse (file write/edit tools): denies writes inside the main
#     checkout on `main`, allows writes inside linked worktrees/feature
#     branches within workspacePaths or artifactDirectoryPath, and asks for
#     paths outside those roots.
set -euo pipefail

payload=$(cat)

if ! command -v jq >/dev/null 2>&1; then
  # Fail safe: never silently auto-allow PreToolUse when jq is unavailable.
  if [[ $payload == *'"PreToolUse"'* ]]; then
    printf '{"decision":"ask","reason":"agent-guard-main requires jq"}\n'
  else
    printf '{}\n'
  fi
  exit 0
fi

event=$(printf '%s' "$payload" | jq -r '.hookEventName // ""')

# Walk up from $1 (which may not exist yet) to find the nearest enclosing .git.
# Prints: "file|<root>" (linked worktree), "dir|<root>" (main/clone), or "none|".
find_git_root() {
  local cur
  cur=$(realpath -m "$1")
  # If the target itself is not an existing directory, start from its parent
  # unless the target itself is a repo root containing .git.
  if [[ ! -d $cur ]]; then
    cur=$(dirname "$cur")
  fi
  while :; do
    if [[ -f $cur/.git ]]; then
      printf 'file|%s\n' "$cur"
      return 0
    fi
    if [[ -d $cur/.git ]]; then
      printf 'dir|%s\n' "$cur"
      return 0
    fi
    local parent
    parent=$(dirname "$cur")
    if [[ $parent == "$cur" ]]; then
      printf 'none|\n'
      return 0
    fi
    cur=$parent
  done
}

# True when $1 resolves inside a non-linked checkout whose HEAD is main/master.
is_protected_main_checkout() {
  local info kind root branch
  info=$(find_git_root "$1")
  kind=${info%%|*}
  root=${info#*|}
  [[ $kind == "dir" && -n $root ]] || return 1
  branch=$(git -C "$root" symbolic-ref --quiet --short HEAD 2>/dev/null || true)
  [[ $branch == "main" || $branch == "master" ]]
}

path_within() {
  local target=$1 base=$2
  [[ -n $base ]] || return 1
  base=$(realpath -m "$base")
  [[ $target == "$base" || $target == "$base/"* ]]
}

case "$event" in
  SessionStart)
    cwd=$(printf '%s' "$payload" | jq -r '.cwd // ""')
    if [[ -n $cwd ]] && is_protected_main_checkout "$cwd"; then
      jq -n --arg msg \
        "Main checkout detected (branch 'main'). Direct file edits on main are blocked. Before editing files, create a linked worktree with \`bash scripts/worktree-new.sh <slug>\` (under .worktrees/<slug>) or delegate to a subagent/swarm with \`Workspace: \"share\"\`." \
        '{injectSteps:[{systemMessage:{systemMessage:$msg}}]}'
    else
      printf '{}\n'
    fi
    ;;

  PreToolUse)
    cwd=$(printf '%s' "$payload" | jq -r '.cwd // ""')
    target=$(printf '%s' "$payload" | jq -r '
      .toolCall.args.Path
      // .toolCall.args.TargetFile
      // .toolCall.args.path
      // .toolCall.args.file_path
      // ""
    ')

    if [[ -z $target ]]; then
      jq -n '{decision:"ask",reason:"Worktree guard could not determine target file path."}'
      exit 0
    fi

    if [[ $target != /* && -n $cwd ]]; then
      target="$cwd/$target"
    fi
    target_abs=$(realpath -m "$target")

    if is_protected_main_checkout "$target_abs"; then
      jq -n --arg reason \
        "Blocked: never edit files directly in the main checkout (branch 'main'). Create a linked worktree first with \`bash scripts/worktree-new.sh <slug>\` (creates .worktrees/<slug>) or delegate to a subagent/swarm with \`Workspace: \"share\"\`, then edit inside that worktree." \
        '{decision:"deny",reason:$reason}'
      exit 0
    fi

    artifact_dir=$(printf '%s' "$payload" | jq -r '.artifactDirectoryPath // ""')
    if path_within "$target_abs" "$artifact_dir"; then
      printf '{"decision":"allow"}\n'
      exit 0
    fi

    while IFS= read -r ws; do
      if path_within "$target_abs" "$ws"; then
        printf '{"decision":"allow"}\n'
        exit 0
      fi
    done < <(printf '%s' "$payload" | jq -r '.workspacePaths[]? // empty')

    jq -n '{decision:"ask",reason:"Target path is outside the active workspace and artifact directory."}'
    ;;

  *)
    printf '{}\n'
    ;;
esac
