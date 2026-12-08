#!/usr/bin/env bash
# Hermetic tests for scripts/check-cache.sh: affected-path mapping,
# content-addressed cache hits/misses, dirty working tree invalidation,
# cross-worktree cache sharing, and never caching failed checks (DR-0080).

set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/planrs-check-cache-test.XXXXXX")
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

assert_neq() {
  local name=$1 a=$2 b=$3
  if [[ $a == "$b" ]]; then
    printf 'FAIL [%s]: expected distinct values, both were %q\n' "$name" "$a" >&2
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

# Build a miniature repo with the real layout paths.
main_wt="$tmp/repo"
cache_dir="$tmp/check-cache"
mkdir -p "$main_wt/scripts" "$main_wt/docs/specs" \
  "$main_wt/src/controller" "$main_wt/crates/planrs-api/src" \
  "$main_wt/crates/planrs-api/tests" \
  "$main_wt/web/src/lib/api" "$main_wt/web/src/test" "$main_wt/fixtures/rich-text/v1"
cp "$repo_root/scripts/check-cache.sh" \
  "$repo_root/scripts/worktree-target.sh" \
  "$main_wt/scripts/"
chmod +x "$main_wt/scripts/"*.sh

printf '# Readme\n' >"$main_wt/README.md"
printf '# Spec\n' >"$main_wt/docs/specs/README.md"
printf '[workspace]\n' >"$main_wt/Cargo.toml"
printf 'lock\n' >"$main_wt/Cargo.lock"
printf 'pub fn lib() {}\n' >"$main_wt/src/lib.rs"
printf 'fn main() {}\n' >"$main_wt/src/main.rs"
printf 'pub fn ctrl() {}\n' >"$main_wt/src/controller/mod.rs"
printf 'protocol v1\n' >"$main_wt/src/controller/websocket.protocol"
printf 'pub const WIRE_VERSION: u32 = 1;\n' >"$main_wt/src/controller/ws_messages.rs"
printf 'pub fn api() {}\n' >"$main_wt/crates/planrs-api/src/lib.rs"
printf '#[test] fn t() {}\n' >"$main_wt/crates/planrs-api/tests/it.rs"
printf '{"name":"web"}\n' >"$main_wt/web/package.json"
printf 'lock\n' >"$main_wt/web/bun.lock"
printf 'export const a = 1\n' >"$main_wt/web/src/app.ts"
printf 'export const WIRE_VERSION = 1\n' >"$main_wt/web/src/lib/api/wire.ts"
printf 'export const codec = 1\n' >"$main_wt/web/src/test/wireCodec.ts"
printf 'Status: accepted\n' >"$main_wt/web/src/app.spec.md"
printf '{}\n' >"$main_wt/fixtures/rich-text/v1/manifest.json"
printf '#!/bin/sh\n' >"$main_wt/scripts/install.sh"

git -C "$main_wt" init -q -b main
git -C "$main_wt" config user.email "test@example.com"
git -C "$main_wt" config user.name "Test"
git -C "$main_wt" add .
git -C "$main_wt" commit -q -m "base"

export PLANRS_CHECK_CACHE_DIR="$cache_dir"

# 1. Clean tree -> zero affected checks.
assert_eq "clean tree has no affected checks" \
  "$(bash "$main_wt/scripts/check-cache.sh" affected --base main)" \
  ""

# 2. Docs-only edit -> only spec-check.
wt="$tmp/wt-affected"
git -C "$main_wt" worktree add -q -b feat/affected "$wt"
printf '\nmore docs\n' >>"$wt/docs/specs/README.md"
assert_eq "docs-only affects only spec-check" \
  "$(bash "$wt/scripts/check-cache.sh" affected --base main)" \
  "spec-check"
git -C "$wt" checkout -- docs/specs/README.md

# 3. Server-only Rust edit -> Rust checks only (no web checks!).
printf '\n// server edit\n' >>"$wt/src/controller/mod.rs"
assert_eq "server-only Rust affects only Rust checks" \
  "$(bash "$wt/scripts/check-cache.sh" affected --base main | tr '\n' ',')" \
  "fmt-check,machete,clippy,test,"
git -C "$wt" checkout -- src/controller/mod.rs

# 4. Shared WASM Rust edit -> Rust + WASM-dependent web checks.
printf '\n// shared edit\n' >>"$wt/src/lib.rs"
assert_eq "shared Rust affects Rust + web-check/test/build" \
  "$(bash "$wt/scripts/check-cache.sh" affected --base main | tr '\n' ',')" \
  "fmt-check,machete,clippy,web-check,test,web-test,web-build,"
git -C "$wt" checkout -- src/lib.rs

# 5. Web-only edit -> web checks only (no Rust!).
printf '\nexport const b = 2\n' >>"$wt/web/src/app.ts"
assert_eq "web-only affects only web checks" \
  "$(bash "$wt/scripts/check-cache.sh" affected --base main | tr '\n' ',')" \
  "web-check,web-lint,web-cache,web-deadcode,web-test,web-build,"
git -C "$wt" checkout -- web/src/app.ts

# 6. Web spec-only edit -> spec-check only, and does NOT change web-test key!
k_web_before=$(bash "$wt/scripts/check-cache.sh" key web-test)
printf '\nmore spec\n' >>"$wt/web/src/app.spec.md"
assert_eq "web spec-only affects only spec-check" \
  "$(bash "$wt/scripts/check-cache.sh" affected --base main)" \
  "spec-check"
k_web_after=$(bash "$wt/scripts/check-cache.sh" key web-test)
assert_eq "web spec edit does not invalidate web-test key" "$k_web_after" "$k_web_before"
git -C "$wt" checkout -- web/src/app.spec.md

# 7. Server-only edit does NOT change web-test key, while shared Rust edit DOES!
k_before=$(bash "$wt/scripts/check-cache.sh" key web-test)
printf '\n// server change\n' >>"$wt/src/controller/mod.rs"
assert_eq "server-only edit preserves web-test key" \
  "$(bash "$wt/scripts/check-cache.sh" key web-test)" "$k_before"
git -C "$wt" checkout -- src/controller/mod.rs

printf '\n// wasm change\n' >>"$wt/src/lib.rs"
assert_neq "WASM edit invalidates web-test key" \
  "$(bash "$wt/scripts/check-cache.sh" key web-test)" "$k_before"
git -C "$wt" checkout -- src/lib.rs

# 8. Installer edit -> install-test only.
printf '# change\n' >>"$wt/scripts/install.sh"
assert_eq "installer edit affects only install-test" \
  "$(bash "$wt/scripts/check-cache.sh" affected --base main)" \
  "install-test"
git -C "$wt" checkout -- scripts/install.sh

# 9. PG env var changes test cache key (non-PG pass never satisfies PG run).
k_nopg=$(PLANRS_TEST_DATABASE_URL="" AUTHZ_POSTGRES_URL="" bash "$wt/scripts/check-cache.sh" key test)
k_pg=$(PLANRS_TEST_DATABASE_URL="postgres://x" AUTHZ_POSTGRES_URL="" bash "$wt/scripts/check-cache.sh" key test)
assert_neq "PG env separates test cache key" "$k_nopg" "$k_pg"

# 10. Cache hit/miss behavior + never cache failures + cross-worktree sharing!
runner_log="$tmp/runner.log"
fail_flag="$tmp/fail-check"
runner="$tmp/fake-runner.sh"
cat >"$runner" <<EOF
#!/usr/bin/env bash
echo "\$1" >> "$runner_log"
if [[ -f "$fail_flag" && "\$(cat "$fail_flag")" == "\$1" ]]; then
  exit 1
fi
exit 0
EOF
chmod +x "$runner"

: >"$runner_log"
printf '\n// edit\n' >>"$wt/web/src/app.ts"

# First run: executes all 6 web checks.
out1=$(PLANRS_CHECK_RUNNER="$runner" bash "$wt/scripts/check-cache.sh" run --base main)
assert_contains "first run runs 6 checks" "$out1" "0 cached, 6 run"
assert_eq "runner called 6 times" "$(wc -l <"$runner_log" | tr -d ' ')" "6"

# Second run with identical tree: 6/6 cache hits, 0 executed!
out2=$(PLANRS_CHECK_RUNNER="$runner" bash "$wt/scripts/check-cache.sh" run --base main)
assert_contains "second run hits all 6" "$out2" "6 cached, 0 run"
assert_eq "runner still called 6 times" "$(wc -l <"$runner_log" | tr -d ' ')" "6"

# Modify file again and fail web-test -> failed check MUST NOT be cached.
printf '\nexport const c = 3\n' >>"$wt/web/src/app.ts"
printf 'web-test' >"$fail_flag"
if PLANRS_CHECK_RUNNER="$runner" bash "$wt/scripts/check-cache.sh" run --checks web-test >/dev/null 2>&1; then
  echo "FAIL: failing check unexpectedly passed" >&2
  fail=1
fi
rm -f "$fail_flag"
# Re-running web-test must execute again (not hit cache from failed run).
before_lines=$(wc -l <"$runner_log" | tr -d ' ')
out_retry=$(PLANRS_CHECK_RUNNER="$runner" bash "$wt/scripts/check-cache.sh" run --checks web-test)
assert_contains "failed check was not cached" "$out_retry" "0 cached, 1 run"
after_lines=$(wc -l <"$runner_log" | tr -d ' ')
assert_eq "retry invoked runner once" "$((after_lines - before_lines))" "1"

# Cross-worktree sharing: another worktree with same web/ contents gets HIT!
git -C "$wt" add web/src/app.ts
git -C "$wt" commit -q -m "web edit"
wt2="$tmp/wt-other"
git -C "$main_wt" worktree add -q -b feat/other "$wt2" feat/affected
out_wt2=$(PLANRS_CHECK_RUNNER="$runner" bash "$wt2/scripts/check-cache.sh" run --checks web-test)
assert_contains "second worktree gets cache hit" "$out_wt2" "1 cached, 0 run"

# Deleting a tracked file referenced by spec-check invalidates spec-check key.
k_spec_before=$(bash "$wt2/scripts/check-cache.sh" key spec-check)
git -C "$wt2" rm -q scripts/install.sh
k_spec_after=$(bash "$wt2/scripts/check-cache.sh" key spec-check)
assert_neq "deleting a repo file invalidates spec-check key" "$k_spec_before" "$k_spec_after"
git -C "$wt2" checkout HEAD -- scripts/install.sh

# 11. Generated wire files invalidate wire-check key and affect wire-check.
k_wire_before=$(bash "$wt2/scripts/check-cache.sh" key wire-check)
printf '\n// wire edit\n' >>"$wt2/web/src/lib/api/wire.ts"
assert_neq "editing wire.ts invalidates wire-check key" \
  "$(bash "$wt2/scripts/check-cache.sh" key wire-check)" "$k_wire_before"
assert_contains "editing wire.ts affects wire-check" \
  "$(bash "$wt2/scripts/check-cache.sh" affected --base main)" "wire-check"
git -C "$wt2" checkout -- web/src/lib/api/wire.ts

k_wire_msg_before=$(bash "$wt2/scripts/check-cache.sh" key wire-check)
printf '\n// msg edit\n' >>"$wt2/src/controller/ws_messages.rs"
assert_neq "editing ws_messages.rs invalidates wire-check key" \
  "$(bash "$wt2/scripts/check-cache.sh" key wire-check)" "$k_wire_msg_before"
git -C "$wt2" checkout -- src/controller/ws_messages.rs

# 12. Rust crate integration tests (crates/*/tests/*) do not trigger web checks.
wt_it="$tmp/wt-crate-test"
git -C "$main_wt" worktree add -q -b feat/crate-test "$wt_it" main
printf '\n#[test] fn t2() {}\n' >>"$wt_it/crates/planrs-api/tests/it.rs"
assert_eq "crates/*/tests/* affects Rust checks only" \
  "$(bash "$wt_it/scripts/check-cache.sh" affected --base main | tr '\n' ',')" \
  "fmt-check,machete,clippy,test,"

# 13. FIXTURES_APPEND_ONLY and PLANRS_FUZZ_ITERATIONS separate cache keys.
k_spec_append=$(FIXTURES_APPEND_ONLY=1 bash "$wt_it/scripts/check-cache.sh" key spec-check)
k_spec_no_append=$(FIXTURES_APPEND_ONLY=0 bash "$wt_it/scripts/check-cache.sh" key spec-check)
assert_neq "FIXTURES_APPEND_ONLY separates spec-check key" "$k_spec_append" "$k_spec_no_append"

k_test_def=$(PLANRS_FUZZ_ITERATIONS="" bash "$wt_it/scripts/check-cache.sh" key test)
k_test_fuzz=$(PLANRS_FUZZ_ITERATIONS=5000 bash "$wt_it/scripts/check-cache.sh" key test)
assert_neq "PLANRS_FUZZ_ITERATIONS separates test key" "$k_test_def" "$k_test_fuzz"

# 14. Parallel lanes run Rust, Web, and Misc concurrently and never cache failures.
par_runner="$tmp/par-runner.sh"
par_log="$tmp/par.log"
par_fail="$tmp/par-fail"
cat >"$par_runner" <<EOF
#!/usr/bin/env bash
sleep 0.25
echo "\$1" >> "$par_log"
if [[ -f "$par_fail" && "\$(cat "$par_fail")" == "\$1" ]]; then
  exit 1
fi
exit 0
EOF
chmod +x "$par_runner"

: >"$par_log"
t0=$(date +%s%3N)
par_out=$(PLANRS_CHECK_RUNNER="$par_runner" bash "$wt_it/scripts/check-cache.sh" run --checks fmt-check,web-lint,spec-check)
t1=$(date +%s%3N)
par_ms=$((t1 - t0))
assert_contains "parallel run reports 3 lanes" "$par_out" "running 3 lane(s) in parallel"
assert_contains "parallel run completed all 3" "$par_out" "0 cached, 3 run"
if ((par_ms >= 650)); then
  printf 'FAIL [parallel lanes ran sequentially]: took %dms (expected <650ms for three 250ms lanes)\n' "$par_ms" >&2
  fail=1
fi
# Second run hits all 3 from cache.
par_hit=$(PLANRS_CHECK_RUNNER="$par_runner" bash "$wt_it/scripts/check-cache.sh" run --checks fmt-check,web-lint,spec-check)
assert_contains "second run hits all 3 parallel checks" "$par_hit" "3 cached, 0 run"

# Failing check in one parallel lane does not cache that check, while passing sibling is cached.
printf 'clippy' >"$par_fail"
if PLANRS_CHECK_RUNNER="$par_runner" bash "$wt_it/scripts/check-cache.sh" run --checks clippy,web-cache >/dev/null 2>&1; then
  echo "FAIL: parallel run with failing lane unexpectedly succeeded" >&2
  fail=1
fi
rm -f "$par_fail"
par_retry=$(PLANRS_CHECK_RUNNER="$par_runner" bash "$wt_it/scripts/check-cache.sh" run --checks clippy,web-cache)
assert_contains "passing sibling cached, failing lane re-runs" "$par_retry" "1 cached, 1 run"
assert_contains "web-cache hit from cache" "$par_retry" "HIT  web-cache"
assert_contains "clippy re-ran after failure" "$par_retry" "PASS clippy"

if ((fail)); then
  exit 1
fi
echo "check-cache.test.sh: ok"
