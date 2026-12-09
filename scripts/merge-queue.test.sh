#!/usr/bin/env bash
# Hermetic tests for scripts/merge-queue.sh:
# - refuses running in main checkout or dirty worktree;
# - FIFO serialization across two concurrent worktrees;
# - disjoint changes (web vs server Rust) hit 100% check cache after rebase;
# - overlapping changes re-run only overlapping affected checks once at head;
# - rebase conflicts abort cleanly and release the queue immediately;
# - dead/crashed waiter entries are automatically pruned (no deadlock) (DR-0080).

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

main_wt="$tmp/repo"
cache_dir="$tmp/check-cache"
mkdir -p "$main_wt/scripts" "$main_wt/src/controller" "$main_wt/web/src"
cp "$repo_root/scripts/merge-queue.sh" \
  "$repo_root/scripts/check-cache.sh" \
  "$repo_root/scripts/worktree-target.sh" \
  "$main_wt/scripts/"
chmod +x "$main_wt/scripts/"*.sh

printf '[workspace]\n' >"$main_wt/Cargo.toml"
printf 'lock\n' >"$main_wt/Cargo.lock"
printf 'pub fn lib() {}\n' >"$main_wt/src/lib.rs"
printf 'pub fn ctrl() {}\n' >"$main_wt/src/controller/mod.rs"
printf '{"name":"web"}\n' >"$main_wt/web/package.json"
printf 'lock\n' >"$main_wt/web/bun.lock"
printf 'export const v = 1\n' >"$main_wt/web/src/app.ts"

git -C "$main_wt" init -q -b main
git -C "$main_wt" config user.email "test@example.com"
git -C "$main_wt" config user.name "Test"
git -C "$main_wt" add .
git -C "$main_wt" commit -q -m "base"

export PLANRS_CHECK_CACHE_DIR="$cache_dir"
export PLANRS_MERGE_QUEUE_POLL_SECS=0.05

# 1. Refuses running `land` from main checkout.
if bash "$main_wt/scripts/merge-queue.sh" land >/dev/null 2>&1; then
  echo "FAIL: land should refuse running in main checkout" >&2
  fail=1
fi

# 2. Concurrent disjoint branches: wt_web (web/) and wt_rust (src/controller/).
#    When wt_web lands first, wt_rust rebases cleanly onto main and MUST get
#    100% check-cache HITs (zero Rust re-runs after rebase!).
wt_web="$tmp/wt-web"
wt_rust="$tmp/wt-rust"
git -C "$main_wt" worktree add -q -b feat/web-change "$wt_web"
git -C "$main_wt" worktree add -q -b feat/rust-change "$wt_rust"

printf 'export const v = 2\n' >"$wt_web/web/src/app.ts"
git -C "$wt_web" add web/src/app.ts
git -C "$wt_web" commit -q -m "web change"

printf 'pub fn ctrl() { let _ = 1; }\n' >"$wt_rust/src/controller/mod.rs"
git -C "$wt_rust" add src/controller/mod.rs
git -C "$wt_rust" commit -q -m "rust change"

run_log="$tmp/disjoint-runs.log"
: >"$run_log"
runner="$tmp/runner.sh"
cat >"$runner" <<EOF
#!/usr/bin/env bash
printf '%s %s\n' "\$(basename "\$PWD")" "\$1" >> "$run_log"
# Slow down wt-web's first check slightly so wt-rust overlaps in flight.
if [[ "\$(basename "\$PWD")" == "wt-web" && "\$1" == "web-check" ]]; then
  sleep 0.2
fi
exit 0
EOF
chmod +x "$runner"

(cd "$wt_web" && PLANRS_CHECK_RUNNER="$runner" bash scripts/merge-queue.sh land >"$tmp/web.out" 2>&1) &
pid_web=$!
(cd "$wt_rust" && PLANRS_CHECK_RUNNER="$runner" bash scripts/merge-queue.sh land >"$tmp/rust.out" 2>&1) &
pid_rust=$!

wait "$pid_web"
wait "$pid_rust"

# Both branches must be merged into main.
git -C "$main_wt" merge-base --is-ancestor feat/web-change main || { echo "FAIL: feat/web-change not merged" >&2; fail=1; }
git -C "$main_wt" merge-base --is-ancestor feat/rust-change main || { echo "FAIL: feat/rust-change not merged" >&2; fail=1; }
assert_eq "main has web change" "$(cat "$main_wt/web/src/app.ts")" "export const v = 2"
assert_eq "main has rust change" "$(cat "$main_wt/src/controller/mod.rs")" "pub fn ctrl() { let _ = 1; }"

# Crucially: wt-rust ran its 4 Rust checks ONCE (pre-flight) and hit cache after rebase!
rust_runs=$(grep -c '^wt-rust ' "$run_log" || true)
web_runs=$(grep -c '^wt-web ' "$run_log" || true)
assert_eq "disjoint wt-rust ran checks only once" "$rust_runs" "4"
assert_eq "disjoint wt-web ran checks only once" "$web_runs" "6"

# 3. Overlapping branches (both touch web/src/, non-conflicting files):
#    second branch must rebase AND re-run web checks once on the combined tree.
wt_w1="$tmp/wt-w1"
wt_w2="$tmp/wt-w2"
git -C "$main_wt" worktree add -q -b feat/w1 "$wt_w1" main
git -C "$main_wt" worktree add -q -b feat/w2 "$wt_w2" main

printf 'export const w1 = 1\n' >"$wt_w1/web/src/w1.ts"
git -C "$wt_w1" add web/src/w1.ts
git -C "$wt_w1" commit -q -m "add w1"

printf 'export const w2 = 2\n' >"$wt_w2/web/src/w2.ts"
git -C "$wt_w2" add web/src/w2.ts
git -C "$wt_w2" commit -q -m "add w2"

overlap_log="$tmp/overlap-runs.log"
: >"$overlap_log"
overlap_runner="$tmp/overlap-runner.sh"
cat >"$overlap_runner" <<EOF
#!/usr/bin/env bash
printf '%s %s\n' "\$(basename "\$PWD")" "\$1" >> "$overlap_log"
exit 0
EOF
chmod +x "$overlap_runner"

# Pre-warm w2 outside queue first, then land w1, then land w2.
(cd "$wt_w2" && PLANRS_CHECK_RUNNER="$overlap_runner" bash scripts/check-cache.sh run --base main >/dev/null)
(cd "$wt_w1" && PLANRS_CHECK_RUNNER="$overlap_runner" bash scripts/merge-queue.sh land >/dev/null)
w2_out=$(cd "$wt_w2" && PLANRS_CHECK_RUNNER="$overlap_runner" bash scripts/merge-queue.sh land)
assert_contains "overlapping branch rebases on main" "$w2_out" "rebasing 'feat/w2'"
assert_contains "overlapping branch lands" "$w2_out" "landed 'feat/w2'"
# w2 ran 6 checks before w1 landed, then 6 checks after rebasing onto w1 = 12.
w2_runs=$(grep -c '^wt-w2 ' "$overlap_log" || true)
assert_eq "overlapping wt-w2 re-verified combined web tree" "$w2_runs" "12"
[[ -f "$main_wt/web/src/w1.ts" && -f "$main_wt/web/src/w2.ts" ]] || { echo "FAIL: both web files missing on main" >&2; fail=1; }

# 4. Dead/crashed waiter entry is automatically pruned and never blocks landing.
q_entries="$main_wt/.git/planrs-merge-queue/entries"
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

wt_after_crash="$tmp/wt-after-crash"
git -C "$main_wt" worktree add -q -b feat/after-crash "$wt_after_crash" main
printf 'export const ok = true\n' >"$wt_after_crash/web/src/ok.ts"
git -C "$wt_after_crash" add web/src/ok.ts
git -C "$wt_after_crash" commit -q -m "after crash"

crash_out=$(cd "$wt_after_crash" && PLANRS_CHECK_RUNNER="$overlap_runner" bash scripts/merge-queue.sh land 2>&1)
assert_contains "stale crashed waiter pruned" "$crash_out" "pruned stale entry for 'feat/crashed'"
assert_contains "branch landed past dead waiter" "$crash_out" "landed 'feat/after-crash'"

# 5. Rebase conflict aborts cleanly and leaves queue empty.
wt_c1="$tmp/wt-c1"
wt_c2="$tmp/wt-c2"
git -C "$main_wt" worktree add -q -b feat/c1 "$wt_c1" main
git -C "$main_wt" worktree add -q -b feat/c2 "$wt_c2" main
printf 'export const v = 100\n' >"$wt_c1/web/src/app.ts"
git -C "$wt_c1" add web/src/app.ts
git -C "$wt_c1" commit -q -m "c1"
printf 'export const v = 200\n' >"$wt_c2/web/src/app.ts"
git -C "$wt_c2" add web/src/app.ts
git -C "$wt_c2" commit -q -m "c2"

(cd "$wt_c1" && PLANRS_CHECK_RUNNER="$overlap_runner" bash scripts/merge-queue.sh land >/dev/null)
if (cd "$wt_c2" && PLANRS_CHECK_RUNNER="$overlap_runner" bash scripts/merge-queue.sh land >/dev/null 2>&1); then
  echo "FAIL: conflicting branch should have failed" >&2
  fail=1
fi
# Worktree must not be left mid-rebase, and queue must be empty.
[[ ! -d "$(git -C "$wt_c2" rev-parse --git-dir)/rebase-merge" ]] || { echo "FAIL: rebase-merge left behind" >&2; fail=1; }
status_out=$(bash "$main_wt/scripts/merge-queue.sh" status)
assert_contains "queue empty after conflict" "$status_out" "queue: empty"

# 6. Explicit FIFO queueing while a live holder occupies the queue head.
wt_fifo="$tmp/wt-fifo"
git -C "$main_wt" worktree add -q -b feat/fifo "$wt_fifo" main
printf 'export const fifo = 1\n' >"$wt_fifo/web/src/fifo.ts"
git -C "$wt_fifo" add web/src/fifo.ts
git -C "$wt_fifo" commit -q -m "fifo"

# Pre-warm feat/fifo cache so pre-flight finishes in milliseconds and enters
# the queue while the synthetic head holder is still alive.
(cd "$wt_fifo" && PLANRS_CHECK_RUNNER="$overlap_runner" bash scripts/check-cache.sh run --base main >/dev/null)

# Spawn a background holder occupying sequence #0 until feat/fifo observes it
# in the queue, avoiding timing flakes under heavy CPU load.
sleep 30 &
holder_pid=$!
read -r _stat_line <"/proc/$holder_pid/stat"
read -ra _stat_fields <<<"${_stat_line##*)}"
holder_ticks="${_stat_fields[19]}"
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

fifo_log="$tmp/fifo.log"
: >"$fifo_log"
(cd "$wt_fifo" && PLANRS_CHECK_RUNNER="$overlap_runner" bash scripts/merge-queue.sh land >"$fifo_log" 2>&1) &
fifo_pid=$!
for _ in $(seq 1 200); do
  if grep -q "waiting at position 2/2 (head: feat/in-flight \[verifying\])" "$fifo_log" 2>/dev/null; then
    break
  fi
  kill -0 "$fifo_pid" 2>/dev/null || break
  sleep 0.05
done
kill "$holder_pid" 2>/dev/null || true
wait "$holder_pid" 2>/dev/null || true
wait "$fifo_pid"
fifo_out=$(cat "$fifo_log")
assert_contains "fifo waiter observed head" "$fifo_out" "waiting at position 2/2 (head: feat/in-flight [verifying])"
assert_contains "fifo waiter landed after holder exited" "$fifo_out" "landed 'feat/fifo'"

if ((fail)); then
  exit 1
fi
echo "merge-queue.test.sh: ok"
