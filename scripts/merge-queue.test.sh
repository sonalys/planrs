#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/planrs-mq-test.XXXXXX")
trap 'rm -rf "$tmp"' EXIT

export HOME="$tmp/home"
export XDG_CONFIG_HOME="$tmp/xdg"
export GIT_CONFIG_GLOBAL=/dev/null
export GIT_CONFIG_SYSTEM=/dev/null
mkdir -p "$HOME" "$XDG_CONFIG_HOME"

fail=0
assert_eq() {
  local name=$1 got=$2 want=$3
  if [[ $got != "$want" ]]; then
    printf 'FAIL [%s]: got %q, want %q\n' "$name" "$got" "$want" >&2
    fail=1
  fi
}

assert_contains() {
  local name=$1 haystack=$2 needle=$3
  if [[ $haystack != *"$needle"* ]]; then
    printf 'FAIL [%s]: expected %q to contain %q\n' "$name" "$haystack" "$needle" >&2
    fail=1
  fi
}

template_wt="$tmp/template"
mkdir -p "$template_wt/scripts" "$template_wt/src/controller" "$template_wt/web/src"
cp "$repo_root/scripts/merge-queue.sh" \
  "$repo_root/scripts/check-cache.sh" \
  "$repo_root/scripts/worktree-target.sh" \
  "$repo_root/scripts/check-no-comments.py" \
  "$template_wt/scripts/"
chmod +x "$template_wt/scripts/"*.sh "$template_wt/scripts/check-no-comments.py"

printf '[workspace]\n' >"$template_wt/Cargo.toml"
printf 'lock\n' >"$template_wt/Cargo.lock"
printf 'pub fn lib() {}\n' >"$template_wt/src/lib.rs"
printf 'pub fn ctrl() {}\n' >"$template_wt/src/controller/mod.rs"
printf '{"name":"web"}\n' >"$template_wt/web/package.json"
printf 'lock\n' >"$template_wt/web/bun.lock"
printf 'export const v = 1\n' >"$template_wt/web/src/app.ts"

git -C "$template_wt" init -q -b main
git -C "$template_wt" config user.email "test@example.com"
git -C "$template_wt" config user.name "Test"
git -C "$template_wt" add .
git -C "$template_wt" commit -q -m "base"

export PLANRS_MERGE_QUEUE_POLL_SECS=0.02

run_scenario() {
  local name=$1
  local fn=$2
  local sdir="$tmp/s-$name"
  mkdir -p "$sdir"
  cp -a "$template_wt" "$sdir/repo"
  (
    fail=0
    export PLANRS_CHECK_CACHE_DIR="$sdir/check-cache"
    export TMPDIR="$sdir/tmp"
    mkdir -p "$TMPDIR"
    unset PLANRS_CHECK_LOCK_FILE PLANRS_CHECK_LOCK_TIMEOUT
    "$fn" "$sdir" "$sdir/repo"
    exit "$fail"
  ) >"$sdir/out.log" 2>&1 &
  scenario_pids+=("$!")
  scenario_names+=("$name")
  scenario_logs+=("$sdir/out.log")
}

scenario_disjoint() {
  local sdir=$1 main_wt=$2
  if bash "$main_wt/scripts/merge-queue.sh" land >/dev/null 2>&1; then
    echo "FAIL: land should refuse running in main checkout" >&2
    fail=1
  fi
  local wt_web="$sdir/wt-web"
  local wt_rust="$sdir/wt-rust"
  git -C "$main_wt" worktree add -q -b feat/web-change "$wt_web"
  git -C "$main_wt" worktree add -q -b feat/rust-change "$wt_rust"

  printf 'export const v = 2\n' >"$wt_web/web/src/app.ts"
  git -C "$wt_web" add web/src/app.ts
  git -C "$wt_web" commit -q -m "web change"

  printf 'pub fn ctrl() { let _ = 1; }\n' >"$wt_rust/src/controller/mod.rs"
  git -C "$wt_rust" add src/controller/mod.rs
  git -C "$wt_rust" commit -q -m "rust change"

  local run_log="$sdir/disjoint-runs.log"
  local active_dir="$sdir/disjoint-active"
  local metrics_lock="$sdir/disjoint-metrics.lock"
  local max_wt_file="$sdir/disjoint-max-wt"
  local stale_log="$sdir/disjoint-stale.log"
  mkdir -p "$active_dir"
  : >"$run_log"
  : >"$stale_log"
  printf '0\n' >"$max_wt_file"
  local runner="$sdir/runner.sh"
  cat >"$runner" <<EOF
#!/usr/bin/env bash
set -euo pipefail
wt_name=\$(basename "\$PWD")
check=\$1
(
  exec 8>>"$metrics_lock"
  flock 8
  : >"$active_dir/\${wt_name}.\${check}.\$\$"
  cur=\$(ls -1 "$active_dir" | cut -d. -f1 | sort -u | wc -l | tr -d ' ')
  prev=\$(cat "$max_wt_file")
  if ((cur > prev)); then
    printf '%s\n' "\$cur" >"$max_wt_file"
  fi
  if ! git merge-base --is-ancestor main HEAD; then
    printf '%s %s\n' "\$wt_name" "\$check" >>"$stale_log"
  fi
  printf '%s %s\n' "\$wt_name" "\$check" >>"$run_log"
)
if [[ \$check == "web-check" || \$check == "clippy" ]]; then
  sleep 0.08
fi
rm -f "$active_dir/\${wt_name}.\${check}.\$\$"
exit 0
EOF
  chmod +x "$runner"

  (cd "$wt_web" && PLANRS_CHECK_RUNNER="$runner" bash scripts/merge-queue.sh land >"$sdir/web.out" 2>&1) &
  local pid_web=$!
  (cd "$wt_rust" && PLANRS_CHECK_RUNNER="$runner" bash scripts/merge-queue.sh land >"$sdir/rust.out" 2>&1) &
  local pid_rust=$!

  wait "$pid_web"
  wait "$pid_rust"
  git -C "$main_wt" merge-base --is-ancestor feat/web-change main || { echo "FAIL: feat/web-change not merged" >&2; fail=1; }
  git -C "$main_wt" merge-base --is-ancestor feat/rust-change main || { echo "FAIL: feat/rust-change not merged" >&2; fail=1; }
  assert_eq "main has web change" "$(cat "$main_wt/web/src/app.ts")" "export const v = 2"
  assert_eq "main has rust change" "$(cat "$main_wt/src/controller/mod.rs")" "pub fn ctrl() { let _ = 1; }"
  local parent_count
  parent_count=$(git -C "$main_wt" rev-list --parents -n1 main | wc -w | tr -d ' ')
  assert_eq "main tip is --no-ff merge commit" "$parent_count" "3"
  assert_eq "disjoint lands never ran checks in parallel" "$(cat "$max_wt_file")" "1"
  assert_eq "disjoint checks never ran on stale branch" "$(wc -l <"$stale_log" | tr -d ' ')" "0"
  local rust_runs web_runs
  rust_runs=$(grep -c '^wt-rust ' "$run_log" || true)
  web_runs=$(grep -c '^wt-web ' "$run_log" || true)
  assert_eq "disjoint wt-rust ran checks only once" "$rust_runs" "5"
  assert_eq "disjoint wt-web ran checks only once" "$web_runs" "7"
}

scenario_three_parallel() {
  local sdir=$1 main_wt=$2
  local wt1="$sdir/wt-p1" wt2="$sdir/wt-p2" wt3="$sdir/wt-p3"
  git -C "$main_wt" worktree add -q -b feat/p1 "$wt1" main
  git -C "$main_wt" worktree add -q -b feat/p2 "$wt2" main
  git -C "$main_wt" worktree add -q -b feat/p3 "$wt3" main

  printf 'export const p1 = 1\n' >"$wt1/web/src/p1.ts"
  git -C "$wt1" add web/src/p1.ts
  git -C "$wt1" commit -q -m "add p1"

  printf 'export const p2 = 2\n' >"$wt2/web/src/p2.ts"
  git -C "$wt2" add web/src/p2.ts
  git -C "$wt2" commit -q -m "add p2"

  printf 'export const p3 = 3\n' >"$wt3/web/src/p3.ts"
  git -C "$wt3" add web/src/p3.ts
  git -C "$wt3" commit -q -m "add p3"

  local run_log="$sdir/p3-runs.log"
  local active_dir="$sdir/p3-active"
  local metrics_lock="$sdir/p3-metrics.lock"
  local max_wt_file="$sdir/p3-max-wt"
  local stale_log="$sdir/p3-stale.log"
  mkdir -p "$active_dir"
  : >"$run_log"
  : >"$stale_log"
  printf '0\n' >"$max_wt_file"
  local runner="$sdir/p3-runner.sh"
  cat >"$runner" <<EOF
#!/usr/bin/env bash
set -euo pipefail
wt_name=\$(basename "\$PWD")
check=\$1
(
  exec 8>>"$metrics_lock"
  flock 8
  : >"$active_dir/\${wt_name}.\${check}.\$\$"
  cur=\$(ls -1 "$active_dir" | cut -d. -f1 | sort -u | wc -l | tr -d ' ')
  prev=\$(cat "$max_wt_file")
  if ((cur > prev)); then
    printf '%s\n' "\$cur" >"$max_wt_file"
  fi
  if ! git merge-base --is-ancestor main HEAD; then
    printf '%s %s\n' "\$wt_name" "\$check" >>"$stale_log"
  fi
  printf '%s %s\n' "\$wt_name" "\$check" >>"$run_log"
)
if [[ \$check == "web-check" ]]; then
  sleep 0.06
fi
rm -f "$active_dir/\${wt_name}.\${check}.\$\$"
exit 0
EOF
  chmod +x "$runner"

  (cd "$wt1" && PLANRS_CHECK_RUNNER="$runner" bash scripts/merge-queue.sh land >"$sdir/p1.out" 2>&1) &
  local pid1=$!
  (cd "$wt2" && PLANRS_CHECK_RUNNER="$runner" bash scripts/merge-queue.sh land >"$sdir/p2.out" 2>&1) &
  local pid2=$!
  (cd "$wt3" && PLANRS_CHECK_RUNNER="$runner" bash scripts/merge-queue.sh land >"$sdir/p3.out" 2>&1) &
  local pid3=$!

  wait "$pid1"
  wait "$pid2"
  wait "$pid3"

  [[ -f "$main_wt/web/src/p1.ts" && -f "$main_wt/web/src/p2.ts" && -f "$main_wt/web/src/p3.ts" ]] || {
    echo "FAIL: all three parallel web files must exist on main" >&2
    fail=1
  }
  assert_eq "3 parallel lands never ran checks concurrently" "$(cat "$max_wt_file")" "1"
  assert_eq "3 parallel lands never checked stale branch" "$(wc -l <"$stale_log" | tr -d ' ')" "0"
  assert_eq "wt-p1 ran checks only once" "$(grep -c '^wt-p1 ' "$run_log" || true)" "7"
  assert_eq "wt-p2 ran checks only once" "$(grep -c '^wt-p2 ' "$run_log" || true)" "7"
  assert_eq "wt-p3 ran checks only once" "$(grep -c '^wt-p3 ' "$run_log" || true)" "7"
  local history="$main_wt/.git/planrs-merge-queue/history.log"
  assert_eq "history recorded 1 non-rebased land" "$(grep -c 'LANDED .*rebased=0' "$history" || true)" "1"
  assert_eq "history recorded 2 rebased lands" "$(grep -c 'LANDED .*rebased=1' "$history" || true)" "2"
}

scenario_overlap() {
  local sdir=$1 main_wt=$2
  local wt_w1="$sdir/wt-w1"
  local wt_w2="$sdir/wt-w2"
  git -C "$main_wt" worktree add -q -b feat/w1 "$wt_w1" main
  git -C "$main_wt" worktree add -q -b feat/w2 "$wt_w2" main

  printf 'export const w1 = 1\n' >"$wt_w1/web/src/w1.ts"
  git -C "$wt_w1" add web/src/w1.ts
  git -C "$wt_w1" commit -q -m "add w1"

  printf 'export const w2 = 2\n' >"$wt_w2/web/src/w2.ts"
  git -C "$wt_w2" add web/src/w2.ts
  git -C "$wt_w2" commit -q -m "add w2"

  local overlap_log="$sdir/overlap-runs.log"
  : >"$overlap_log"
  local overlap_runner="$sdir/overlap-runner.sh"
  cat >"$overlap_runner" <<EOF
#!/usr/bin/env bash
printf '%s %s\n' "\$(basename "\$PWD")" "\$1" >> "$overlap_log"
exit 0
EOF
  chmod +x "$overlap_runner"
  (cd "$wt_w2" && PLANRS_CHECK_RUNNER="$overlap_runner" bash scripts/check-cache.sh run --base main >/dev/null)
  (cd "$wt_w1" && PLANRS_CHECK_RUNNER="$overlap_runner" bash scripts/merge-queue.sh land >/dev/null)
  local w2_out w2_runs
  w2_out=$(cd "$wt_w2" && PLANRS_CHECK_RUNNER="$overlap_runner" bash scripts/merge-queue.sh land)
  assert_contains "overlapping branch rebases on main" "$w2_out" "rebasing 'feat/w2'"
  assert_contains "overlapping branch lands" "$w2_out" "landed 'feat/w2'"
  w2_runs=$(grep -c '^wt-w2 ' "$overlap_log" || true)
  assert_eq "overlapping wt-w2 re-verified combined web tree" "$w2_runs" "14"
  [[ -f "$main_wt/web/src/w1.ts" && -f "$main_wt/web/src/w2.ts" ]] || { echo "FAIL: both web files missing on main" >&2; fail=1; }
}

scenario_crash() {
  local sdir=$1 main_wt=$2
  local runner="$sdir/runner.sh"
  printf '#!/usr/bin/env bash\nexit 0\n' >"$runner"
  chmod +x "$runner"
  local q_entries="$main_wt/.git/planrs-merge-queue/entries"
  mkdir -p "$q_entries"
  cat >"$q_entries/0000000001-999999.entry" <<EOF
SEQ=1
PID=999999
START_TICKS=12345
BRANCH=feat/crashed
WORKTREE=/nonexistent
TARGET=main
STATE=verifying
ENQUEUED_AT=2026-12-08T00:00:00Z
UPDATED_AT=2026-12-08T00:00:00Z
EOF

  local wt_after_crash="$sdir/wt-after-crash"
  git -C "$main_wt" worktree add -q -b feat/after-crash "$wt_after_crash" main
  printf 'export const ok = true\n' >"$wt_after_crash/web/src/ok.ts"
  git -C "$wt_after_crash" add web/src/ok.ts
  git -C "$wt_after_crash" commit -q -m "after crash"

  local crash_out
  crash_out=$(cd "$wt_after_crash" && PLANRS_CHECK_RUNNER="$runner" bash scripts/merge-queue.sh land 2>&1)
  assert_contains "stale crashed waiter pruned" "$crash_out" "pruned stale entry for 'feat/crashed'"
  assert_contains "branch landed past dead waiter" "$crash_out" "landed 'feat/after-crash'"
}

scenario_conflict() {
  local sdir=$1 main_wt=$2
  local runner="$sdir/runner.sh"
  printf '#!/usr/bin/env bash\nexit 0\n' >"$runner"
  chmod +x "$runner"
  local wt_c1="$sdir/wt-c1"
  local wt_c2="$sdir/wt-c2"
  git -C "$main_wt" worktree add -q -b feat/c1 "$wt_c1" main
  git -C "$main_wt" worktree add -q -b feat/c2 "$wt_c2" main
  printf 'export const v = 100\n' >"$wt_c1/web/src/app.ts"
  git -C "$wt_c1" add web/src/app.ts
  git -C "$wt_c1" commit -q -m "c1"
  printf 'export const v = 200\n' >"$wt_c2/web/src/app.ts"
  git -C "$wt_c2" add web/src/app.ts
  git -C "$wt_c2" commit -q -m "c2"

  (cd "$wt_c1" && PLANRS_CHECK_RUNNER="$runner" bash scripts/merge-queue.sh land >/dev/null)
  if (cd "$wt_c2" && PLANRS_CHECK_RUNNER="$runner" bash scripts/merge-queue.sh land >/dev/null 2>&1); then
    echo "FAIL: conflicting branch should have failed" >&2
    fail=1
  fi
  [[ ! -d "$(git -C "$wt_c2" rev-parse --git-dir)/rebase-merge" ]] || { echo "FAIL: rebase-merge left behind" >&2; fail=1; }
  local status_out
  status_out=$(bash "$main_wt/scripts/merge-queue.sh" status)
  assert_contains "queue empty after conflict" "$status_out" "queue: empty"
  assert_contains "history logged conflict" "$status_out" "CONFLICT branch=feat/c2"
}

scenario_check_failure() {
  local sdir=$1 main_wt=$2
  local wt_bad="$sdir/wt-bad"
  local wt_good="$sdir/wt-good"
  git -C "$main_wt" worktree add -q -b feat/bad "$wt_bad" main
  git -C "$main_wt" worktree add -q -b feat/good "$wt_good" main
  printf 'export const bad = 1\n' >"$wt_bad/web/src/bad.ts"
  git -C "$wt_bad" add web/src/bad.ts
  git -C "$wt_bad" commit -q -m "bad"
  printf 'export const good = 1\n' >"$wt_good/web/src/good.ts"
  git -C "$wt_good" add web/src/good.ts
  git -C "$wt_good" commit -q -m "good"

  local bad_ready="$sdir/bad.ready"
  local bad_release="$sdir/bad.release"
  local runner="$sdir/fail-runner.sh"
  cat >"$runner" <<EOF
#!/usr/bin/env bash
if [[ \$(basename "\$PWD") == "wt-bad" && \$1 == "web-test" ]]; then
  : >"$bad_ready"
  for _ in \$(seq 1 250); do
    [[ -f "$bad_release" ]] && break
    sleep 0.02
  done
  exit 1
fi
exit 0
EOF
  chmod +x "$runner"

  local bad_rc=0
  (cd "$wt_bad" && PLANRS_CHECK_RUNNER="$runner" bash scripts/merge-queue.sh land >"$sdir/bad.out" 2>&1) &
  local pid_bad=$!
  for _ in $(seq 1 250); do
    [[ -f $bad_ready ]] && break
    sleep 0.02
  done
  (cd "$wt_good" && PLANRS_CHECK_RUNNER="$runner" bash scripts/merge-queue.sh land >"$sdir/good.out" 2>&1) &
  local pid_good=$!
  for _ in $(seq 1 250); do
    grep -q "waiting at position 2/2" "$sdir/good.out" 2>/dev/null && break
    kill -0 "$pid_good" 2>/dev/null || break
    sleep 0.02
  done
  : >"$bad_release"

  wait "$pid_bad" || bad_rc=$?
  wait "$pid_good"
  if ((bad_rc == 0)); then
    echo "FAIL: failing branch unexpectedly landed" >&2
    fail=1
  fi
  if git -C "$main_wt" merge-base --is-ancestor feat/bad main 2>/dev/null; then
    echo "FAIL: failed branch was merged onto main" >&2
    fail=1
  fi
  [[ -f "$main_wt/web/src/good.ts" ]] || { echo "FAIL: queued good branch did not land after failed head" >&2; fail=1; }
  local status_out
  status_out=$(bash "$main_wt/scripts/merge-queue.sh" status)
  assert_contains "queue empty after failed head" "$status_out" "queue: empty"
  assert_contains "history logged check failure" "$status_out" "FAILED branch=feat/bad"
}

scenario_standalone_lock_interop() {
  local sdir=$1 main_wt=$2
  local wt_check="$sdir/wt-check"
  local wt_land="$sdir/wt-land"
  git -C "$main_wt" worktree add -q -b feat/check "$wt_check" main
  git -C "$main_wt" worktree add -q -b feat/land "$wt_land" main
  printf 'pub fn c() {}\n' >"$wt_check/src/c.rs"
  git -C "$wt_check" add src/c.rs
  git -C "$wt_check" commit -q -m "check"
  printf 'export const land = 1\n' >"$wt_land/web/src/land.ts"
  git -C "$wt_land" add web/src/land.ts
  git -C "$wt_land" commit -q -m "land"

  local active_dir="$sdir/interop-active"
  local metrics_lock="$sdir/interop-metrics.lock"
  local max_wt_file="$sdir/interop-max-wt"
  local check_ready="$sdir/interop-check.ready"
  local check_release="$sdir/interop-check.release"
  mkdir -p "$active_dir"
  printf '0\n' >"$max_wt_file"
  local runner="$sdir/interop-runner.sh"
  cat >"$runner" <<EOF
#!/usr/bin/env bash
set -euo pipefail
wt_name=\$(basename "\$PWD")
check=\$1
(
  exec 8>>"$metrics_lock"
  flock 8
  : >"$active_dir/\${wt_name}.\${check}.\$\$"
  cur=\$(ls -1 "$active_dir" | cut -d. -f1 | sort -u | wc -l | tr -d ' ')
  prev=\$(cat "$max_wt_file")
  if ((cur > prev)); then
    printf '%s\n' "\$cur" >"$max_wt_file"
  fi
)
if [[ \$wt_name == "wt-check" ]]; then
  : >"$check_ready"
  for _ in \$(seq 1 250); do
    [[ -f "$check_release" ]] && break
    sleep 0.02
  done
fi
rm -f "$active_dir/\${wt_name}.\${check}.\$\$"
exit 0
EOF
  chmod +x "$runner"

  (cd "$wt_check" && PLANRS_CHECK_RUNNER="$runner" bash scripts/check-cache.sh run --checks fmt-check >"$sdir/check.out" 2>&1) &
  local pid_check=$!
  for _ in $(seq 1 250); do
    [[ -f $check_ready ]] && break
    sleep 0.02
  done
  (cd "$wt_land" && PLANRS_CHECK_RUNNER="$runner" bash scripts/merge-queue.sh land >"$sdir/land.out" 2>&1) &
  local pid_land=$!
  for _ in $(seq 1 250); do
    grep -q "waiting for check lock" "$sdir/land.out" 2>/dev/null && break
    kill -0 "$pid_land" 2>/dev/null || break
    sleep 0.02
  done
  : >"$check_release"
  wait "$pid_check"
  wait "$pid_land"

  assert_eq "standalone check and merge-land never ran concurrently" "$(cat "$max_wt_file")" "1"
  assert_contains "merge-land waited on standalone check lock" "$(cat "$sdir/land.out")" "waiting for check lock"
  [[ -f "$main_wt/web/src/land.ts" ]] || { echo "FAIL: feat/land did not land after standalone check" >&2; fail=1; }
}

scenario_fifo() {
  local sdir=$1 main_wt=$2
  local fifo_runs="$sdir/fifo-runs.log"
  : >"$fifo_runs"
  local runner="$sdir/runner.sh"
  cat >"$runner" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$1" >>"$fifo_runs"
exit 0
EOF
  chmod +x "$runner"
  local q_entries="$main_wt/.git/planrs-merge-queue/entries"
  mkdir -p "$q_entries"
  local wt_fifo="$sdir/wt-fifo"
  git -C "$main_wt" worktree add -q -b feat/fifo "$wt_fifo" main
  printf 'export const fifo = 1\n' >"$wt_fifo/web/src/fifo.ts"
  git -C "$wt_fifo" add web/src/fifo.ts
  git -C "$wt_fifo" commit -q -m "fifo"
  sleep 30 &
  local holder_pid=$!
  local _stat_line
  read -r _stat_line <"/proc/$holder_pid/stat"
  local -a _stat_fields=()
  read -ra _stat_fields <<<"${_stat_line##*)}"
  local holder_ticks="${_stat_fields[19]}"
  cat >"$q_entries/0000000000-${holder_pid}.entry" <<EOF
SEQ=0
PID=$holder_pid
START_TICKS=$holder_ticks
BRANCH=feat/in-flight
WORKTREE=/tmp/fake
TARGET=main
STATE=verifying
ENQUEUED_AT=2026-12-08T00:00:00Z
UPDATED_AT=2026-12-08T00:00:00Z
EOF

  local fifo_log="$sdir/fifo.log"
  : >"$fifo_log"
  (cd "$wt_fifo" && PLANRS_CHECK_RUNNER="$runner" bash scripts/merge-queue.sh land >"$fifo_log" 2>&1) &
  local fifo_pid=$!
  for _ in $(seq 1 200); do
    if grep -q "waiting at position 2/2 (head: feat/in-flight \[verifying\])" "$fifo_log" 2>/dev/null; then
      break
    fi
    kill -0 "$fifo_pid" 2>/dev/null || break
    sleep 0.02
  done
  assert_eq "queued waiter ran zero checks before acquiring head" "$(wc -l <"$fifo_runs" | tr -d ' ')" "0"
  kill "$holder_pid" 2>/dev/null || true
  wait "$holder_pid" 2>/dev/null || true
  wait "$fifo_pid"
  local fifo_out
  fifo_out=$(cat "$fifo_log")
  assert_contains "fifo waiter observed head" "$fifo_out" "waiting at position 2/2 (head: feat/in-flight [verifying])"
  assert_contains "fifo waiter landed after holder exited" "$fifo_out" "landed 'feat/fifo'"
  assert_eq "fifo waiter ran checks once after acquiring head" "$(wc -l <"$fifo_runs" | tr -d ' ')" "7"
}

scenario_develop_default() {
  local sdir=$1 main_wt=$2
  local runner="$sdir/dev-runner.sh"
  printf '#!/usr/bin/env bash\nexit 0\n' >"$runner"
  chmod +x "$runner"

  local main_before
  main_before=$(git -C "$main_wt" rev-parse main)
  git -C "$main_wt" checkout -q -b develop
  printf 'pub fn dev_base() {}\n' >>"$main_wt/src/lib.rs"
  git -C "$main_wt" add src/lib.rs
  git -C "$main_wt" commit -q -m "develop base"

  local wt_dev="$sdir/wt-dev"
  git -C "$main_wt" worktree add -q -b feat/dev-change "$wt_dev" develop
  printf 'export const devChange = 1\n' >"$wt_dev/web/src/dev.ts"
  git -C "$wt_dev" add web/src/dev.ts
  git -C "$wt_dev" commit -q -m "dev web change"

  local dev_out
  dev_out=$(cd "$wt_dev" && PLANRS_CHECK_RUNNER="$runner" bash scripts/merge-queue.sh land)
  assert_contains "default target lands onto develop when develop exists" "$dev_out" "landed 'feat/dev-change' onto 'develop'"
  git -C "$main_wt" merge-base --is-ancestor feat/dev-change develop || {
    echo "FAIL: feat/dev-change not merged onto develop" >&2
    fail=1
  }
  assert_eq "main unchanged when landing onto develop" "$(git -C "$main_wt" rev-parse main)" "$main_before"
  [[ -f "$main_wt/web/src/dev.ts" ]] || {
    echo "FAIL: develop checkout missing landed file" >&2
    fail=1
  }

  git -C "$main_wt" checkout -q main
  local wt_wrong="$sdir/wt-wrong"
  git -C "$main_wt" worktree add -q -b feat/wrong-target "$wt_wrong" develop
  printf 'export const wrong = 1\n' >"$wt_wrong/web/src/wrong.ts"
  git -C "$wt_wrong" add web/src/wrong.ts
  git -C "$wt_wrong" commit -q -m "wrong target change"

  local wrong_out=""
  if wrong_out=$(cd "$wt_wrong" && PLANRS_CHECK_RUNNER="$runner" bash scripts/merge-queue.sh land 2>&1); then
    echo "FAIL: default land should refuse when main checkout is on main instead of develop" >&2
    fail=1
  fi
  assert_contains "default land reports expected develop checkout" "$wrong_out" "expected 'develop'"

  local wt_hotfix="$sdir/wt-hotfix"
  git -C "$main_wt" worktree add -q -b feat/hotfix "$wt_hotfix" main
  printf 'export const hotfix = 1\n' >"$wt_hotfix/web/src/hotfix.ts"
  git -C "$wt_hotfix" add web/src/hotfix.ts
  git -C "$wt_hotfix" commit -q -m "hotfix"

  local hotfix_out
  hotfix_out=$(cd "$wt_hotfix" && PLANRS_CHECK_RUNNER="$runner" bash scripts/merge-queue.sh land --target main)
  assert_contains "explicit --target main still lands onto main" "$hotfix_out" "landed 'feat/hotfix' onto 'main'"
  [[ -f "$main_wt/web/src/hotfix.ts" ]] || {
    echo "FAIL: main checkout missing hotfix file" >&2
    fail=1
  }
}

declare -a scenario_pids=() scenario_names=() scenario_logs=()
run_scenario disjoint scenario_disjoint
run_scenario three_parallel scenario_three_parallel
run_scenario overlap scenario_overlap
run_scenario crash scenario_crash
run_scenario conflict scenario_conflict
run_scenario check_failure scenario_check_failure
run_scenario standalone_lock_interop scenario_standalone_lock_interop
run_scenario fifo scenario_fifo
run_scenario develop_default scenario_develop_default

for i in "${!scenario_pids[@]}"; do
  if ! wait "${scenario_pids[$i]}"; then
    cat "${scenario_logs[$i]}" >&2
    fail=1
  fi
done

if ((fail)); then
  exit 1
fi
echo "merge-queue.test.sh: ok"
