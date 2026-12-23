#!/usr/bin/env bash
set -euo pipefail

payload=$(cat)

if ! command -v jq >/dev/null 2>&1; then
  if [[ $payload == *'"PreToolUse"'* ]]; then
    printf '{"decision":"ask","reason":"agent-guard-main requires jq"}\n'
  else
    printf '{}\n'
  fi
  exit 0
fi

event=$(printf '%s' "$payload" | jq -r '.hookEventName // ""')
find_git_root() {
  local cur
  cur=$(realpath -m "$1")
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
protected_main_checkout_branch() {
  local info kind root branch
  info=$(find_git_root "$1")
  kind=${info%%|*}
  root=${info#*|}
  [[ $kind == "dir" && -n $root ]] || return 1
  branch=$(git -C "$root" symbolic-ref --quiet --short HEAD 2>/dev/null || true)
  [[ $branch == "main" || $branch == "master" || $branch == "develop" ]] || return 1
  printf '%s\n' "$branch"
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
    if [[ -n $cwd ]] && branch=$(protected_main_checkout_branch "$cwd"); then
      jq -n --arg msg \
        "Main checkout detected (branch '$branch'). Direct file edits on $branch are blocked. Before editing files, create a linked worktree with \`bash scripts/worktree-new.sh <slug>\` (under .worktrees/<slug>) or delegate to a subagent/swarm with \`Workspace: \"share\"\`." \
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

    if branch=$(protected_main_checkout_branch "$target_abs"); then
      jq -n --arg reason \
        "Blocked: never edit files directly in the main checkout (branch '$branch'). Create a linked worktree first with \`bash scripts/worktree-new.sh <slug>\` (creates .worktrees/<slug>) or delegate to a subagent/swarm with \`Workspace: \"share\"\`, then edit inside that worktree." \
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
