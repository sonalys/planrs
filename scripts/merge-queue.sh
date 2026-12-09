#!/usr/bin/env bash
# Local FIFO merge queue for parallel agent worktrees (DR-0080).
#
# Serializes branch landings onto `main` across all worktrees sharing a git
# repository, paired with the content-addressed affected-check runner
# (scripts/check-cache.sh):
#
# 1. Pre-flight runs OUTSIDE the queue: rebases onto the current target branch
#    and runs affected checks to warm the per-check content cache and fail fast
#    without blocking other worktrees.
# 2. Enqueues a FIFO ticket under <git-common-dir>/planrs-merge-queue/ and
#    waits for queue head (automatically pruning dead/crashed waiters via
#    /proc/<pid>/stat start-time checks).
# 3. At the queue head: if the target branch moved while waiting, rebases once
#    and runs only affected checks (hitting cache immediately for checks whose
#    relevant directories/files were not touched by intervening merges), then
#    merges --no-ff into the main checkout atomically before releasing the queue.
#
# Usage:
#   scripts/merge-queue.sh land [--target BRANCH] [--ff-only] [--all-checks]
#                               [--no-cache] [--timeout SECS] [--dry-run]
#                               [--prune]
#   scripts/merge-queue.sh status
#   scripts/merge-queue.sh clear-stale

set -euo pipefail
shopt -s nullglob

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
# Note: when invoked from a linked worktree via `bash scripts/merge-queue.sh`,
# BASH_SOURCE[0] resolves inside that worktree, so `$root` is the worktree root.
cd "$root"

usage() {
  sed -n '2,25p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

git_common_dir() {
  local common
  common=$(git rev-parse --git-common-dir 2>/dev/null) || return 1
  (cd "$common" && pwd)
}

git_abs_dir() {
  git rev-parse --absolute-git-dir 2>/dev/null
}

queue_base_dir() {
  if [[ -n ${PLANRS_MERGE_QUEUE_DIR:-} ]]; then
    printf '%s\n' "$PLANRS_MERGE_QUEUE_DIR"
    return 0
  fi
  local common
  common=$(git_common_dir)
  printf '%s/planrs-merge-queue\n' "$common"
}

# Process start time in clock ticks since boot; rejects zombies and recycled PIDs.
proc_start_ticks() {
  local pid=${1:-} line
  local -a fields
  [[ $pid =~ ^[0-9]+$ ]] || return 1
  { read -r line <"/proc/$pid/stat"; } 2>/dev/null || return 1
  read -ra fields <<<"${line##*)}"
  [[ ${fields[0]:-} != Z ]] || return 1
  printf '%s\n' "${fields[19]}"
}

entry_is_alive() {
  local pid=${1:-} expected_start=${2:-} actual
  [[ $pid =~ ^[0-9]+$ && -d /proc/$pid ]] || return 1
  actual=$(proc_start_ticks "$pid" || true)
  [[ -n $actual && $actual == "$expected_start" ]]
}

read_entry_field() {
  local file=$1 key=$2
  sed -n "s/^${key}=//p" "$file" 2>/dev/null | head -n1
}

init_queue_dirs() {
  qdir=$(queue_base_dir)
  entries_dir="$qdir/entries"
  lock_file="$qdir/queue.lock"
  seq_file="$qdir/next_seq"
  history_file="$qdir/history.log"
  mkdir -p "$entries_dir"
}

with_queue_lock() {
  local fd
  exec {fd}>"$lock_file"
  flock "$fd"
  "$@"
  local rc=$?
  flock -u "$fd"
  exec {fd}>&-
  return "$rc"
}

# Must be called under queue lock.
prune_dead_entries_locked() {
  local f pid start branch
  for f in "$entries_dir"/*.entry; do
    [[ -f $f ]] || continue
    pid=$(read_entry_field "$f" PID)
    start=$(read_entry_field "$f" START_TICKS)
    if ! entry_is_alive "$pid" "$start"; then
      branch=$(read_entry_field "$f" BRANCH)
      echo "merge-queue: pruned stale entry for '$branch' (pid $pid)" >&2
      rm -f "$f"
    fi
  done
}

append_history_locked() {
  local msg=$1
  printf '%s %s\n' "$(date -Is)" "$msg" >>"$history_file"
}

# Globals for active waiter cleanup.
my_entry=''
my_seq=''
my_branch=''
my_target=''
my_start=''
rebasing_now=0

write_my_entry_locked() {
  local state=$1 now tmp
  now=$(date -Is)
  tmp="$my_entry.tmp.$$"
  cat >"$tmp" <<EOF
SEQ=$my_seq
PID=$$
START_TICKS=$my_start
BRANCH=$my_branch
WORKTREE=$root
TARGET=$my_target
STATE=$state
ENQUEUED_AT=$enqueued_at
UPDATED_AT=$now
EOF
  mv -f "$tmp" "$my_entry"
}

enqueue_locked() {
  prune_dead_entries_locked
  local seq=1
  if [[ -f $seq_file ]]; then
    seq=$(cat "$seq_file" 2>/dev/null || echo 1)
    [[ $seq =~ ^[0-9]+$ ]] || seq=1
  fi
  printf '%s\n' "$((seq + 1))" >"$seq_file.tmp.$$"
  mv -f "$seq_file.tmp.$$" "$seq_file"
  my_seq=$seq
  enqueued_at=$(date -Is)
  my_entry=$(printf '%s/%010d-%d.entry' "$entries_dir" "$my_seq" "$$")
  write_my_entry_locked waiting
}

set_state() {
  local state=$1
  [[ -n $my_entry && -f $my_entry ]] || return 0
  with_queue_lock write_my_entry_locked "$state"
}

dequeue_locked() {
  [[ -n $my_entry ]] && rm -f "$my_entry"
}

cleanup_waiter() {
  local rc=$?
  trap - EXIT INT TERM HUP
  if ((rebasing_now)); then
    git rebase --abort >/dev/null 2>&1 || true
    rebasing_now=0
  fi
  if [[ -n $my_entry && -e $my_entry ]]; then
    with_queue_lock dequeue_locked 2>/dev/null || rm -f "$my_entry"
  fi
  exit "$rc"
}

# Inspect queue position under lock; sets q_is_head, q_pos, q_total, q_head_desc.
check_position_locked() {
  prune_dead_entries_locked
  q_is_head=0
  q_pos=0
  q_total=0
  q_head_desc=''
  local f first='' idx=0
  for f in "$entries_dir"/*.entry; do
    [[ -f $f ]] || continue
    idx=$((idx + 1))
    [[ -z $first ]] && first=$f
    if [[ $f == "$my_entry" ]]; then
      q_pos=$idx
    fi
  done
  q_total=$idx
  if [[ $first == "$my_entry" ]]; then
    q_is_head=1
    write_my_entry_locked head
  elif [[ -n $first ]]; then
    local hb hs
    hb=$(read_entry_field "$first" BRANCH)
    hs=$(read_entry_field "$first" STATE)
    q_head_desc="$hb [$hs]"
  fi
}

wait_for_head() {
  local timeout=$1 poll=${PLANRS_MERGE_QUEUE_POLL_SECS:-0.5}
  local deadline=$((SECONDS + timeout)) last_msg='' msg=''
  while :; do
    with_queue_lock check_position_locked
    if ((q_is_head)); then
      echo "merge-queue: acquired queue head for '$my_branch' (seq $my_seq)"
      return 0
    fi
    if ((q_pos == 0)); then
      echo "merge-queue: queue entry disappeared unexpectedly" >&2
      return 1
    fi
    msg="merge-queue: waiting at position $q_pos/$q_total (head: $q_head_desc)"
    if [[ $msg != "$last_msg" ]]; then
      echo "$msg"
      last_msg=$msg
    fi
    if ((SECONDS >= deadline)); then
      echo "merge-queue: timed out after ${timeout}s waiting for queue head" >&2
      return 1
    fi
    sleep "$poll"
  done
}

verify_main_checkout() {
  local main_root=$1 target=$2 main_branch main_dirty
  main_branch=$(git -C "$main_root" symbolic-ref --quiet --short HEAD 2>/dev/null || true)
  if [[ $main_branch != "$target" ]]; then
    echo "merge-queue: main checkout ($main_root) is on '${main_branch:-detached}', expected '$target'" >&2
    return 1
  fi
  main_dirty=$(git -C "$main_root" status --porcelain)
  if [[ -n $main_dirty ]]; then
    echo "merge-queue: main checkout ($main_root) has uncommitted changes; aborting" >&2
    return 1
  fi
}

run_rebase() {
  local target=$1
  rebasing_now=1
  if ! git rebase "$target"; then
    git rebase --abort >/dev/null 2>&1 || true
    rebasing_now=0
    return 1
  fi
  rebasing_now=0
  return 0
}

cmd_land() {
  local target=main ff_only=0 all_checks=0 no_cache=0 dry_run=0 do_prune=0 timeout=1800
  while (($#)); do
    case $1 in
      --target)
        target=${2:?--target needs a branch name}
        shift
        ;;
      --ff-only) ff_only=1 ;;
      --all-checks) all_checks=1 ;;
      --no-cache) no_cache=1 ;;
      --dry-run) dry_run=1 ;;
      --prune) do_prune=1 ;;
      --timeout)
        timeout=${2:?--timeout needs seconds}
        shift
        ;;
      -h | --help)
        usage
        return 0
        ;;
      *)
        echo "merge-queue: unknown option $1" >&2
        return 2
        ;;
    esac
    shift
  done

  local git_dir common_dir main_root
  git_dir=$(git_abs_dir)
  common_dir=$(git_common_dir)
  if [[ $git_dir == "$common_dir" ]]; then
    echo "merge-queue: run 'land' from a linked worktree, never from the main checkout" >&2
    return 1
  fi
  main_root=$(dirname "$common_dir")

  my_branch=$(git symbolic-ref --quiet --short HEAD 2>/dev/null || true)
  if [[ -z $my_branch ]]; then
    echo "merge-queue: detached HEAD; check out a named branch first" >&2
    return 1
  fi
  if [[ $my_branch == "$target" ]]; then
    echo "merge-queue: current branch is already '$target'" >&2
    return 1
  fi
  if [[ -n $(git status --porcelain) ]]; then
    echo "merge-queue: worktree has uncommitted changes; commit or stash first" >&2
    return 1
  fi
  if ! git rev-parse --verify --quiet "$target^{commit}" >/dev/null 2>&1; then
    echo "merge-queue: target branch '$target' does not exist" >&2
    return 1
  fi
  local ahead
  ahead=$(git rev-list --count "$target..HEAD")
  if ((ahead == 0)); then
    echo "merge-queue: branch '$my_branch' has no commits ahead of '$target'" >&2
    return 1
  fi
  verify_main_checkout "$main_root" "$target"

  local check_args=(--base "$target")
  ((all_checks)) && check_args+=(--all)

  if ((dry_run)); then
    echo "merge-queue: [dry-run] branch=$my_branch target=$target main=$main_root commits=$ahead"
    bash "$root/scripts/check-cache.sh" run "${check_args[@]}" --dry-run \
      $( ((no_cache)) && printf '%s' --no-cache )
    return 0
  fi

  # --- Phase 1: Speculative pre-flight OUTSIDE the queue ---
  echo "merge-queue: pre-flight for '$my_branch' against '$target' (outside queue)"
  if ! git merge-base --is-ancestor "$target" HEAD; then
    echo "merge-queue: rebasing '$my_branch' onto '$target' before entering queue"
    if ! run_rebase "$target"; then
      echo "merge-queue: rebase onto '$target' had conflicts (aborted before entering queue); resolve manually and retry" >&2
      return 1
    fi
  fi

  local preflight_args=("${check_args[@]}")
  ((no_cache)) && preflight_args+=(--no-cache)
  bash "$root/scripts/check-cache.sh" run "${preflight_args[@]}"

  local preflight_head preflight_target
  preflight_head=$(git rev-parse HEAD)
  preflight_target=$(git rev-parse "$target")

  # --- Phase 2: Enqueue (FIFO) and wait for queue head ---
  init_queue_dirs
  my_target=$target
  my_start=$(proc_start_ticks $$)
  trap cleanup_waiter EXIT INT TERM HUP
  with_queue_lock enqueue_locked
  wait_for_head "$timeout"

  # --- Phase 3: Critical section at queue head ---
  verify_main_checkout "$main_root" "$target"

  local current_target rebased=0
  current_target=$(git rev-parse "$target")
  if ! git merge-base --is-ancestor "$target" HEAD; then
    set_state rebasing
    echo "merge-queue: '$target' moved while waiting; rebasing '$my_branch' onto latest '$target'"
    if ! run_rebase "$target"; then
      with_queue_lock append_history_locked "CONFLICT branch=$my_branch target=$target worktree=$root"
      echo "merge-queue: rebase onto latest '$target' conflicted (aborted, queue released); resolve conflicts and re-run" >&2
      return 1
    fi
    rebased=1
  fi

  local current_head
  current_head=$(git rev-parse HEAD)
  if [[ $current_head != "$preflight_head" || $current_target != "$preflight_target" ]]; then
    set_state verifying
    echo "merge-queue: verifying rebased '$my_branch' (unchanged checks hit cache)"
    # Use cache here even if --no-cache was passed to pre-flight: pre-flight
    # just freshly verified all unchanged inputs moments ago, and any input
    # altered by the new target commits has a new content hash and re-runs.
    bash "$root/scripts/check-cache.sh" run "${check_args[@]}"
  else
    echo "merge-queue: '$target' did not move since pre-flight; skipping duplicate check run"
  fi

  set_state merging
  if ! git -C "$main_root" merge-base --is-ancestor "$target" "$my_branch"; then
    echo "merge-queue: internal error: '$target' is not an ancestor of '$my_branch' before merge" >&2
    return 1
  fi
  if ((ff_only)); then
    git -C "$main_root" merge --ff-only "$my_branch"
  else
    git -C "$main_root" merge --no-ff --no-edit "$my_branch"
  fi
  if ! git -C "$main_root" diff --quiet "$my_branch" "$target"; then
    echo "merge-queue: warning: merged tree differs from '$my_branch'" >&2
    return 1
  fi

  local merged_sha
  merged_sha=$(git -C "$main_root" rev-parse --short "$target")
  with_queue_lock append_history_locked "LANDED branch=$my_branch target=$target sha=$merged_sha rebased=$rebased worktree=$root"
  with_queue_lock dequeue_locked
  my_entry=''

  echo "merge-queue: landed '$my_branch' onto '$target' ($merged_sha, rebased=$rebased)"

  if ((do_prune)); then
    bash "$main_root/scripts/worktree-target.sh" --prune
  fi
}

print_status_body() {
  local entries=("$entries_dir"/*.entry)
  echo "queue_dir: $qdir"
  if ((${#entries[@]} == 0)); then
    echo "queue: empty"
  else
    echo "queue (${#entries[@]} active):"
    local f seq pid branch state wt since
    for f in "${entries[@]}"; do
      seq=$(read_entry_field "$f" SEQ)
      pid=$(read_entry_field "$f" PID)
      branch=$(read_entry_field "$f" BRANCH)
      state=$(read_entry_field "$f" STATE)
      wt=$(read_entry_field "$f" WORKTREE)
      since=$(read_entry_field "$f" ENQUEUED_AT)
      printf '  #%s %-10s %-32s pid=%-7s since=%s (%s)\n' \
        "$seq" "[$state]" "$branch" "$pid" "$since" "$wt"
    done
  fi
  if [[ -f $history_file ]]; then
    echo "recent history:"
    tail -n 10 "$history_file" | sed 's/^/  /'
  fi
}

print_status_locked() {
  prune_dead_entries_locked
  print_status_body
}

cmd_status() {
  qdir=$(queue_base_dir)
  entries_dir="$qdir/entries"
  lock_file="$qdir/queue.lock"
  seq_file="$qdir/next_seq"
  history_file="$qdir/history.log"
  if [[ -w $qdir || (! -e $qdir && -w $(dirname "$qdir")) ]]; then
    mkdir -p "$entries_dir"
    with_queue_lock print_status_locked
  elif [[ -d $qdir ]]; then
    print_status_body
  else
    echo "queue_dir: $qdir"
    echo "queue: empty"
  fi
}

cmd_clear_stale() {
  init_queue_dirs
  with_queue_lock prune_dead_entries_locked
  echo "merge-queue: stale entries pruned"
}

case "${1:-}" in
  land)
    shift
    cmd_land "$@"
    ;;
  status)
    cmd_status
    ;;
  clear-stale)
    cmd_clear_stale
    ;;
  -h | --help | '')
    usage
    ;;
  *)
    echo "merge-queue: unknown command '$1'" >&2
    usage >&2
    exit 2
    ;;
esac
