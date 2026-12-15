#!/usr/bin/env bash
set -euo pipefail
shopt -s nullglob

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"
default_target() {
  if [[ -n ${PLANRS_CARGO_DEFAULT_TARGET:-} ]]; then
    printf '%s\n' "$PLANRS_CARGO_DEFAULT_TARGET"
    return 0
  fi
  env -u CARGO_TARGET_DIR -u CARGO_BUILD_TARGET_DIR \
    cargo metadata --format-version 1 --no-deps |
    grep -o '"target_directory":"[^"]*"' |
    cut -d'"' -f4
}

git_common_dir() {
  local common
  common=$(git rev-parse --git-common-dir 2>/dev/null) || return 1
  (cd "$common" && pwd)
}

linked_worktree() {
  local git_dir common_dir
  git_dir=$(git rev-parse --absolute-git-dir 2>/dev/null) || return 1
  common_dir=$(git_common_dir) || return 1
  [[ $git_dir != "$common_dir" ]]
}
writable_path() {
  local p=$1
  if [[ -e $p ]]; then
    [[ -d $p && -w $p ]]
  else
    [[ -d $(dirname "$p") && -w $(dirname "$p") ]]
  fi
}

print_target() {
  local current
  current=$(default_target)
  [[ -n $current && $current != "$root/target" ]] || return 0
  if ! writable_path "$current"; then
    if writable_path "$root/target"; then
      printf '%s\n' "$root/target"
    fi
    return 0
  fi
  linked_worktree || return 0
  printf '%s\n' "$current/planrs-worktrees/$(basename "$root")"
}

print_sccache_dir() {
  local current candidate common slug
  current=$(default_target)
  if [[ -n $current && $current != "$root/target" ]]; then
    candidate="$(dirname "$current")/sccache"
    if writable_path "$candidate"; then
      printf '%s\n' "$candidate"
      return 0
    fi
  fi
  local default_sccache="${XDG_CACHE_HOME:-$HOME/.cache}/sccache"
  if ! writable_path "$default_sccache"; then
    if common=$(git_common_dir); then
      slug=$(printf '%s' "$common" | sha256sum | cut -c1-12)
      candidate="${TMPDIR:-/tmp}/planrs-cache-$(id -u)-$slug/sccache"
    else
      candidate="${TMPDIR:-/tmp}/planrs-sccache-$(id -u)"
    fi
    if writable_path "$(dirname "$candidate")"; then
      printf '%s\n' "$candidate"
    fi
  fi
}

print_sccache_uds() {
  local slug
  slug=$(printf '%s' "$root" | sha256sum | cut -c1-8)
  printf '%s/planrs-sccache-%s-%s.sock\n' "${TMPDIR:-/tmp}" "$(id -u)" "$slug"
}

print_wasm_cache_dir() {
  if [[ -n ${PLANRS_WASM_CACHE_DIR:-} ]]; then
    printf '%s\n' "$PLANRS_WASM_CACHE_DIR"
    return 0
  fi
  local current candidate common slug
  current=$(default_target)
  if [[ -n $current && $current != "$root/target" ]]; then
    candidate="$current/planrs-wasm-cache"
    if writable_path "$candidate"; then
      printf '%s\n' "$candidate"
      return 0
    fi
  fi
  if common=$(git_common_dir); then
    candidate="$common/planrs-wasm-cache"
    if writable_path "$candidate"; then
      printf '%s\n' "$candidate"
      return 0
    fi
    slug=$(printf '%s' "$common" | sha256sum | cut -c1-12)
    candidate="${TMPDIR:-/tmp}/planrs-cache-$(id -u)-$slug/planrs-wasm-cache"
    if writable_path "$(dirname "$candidate")"; then
      printf '%s\n' "$candidate"
      return 0
    fi
  fi
}

print_check_cache_dir() {
  if [[ -n ${PLANRS_CHECK_CACHE_DIR:-} ]]; then
    printf '%s\n' "$PLANRS_CHECK_CACHE_DIR"
    return 0
  fi
  local current candidate common slug
  current=$(default_target)
  if [[ -n $current && $current != "$root/target" ]]; then
    candidate="$current/planrs-check-cache"
    if writable_path "$candidate"; then
      printf '%s\n' "$candidate"
      return 0
    fi
  fi
  if common=$(git_common_dir); then
    candidate="$common/planrs-check-cache"
    if writable_path "$candidate"; then
      printf '%s\n' "$candidate"
      return 0
    fi
    slug=$(printf '%s' "$common" | sha256sum | cut -c1-12)
    candidate="${TMPDIR:-/tmp}/planrs-cache-$(id -u)-$slug/planrs-check-cache"
    if writable_path "$(dirname "$candidate")"; then
      printf '%s\n' "$candidate"
      return 0
    fi
  fi
}
live_worktree_names() {
  local line wt_path='' prunable=0
  flush_stanza() {
    [[ -n $wt_path ]] || return 0
    if ((prunable == 0)); then
      basename "$wt_path"
    elif [[ ! -d $(dirname "$wt_path") ]]; then
      basename "$wt_path"
    fi
    wt_path=''
    prunable=0
  }
  while IFS= read -r line || [[ -n $line ]]; do
    case $line in
      worktree\ *)
        flush_stanza
        wt_path=${line#worktree }
        ;;
      prunable*)
        prunable=1
        ;;
      '')
        flush_stanza
        ;;
    esac
  done < <(git worktree list --porcelain)
  flush_stanza
}
target_is_locked() {
  local dir=$1 lock
  command -v flock >/dev/null 2>&1 || return 1
  for lock in \
    "$dir/.planrs-session-build.lock" \
    "$dir/debug/.cargo-lock" \
    "$dir/debug/.cargo-build-lock" \
    "$dir/release/.cargo-lock" \
    "$dir/wasm-release/.cargo-lock" \
    "$dir/wasm-target/.cargo-lock" \
    "$dir/wasm-clippy/.cargo-lock" \
    "$dir/wasm-target/wasm32-unknown-unknown/wasm-dev/.cargo-lock" \
    "$dir/wasm-target/wasm32-unknown-unknown/wasm-release/.cargo-lock"; do
    [[ -e $lock ]] || continue
    if ! flock -n "$lock" true 2>/dev/null; then
      return 0
    fi
  done
  return 1
}

prune_wasm_cache() {
  local dry_run=$1 keep=10 dir entry count=0
  dir=$(print_wasm_cache_dir)
  [[ -n $dir && -d $dir ]] || return 0
  if [[ $dir != */planrs-wasm-cache ]]; then
    return 0
  fi
  while IFS= read -r entry; do
    [[ -n $entry && -d $entry ]] || continue
    count=$((count + 1))
    if ((count > keep)); then
      if ((dry_run)); then
        echo "worktree-target: [dry-run] would remove old WASM cache $entry" >&2
      else
        echo "worktree-target: removing old WASM cache $entry" >&2
        rm -rf -- "$entry"
      fi
    fi
  done < <(
    for d in "$dir"/*/; do
      [[ -d $d ]] || continue
      local stamp=$d
      [[ -f "$d/.complete" ]] && stamp="$d/.complete"
      printf '%s\t%s\n' "$(stat -c '%Y' "$stamp" 2>/dev/null || echo 0)" "${d%/}"
    done | sort -rn | cut -f2-
  )
}

prune_check_cache() {
  local dry_run=$1 days=14 dir file
  dir=$(print_check_cache_dir)
  [[ -n $dir && -d $dir ]] || return 0
  if [[ $dir != */planrs-check-cache ]]; then
    return 0
  fi
  while IFS= read -r file; do
    [[ -n $file ]] || continue
    if ((dry_run)); then
      echo "worktree-target: [dry-run] would remove old check cache $file" >&2
    else
      rm -f -- "$file"
    fi
  done < <(find "$dir" -type f -mtime +"$days" 2>/dev/null || true)
}

prune() {
  local dry_run=0
  while (($#)); do
    case $1 in
      --dry-run) dry_run=1 ;;
      *)
        echo "usage: scripts/worktree-target.sh --prune [--dry-run]" >&2
        exit 2
        ;;
    esac
    shift
  done

  local base
  base="$(default_target)/planrs-worktrees"
  if [[ $base != /*/planrs-worktrees ]]; then
    echo "worktree-target: refusing to prune $base" >&2
    return 1
  fi
  if [[ -d $base ]]; then
    local live entry name
    live=$(live_worktree_names)
    for entry in "$base"/*/; do
      [[ -d $entry ]] || continue
      name=$(basename "$entry")
      if ! grep -qxF "$name" <<<"$live"; then
        if target_is_locked "${entry%/}"; then
          echo "worktree-target: skipping locked $entry" >&2
          continue
        fi
        if ((dry_run)); then
          echo "worktree-target: [dry-run] would remove $entry (no live worktree named $name)" >&2
        else
          echo "worktree-target: removing $entry (no live worktree named $name)" >&2
          rm -rf -- "$entry"
        fi
      fi
    done
  fi
  prune_wasm_cache "$dry_run"
  prune_check_cache "$dry_run"
}
gc_target_dir() {
  local dir=$1 days=$2 dry_run=$3
  [[ -d $dir ]] || return 0
  if target_is_locked "$dir"; then
    echo "worktree-target: skipping locked target dir $dir" >&2
    return 0
  fi
  local profile sub crate hash removed=0
  for profile in \
    "$dir/debug" \
    "$dir/release" \
    "$dir/wasm-release" \
    "$dir/wasm-dev" \
    "$dir/wasm32-unknown-unknown/debug" \
    "$dir/wasm32-unknown-unknown/release" \
    "$dir/wasm32-unknown-unknown/wasm-dev" \
    "$dir/wasm32-unknown-unknown/wasm-release" \
    "$dir/wasm-target/wasm32-unknown-unknown/debug" \
    "$dir/wasm-target/wasm32-unknown-unknown/wasm-dev" \
    "$dir/wasm-target/wasm32-unknown-unknown/wasm-release" \
    "$dir/wasm-clippy/wasm32-unknown-unknown/debug"; do
    [[ -d $profile ]] || continue
    if [[ -d "$profile/incremental" ]]; then
      for sub in "$profile/incremental"/*/; do
        [[ -d $sub ]] || continue
        if [[ -z $(find "$sub" -mtime -"$days" -print -quit 2>/dev/null) ]]; then
          if ((dry_run)); then
            echo "worktree-target: [dry-run] would remove stale incremental $sub" >&2
          else
            rm -rf -- "$sub"
          fi
          removed=$((removed + 1))
        fi
      done
    fi
    if [[ -d "$profile/build" ]]; then
      for crate in "$profile/build"/*/; do
        [[ -d $crate ]] || continue
        if [[ -d "$crate/out" || -f "$crate/invoked.timestamp" || -f "$crate/output" ]]; then
          if [[ -z $(find "$crate" -mtime -"$days" -print -quit 2>/dev/null) ]]; then
            if ((dry_run)); then
              echo "worktree-target: [dry-run] would remove stale build dir $crate" >&2
            else
              rm -rf -- "$crate"
            fi
            removed=$((removed + 1))
          fi
        else
          for hash in "$crate"*/; do
            [[ -d $hash ]] || continue
            if [[ -z $(find "$hash" -mtime -"$days" -print -quit 2>/dev/null) ]]; then
              if ((dry_run)); then
                echo "worktree-target: [dry-run] would remove stale build dir $hash" >&2
              else
                rm -rf -- "$hash"
              fi
              removed=$((removed + 1))
            fi
          done
        fi
      done
    fi
  done
  if ((removed > 0)); then
    if ((dry_run)); then
      echo "worktree-target: [dry-run] would remove $removed stale dir(s) in $dir" >&2
    else
      echo "worktree-target: removed $removed stale dir(s) in $dir" >&2
    fi
  fi
}

gc() {
  local days=7 dry_run=0
  while (($#)); do
    case $1 in
      --dry-run) dry_run=1 ;;
      [0-9]*)
        if [[ ! $1 =~ ^[0-9]+$ ]]; then
          echo "worktree-target: days must be a non-negative integer" >&2
          exit 2
        fi
        days=$1
        ;;
      *)
        echo "usage: scripts/worktree-target.sh --gc [DAYS] [--dry-run]" >&2
        exit 2
        ;;
    esac
    shift
  done

  if ((dry_run)); then
    prune --dry-run
  else
    prune
  fi

  local base entry
  base=$(default_target)
  [[ -n $base && -d $base ]] || return 0
  gc_target_dir "$base" "$days" "$dry_run"
  if [[ -d "$base/planrs-worktrees" ]]; then
    for entry in "$base/planrs-worktrees"/*/; do
      [[ -d $entry ]] || continue
      gc_target_dir "${entry%/}" "$days" "$dry_run"
    done
  fi
}

case "${1:-}" in
  --print) print_target ;;
  --sccache-dir) print_sccache_dir ;;
  --sccache-uds) print_sccache_uds ;;
  --wasm-cache-dir) print_wasm_cache_dir ;;
  --check-cache-dir) print_check_cache_dir ;;
  --prune)
    shift
    prune "$@"
    ;;
  --gc)
    shift
    gc "$@"
    ;;
  -h | --help)
    echo "usage: scripts/worktree-target.sh --print | --sccache-dir | --wasm-cache-dir | --check-cache-dir | --prune [--dry-run] | --gc [DAYS] [--dry-run]"
    ;;
  *)
    echo "usage: scripts/worktree-target.sh --print | --sccache-dir | --wasm-cache-dir | --check-cache-dir | --prune [--dry-run] | --gc [DAYS] [--dry-run]" >&2
    exit 2
    ;;
esac
