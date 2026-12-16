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
  : >"$run_log"
  local runner="$sdir/runner.sh"
  cat >"$runner" <<EOF
#!/usr/bin/env bash
printf '%s %s\n' "\$(basename "\$PWD")" "\$1" >> "$run_log"
if [[ "\$(basename "\$PWD")" == "wt-web" && "\$1" == "web-check" ]]; then
  for _ in \$(seq 1 250); do
    git -C "$main_wt" merge-base --is-ancestor feat/rust-change main 2>/dev/null && break
    sleep 0.02
  done
fi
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
  local rust_runs web_only_runs
  rust_runs=$(grep -c '^wt-rust ' "$run_log" || true)
  web_only_runs=$(grep -c '^wt-web web-' "$run_log" || true)
  assert_eq "disjoint wt-rust ran checks only once" "$rust_runs" "5"
  assert_eq "disjoint wt-web ran web checks only once" "$web_only_runs" "6"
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
}

scenario_fifo() {
  local sdir=$1 main_wt=$2
  local runner="$sdir/runner.sh"
  printf '#!/usr/bin/env bash\nexit 0\n' >"$runner"
  chmod +x "$runner"
  local q_entries="$main_wt/.git/planrs-merge-queue/entries"
  mkdir -p "$q_entries"
  local wt_fifo="$sdir/wt-fifo"
  git -C "$main_wt" worktree add -q -b feat/fifo "$wt_fifo" main
  printf 'export const fifo = 1\n' >"$wt_fifo/web/src/fifo.ts"
  git -C "$wt_fifo" add web/src/fifo.ts
  git -C "$wt_fifo" commit -q -m "fifo"
  (cd "$wt_fifo" && PLANRS_CHECK_RUNNER="$runner" bash scripts/check-cache.sh run --base main >/dev/null)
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
  kill "$holder_pid" 2>/dev/null || true
  wait "$holder_pid" 2>/dev/null || true
  wait "$fifo_pid"
  local fifo_out
  fifo_out=$(cat "$fifo_log")
  assert_contains "fifo waiter observed head" "$fifo_out" "waiting at position 2/2 (head: feat/in-flight [verifying])"
  assert_contains "fifo waiter landed after holder exited" "$fifo_out" "landed 'feat/fifo'"
}

declare -a scenario_pids=() scenario_names=() scenario_logs=()
run_scenario disjoint scenario_disjoint
run_scenario overlap scenario_overlap
run_scenario crash scenario_crash
run_scenario conflict scenario_conflict
run_scenario fifo scenario_fifo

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
