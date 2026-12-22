#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/planrs-check-cache-test.XXXXXX")
trap 'rm -rf "$tmp"' EXIT

export HOME="$tmp/home"
export XDG_CONFIG_HOME="$tmp/xdg"
export TMPDIR="$tmp"
export GIT_CONFIG_GLOBAL=/dev/null
export GIT_CONFIG_SYSTEM=/dev/null
unset PLANRS_CHECK_LOCK_FILE PLANRS_CHECK_LOCK_TIMEOUT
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
main_wt="$tmp/repo"
cache_dir="$tmp/check-cache"
mkdir -p "$main_wt/scripts" "$main_wt/docs/specs" \
  "$main_wt/src/controller" "$main_wt/crates/planrs-api/src" \
  "$main_wt/crates/planrs-api/tests" "$main_wt/crates/planrs-plugins/src" \
  "$main_wt/crates/planrs-wasm/src" \
  "$main_wt/plugins/index" "$main_wt/repository" \
  "$main_wt/web/src/lib/api" "$main_wt/web/src/lib/editor" "$main_wt/web/src/test" "$main_wt/web/scripts" "$main_wt/fixtures/rich-text/v1"
cp "$repo_root/scripts/check-cache.sh" \
  "$repo_root/scripts/worktree-target.sh" \
  "$repo_root/scripts/check-no-comments.py" \
  "$main_wt/scripts/"
chmod +x "$main_wt/scripts/"*.sh "$main_wt/scripts/check-no-comments.py"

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
printf '# API\n' >"$main_wt/crates/planrs-api/README.md"
printf '#[test] fn t() {}\n' >"$main_wt/crates/planrs-api/tests/it.rs"
printf 'pub fn plugins() {}\n' >"$main_wt/crates/planrs-plugins/src/lib.rs"
printf 'pub fn wasm() {}\n' >"$main_wt/crates/planrs-wasm/src/lib.rs"
printf '# Web\n' >"$main_wt/web/README.md"
printf '# Plugin Index\n' >"$main_wt/plugins/index/README.md"
printf '{"version":1,"name":"planrs"}\n' >"$main_wt/repository/index.json"
printf '{"name":"web"}\n' >"$main_wt/web/package.json"
printf 'lock\n' >"$main_wt/web/bun.lock"
printf 'export const a = 1\n' >"$main_wt/web/src/app.ts"
printf 'export const c = 1\n' >"$main_wt/web/scripts/devSessionCookie.ts"
printf 'export const WIRE_VERSION = 1\n' >"$main_wt/web/src/lib/api/wire.ts"
printf '[{"wire":1,"fingerprint":"0000000000000000000000000000000000000000000000000000000000000000"}]\n' >"$main_wt/web/src/lib/editor/schemaFingerprint.json"
printf 'export const codec = 1\n' >"$main_wt/web/src/test/wireCodec.ts"
printf '{}\n' >"$main_wt/fixtures/rich-text/v1/manifest.json"
printf '#!/bin/sh\n' >"$main_wt/scripts/install.sh"
printf '#!/usr/bin/env bash\nexit 0\n' >"$main_wt/scripts/check-fixtures.sh"
printf '#!/usr/bin/env bash\nexit 0\n' >"$main_wt/scripts/check-fixtures.test.sh"

git -C "$main_wt" init -q -b main
git -C "$main_wt" config user.email "test@example.com"
git -C "$main_wt" config user.name "Test"
git -C "$main_wt" add .
git -C "$main_wt" commit -q -m "base"

export PLANRS_CHECK_CACHE_DIR="$cache_dir"
assert_eq "clean tree has no affected checks" \
  "$(bash "$main_wt/scripts/check-cache.sh" affected --base main)" \
  ""
wt="$tmp/wt-affected"
git -C "$main_wt" worktree add -q -b feat/affected "$wt"
printf '\necho hi\n' >>"$wt/scripts/check-fixtures.sh"
assert_eq "check-fixtures.sh edit affects fixtures-check and no-comments" \
  "$(bash "$wt/scripts/check-cache.sh" affected --base main | tr '\n' ',')" \
  "fixtures-check,no-comments,"
git -C "$wt" checkout -- scripts/check-fixtures.sh
printf '\nconst x = 1;\n' >>"$wt/src/controller/mod.rs"
assert_eq "server-only Rust affects no-comments and Rust checks" \
  "$(bash "$wt/scripts/check-cache.sh" affected --base main | tr '\n' ',')" \
  "no-comments,fmt-check,machete,clippy,test,"
git -C "$wt" checkout -- src/controller/mod.rs

printf '\nconst y = 2;\n' >>"$wt/src/lib.rs"
assert_eq "root src/lib.rs edit affects no-comments and Rust checks" \
  "$(bash "$wt/scripts/check-cache.sh" affected --base main | tr '\n' ',')" \
  "no-comments,fmt-check,machete,clippy,test,"
git -C "$wt" checkout -- src/lib.rs

printf '\nconst z = 3;\n' >>"$wt/crates/planrs-plugins/src/lib.rs"
assert_eq "server-only crate edit affects no-comments and Rust checks" \
  "$(bash "$wt/scripts/check-cache.sh" affected --base main | tr '\n' ',')" \
  "no-comments,fmt-check,machete,clippy,test,"
git -C "$wt" checkout -- crates/planrs-plugins/src/lib.rs
printf '\nconst w = 4;\n' >>"$wt/crates/planrs-wasm/src/lib.rs"
assert_eq "WASM crate affects no-comments, Rust, clippy-wasm, and web-check/test/build" \
  "$(bash "$wt/scripts/check-cache.sh" affected --base main | tr '\n' ',')" \
  "no-comments,fmt-check,machete,clippy,clippy-wasm,web-check,test,web-test,web-build,"
git -C "$wt" checkout -- crates/planrs-wasm/src/lib.rs
printf '\nexport const b = 2\n' >>"$wt/web/src/app.ts"
assert_eq "web-only affects no-comments and web checks" \
  "$(bash "$wt/scripts/check-cache.sh" affected --base main | tr '\n' ',')" \
  "no-comments,web-check,web-lint,web-cache,web-deadcode,web-test,web-build,"
git -C "$wt" checkout -- web/src/app.ts
k_before=$(bash "$wt/scripts/check-cache.sh" key web-test)
k_wasm_clippy_before=$(bash "$wt/scripts/check-cache.sh" key clippy-wasm)
printf '\n// server change\n' >>"$wt/src/controller/mod.rs"
assert_eq "server-only edit preserves web-test key" \
  "$(bash "$wt/scripts/check-cache.sh" key web-test)" "$k_before"
assert_eq "server-only edit preserves clippy-wasm key" \
  "$(bash "$wt/scripts/check-cache.sh" key clippy-wasm)" "$k_wasm_clippy_before"
git -C "$wt" checkout -- src/controller/mod.rs

printf '\n// root lib change\n' >>"$wt/src/lib.rs"
assert_eq "root src/lib.rs edit preserves web-test key" \
  "$(bash "$wt/scripts/check-cache.sh" key web-test)" "$k_before"
git -C "$wt" checkout -- src/lib.rs

printf '\n// server crate change\n' >>"$wt/crates/planrs-plugins/src/lib.rs"
assert_eq "server-only crate edit preserves web-test key" \
  "$(bash "$wt/scripts/check-cache.sh" key web-test)" "$k_before"
git -C "$wt" checkout -- crates/planrs-plugins/src/lib.rs

printf '\n// wasm change\n' >>"$wt/crates/planrs-wasm/src/lib.rs"
assert_neq "WASM edit invalidates web-test key" \
  "$(bash "$wt/scripts/check-cache.sh" key web-test)" "$k_before"
assert_neq "WASM edit invalidates clippy-wasm key" \
  "$(bash "$wt/scripts/check-cache.sh" key clippy-wasm)" "$k_wasm_clippy_before"
git -C "$wt" checkout -- crates/planrs-wasm/src/lib.rs
printf '\n{"a":1}\n' >>"$wt/fixtures/rich-text/v1/manifest.json"
assert_eq "fixtures edit affects fixtures-check, clippy, test, and web-test" \
  "$(bash "$wt/scripts/check-cache.sh" affected --base main | tr '\n' ',')" \
  "fixtures-check,clippy,test,web-test,"
git -C "$wt" checkout -- fixtures/rich-text/v1/manifest.json
printf '\necho change\n' >>"$wt/scripts/install.sh"
assert_eq "installer edit affects no-comments and install-test" \
  "$(bash "$wt/scripts/check-cache.sh" affected --base main | tr '\n' ',')" \
  "no-comments,install-test,"
git -C "$wt" checkout -- scripts/install.sh
mkdir -p "$wt/.agents"
printf '{}\n' >"$wt/.agents/hooks.json"
assert_eq ".agents/hooks.json edit affects only script-test" \
  "$(bash "$wt/scripts/check-cache.sh" affected --base main)" \
  "script-test"
rm -rf "$wt/.agents"
k_build_before=$(bash "$wt/scripts/check-cache.sh" key web-build)
k_script_before=$(bash "$wt/scripts/check-cache.sh" key script-test)
printf '\nexport const d = 2\n' >>"$wt/web/scripts/devSessionCookie.ts"
assert_neq "editing devSessionCookie.ts invalidates web-build key" \
  "$(bash "$wt/scripts/check-cache.sh" key web-build)" "$k_build_before"
assert_neq "editing devSessionCookie.ts invalidates script-test key" \
  "$(bash "$wt/scripts/check-cache.sh" key script-test)" "$k_script_before"
assert_contains "editing devSessionCookie.ts affects script-test" \
  "$(bash "$wt/scripts/check-cache.sh" affected --base main)" "script-test"
assert_contains "editing devSessionCookie.ts affects web-build" \
  "$(bash "$wt/scripts/check-cache.sh" affected --base main)" "web-build"
git -C "$wt" checkout -- web/scripts/devSessionCookie.ts
k_nopg=$(PLANRS_TEST_DATABASE_URL="" AUTHZ_POSTGRES_URL="" bash "$wt/scripts/check-cache.sh" key test)
k_pg=$(PLANRS_TEST_DATABASE_URL="postgres://x" AUTHZ_POSTGRES_URL="" bash "$wt/scripts/check-cache.sh" key test)
assert_neq "PG env separates test cache key" "$k_nopg" "$k_pg"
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
printf '\nexport const z = 9\n' >>"$wt/web/src/app.ts"
out1=$(PLANRS_CHECK_RUNNER="$runner" bash "$wt/scripts/check-cache.sh" run --base main)
assert_contains "first run runs 7 checks" "$out1" "0 cached, 7 run"
assert_eq "runner called 7 times" "$(wc -l <"$runner_log" | tr -d ' ')" "7"
out2=$(PLANRS_CHECK_RUNNER="$runner" bash "$wt/scripts/check-cache.sh" run --base main)
assert_contains "second run hits all 7" "$out2" "7 cached, 0 run"
assert_eq "runner still called 7 times" "$(wc -l <"$runner_log" | tr -d ' ')" "7"
printf '\nexport const c = 3\n' >>"$wt/web/src/app.ts"
printf 'web-test' >"$fail_flag"
if PLANRS_CHECK_RUNNER="$runner" bash "$wt/scripts/check-cache.sh" run --checks web-test >/dev/null 2>&1; then
  echo "FAIL: failing check unexpectedly passed" >&2
  fail=1
fi
rm -f "$fail_flag"
before_lines=$(wc -l <"$runner_log" | tr -d ' ')
out_retry=$(PLANRS_CHECK_RUNNER="$runner" bash "$wt/scripts/check-cache.sh" run --checks web-test)
assert_contains "failed check was not cached" "$out_retry" "0 cached, 1 run"
after_lines=$(wc -l <"$runner_log" | tr -d ' ')
assert_eq "retry invoked runner once" "$((after_lines - before_lines))" "1"
git -C "$wt" add web/src/app.ts
git -C "$wt" commit -q -m "web edit"
wt2="$tmp/wt-other"
git -C "$main_wt" worktree add -q -b feat/other "$wt2" feat/affected
out_wt2=$(PLANRS_CHECK_RUNNER="$runner" bash "$wt2/scripts/check-cache.sh" run --checks web-test)
assert_contains "second worktree gets cache hit" "$out_wt2" "1 cached, 0 run"
k_fix_before=$(bash "$wt2/scripts/check-cache.sh" key fixtures-check)
printf '\n{"changed":true}\n' >>"$wt2/fixtures/rich-text/v1/manifest.json"
k_fix_after=$(bash "$wt2/scripts/check-cache.sh" key fixtures-check)
assert_neq "editing a fixture invalidates fixtures-check key" "$k_fix_before" "$k_fix_after"
git -C "$wt2" checkout HEAD -- fixtures/rich-text/v1/manifest.json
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

k_wire_fp_before=$(bash "$wt2/scripts/check-cache.sh" key wire-check)
printf '[{"wire":2,"fingerprint":"0000000000000000000000000000000000000000000000000000000000000000"}]\n' >"$wt2/web/src/lib/editor/schemaFingerprint.json"
assert_neq "editing schemaFingerprint.json invalidates wire-check key" \
  "$(bash "$wt2/scripts/check-cache.sh" key wire-check)" "$k_wire_fp_before"
assert_contains "editing schemaFingerprint.json affects wire-check" \
  "$(bash "$wt2/scripts/check-cache.sh" affected --base main)" "wire-check"
git -C "$wt2" checkout -- web/src/lib/editor/schemaFingerprint.json
wt_it="$tmp/wt-crate-test"
git -C "$main_wt" worktree add -q -b feat/crate-test "$wt_it" main
printf '\n#[test] fn t2() {}\n' >>"$wt_it/crates/planrs-api/tests/it.rs"
assert_eq "crates/*/tests/* affects no-comments and Rust checks" \
  "$(bash "$wt_it/scripts/check-cache.sh" affected --base main | tr '\n' ',')" \
  "no-comments,fmt-check,machete,clippy,test,"
k_nc_before=$(bash "$wt_it/scripts/check-cache.sh" key no-comments)
printf '\n#[test] fn t3() {}\n' >>"$wt_it/crates/planrs-api/tests/it.rs"
k_nc_after=$(bash "$wt_it/scripts/check-cache.sh" key no-comments)
assert_neq "editing a code file invalidates no-comments key" "$k_nc_before" "$k_nc_after"
k_fix_append=$(FIXTURES_APPEND_ONLY=1 bash "$wt_it/scripts/check-cache.sh" key fixtures-check)
k_fix_no_append=$(FIXTURES_APPEND_ONLY=0 bash "$wt_it/scripts/check-cache.sh" key fixtures-check)
assert_neq "FIXTURES_APPEND_ONLY separates fixtures-check key" "$k_fix_append" "$k_fix_no_append"

k_test_def=$(PLANRS_FUZZ_ITERATIONS="" bash "$wt_it/scripts/check-cache.sh" key test)
k_test_fuzz=$(PLANRS_FUZZ_ITERATIONS=5000 bash "$wt_it/scripts/check-cache.sh" key test)
assert_neq "PLANRS_FUZZ_ITERATIONS separates test key" "$k_test_def" "$k_test_fuzz"
par_runner="$tmp/par-runner.sh"
par_log="$tmp/par.log"
par_fail="$tmp/par-fail"
par_active="$tmp/par-active"
mkdir -p "$par_active"
cat >"$par_runner" <<EOF
#!/usr/bin/env bash
name=\$1
if [[ -n \${PAR_BARRIER:-} ]]; then
  : >"$par_active/\$name"
  for _ in {1..100}; do
    set -- "$par_active"/*
    ((\$# >= PAR_BARRIER)) && break
    sleep 0.05
  done
  set -- "$par_active"/*
  ((\$# >= PAR_BARRIER)) || exit 1
fi
echo "\$name" >> "$par_log"
if [[ -f "$par_fail" && "\$(cat "$par_fail")" == "\$name" ]]; then
  exit 1
fi
exit 0
EOF
chmod +x "$par_runner"

: >"$par_log"
par_out=$(PAR_BARRIER=4 PLANRS_CHECK_RUNNER="$par_runner" bash "$wt_it/scripts/check-cache.sh" run --checks fmt-check,clippy-wasm,web-lint,fixtures-check)
assert_contains "parallel run reports 4 lanes" "$par_out" "running 4 lane(s) in parallel"
assert_contains "parallel run completed all 4" "$par_out" "0 cached, 4 run"
assert_eq "all 4 parallel lanes ran concurrently" "$(ls -1 "$par_active" | wc -l | tr -d ' ')" "4"
par_hit=$(PLANRS_CHECK_RUNNER="$par_runner" bash "$wt_it/scripts/check-cache.sh" run --checks fmt-check,clippy-wasm,web-lint,fixtures-check)
assert_contains "second run hits all 4 parallel checks" "$par_hit" "4 cached, 0 run"
rm -f "$par_active"/*
web_par_out=$(PAR_BARRIER=2 PLANRS_CHECK_RUNNER="$par_runner" bash "$wt_it/scripts/check-cache.sh" run --checks web-check,web-deadcode)
assert_contains "web-check and web-deadcode run in 2 parallel lanes" "$web_par_out" "running 2 lane(s) in parallel"
assert_contains "web-check and web-deadcode both ran" "$web_par_out" "0 cached, 2 run"
assert_eq "web-check and web-deadcode ran concurrently" "$(ls -1 "$par_active" | wc -l | tr -d ' ')" "2"
web_ser_out=$(PLANRS_CHECK_RUNNER="$par_runner" bash "$wt_it/scripts/check-cache.sh" run --checks web-test,web-build)
if [[ $web_ser_out == *"running 2 lane(s) in parallel"* ]]; then
  echo "FAIL [web-test and web-build share 1 lane]: unexpectedly ran in 2 lanes" >&2
  fail=1
fi
assert_contains "web-test and web-build both ran" "$web_ser_out" "0 cached, 2 run"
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

lock_active="$tmp/lock-active"
lock_mutex="$tmp/lock-metrics.mutex"
lock_max_file="$tmp/lock-max-wt"
lock_p1_ready="$tmp/lock-p1.ready"
lock_p1_release="$tmp/lock-p1.release"
mkdir -p "$lock_active"
printf '0\n' >"$lock_max_file"
lock_runner="$tmp/lock-runner.sh"
cat >"$lock_runner" <<EOF
#!/usr/bin/env bash
set -euo pipefail
wt_name=\$(basename "\$PWD")
check=\$1
(
  exec 8>>"$lock_mutex"
  flock 8
  : >"$lock_active/\${wt_name}.\${check}.\$\$"
  cur=\$(ls -1 "$lock_active" | cut -d. -f1 | sort -u | wc -l | tr -d ' ')
  prev=\$(cat "$lock_max_file")
  if ((cur > prev)); then
    printf '%s\n' "\$cur" >"$lock_max_file"
  fi
)
if [[ \$wt_name == "wt-affected" && \$check == "fmt-check" ]]; then
  : >"$lock_p1_ready"
  for _ in \$(seq 1 250); do
    [[ -f "$lock_p1_release" ]] && break
    sleep 0.02
  done
fi
rm -f "$lock_active/\${wt_name}.\${check}.\$\$"
exit 0
EOF
chmod +x "$lock_runner"

(PLANRS_CHECK_RUNNER="$lock_runner" bash "$wt/scripts/check-cache.sh" run --no-cache --checks fmt-check,web-lint >"$tmp/lock-run-1.out" 2>&1) &
lock_p1=$!
for _ in $(seq 1 250); do
  [[ -f $lock_p1_ready ]] && break
  sleep 0.02
done
(PLANRS_CHECK_RUNNER="$lock_runner" bash "$wt_it/scripts/check-cache.sh" run --no-cache --checks fmt-check,web-lint >"$tmp/lock-run-2.out" 2>&1) &
lock_p2=$!
for _ in $(seq 1 250); do
  grep -q "waiting for check lock" "$tmp/lock-run-2.out" 2>/dev/null && break
  kill -0 "$lock_p2" 2>/dev/null || break
  sleep 0.02
done
: >"$lock_p1_release"
wait "$lock_p1"
wait "$lock_p2"
assert_eq "repo-wide check lock prevents concurrent worktree runs" "$(cat "$lock_max_file")" "1"
assert_contains "contending check run waits for check lock" "$(cat "$tmp/lock-run-2.out")" "waiting for check lock"

wt2_dup="$tmp/wt-other-dup"
git -C "$main_wt" worktree add -q -b feat/other-dup "$wt2_dup" feat/other
rm -rf "$cache_dir/web-cache"
wait_hit_log="$tmp/wait-hit.log"
wait_hit_ready="$tmp/wait-hit.ready"
wait_hit_release="$tmp/wait-hit.release"
: >"$wait_hit_log"
wait_hit_runner="$tmp/wait-hit-runner.sh"
cat >"$wait_hit_runner" <<EOF
#!/usr/bin/env bash
printf '%s %s\n' "\$(basename "\$PWD")" "\$1" >>"$wait_hit_log"
: >"$wait_hit_ready"
for _ in \$(seq 1 250); do
  [[ -f "$wait_hit_release" ]] && break
  sleep 0.02
done
exit 0
EOF
chmod +x "$wait_hit_runner"

(PLANRS_CHECK_RUNNER="$wait_hit_runner" bash "$wt2/scripts/check-cache.sh" run --checks web-cache >"$tmp/wait-hit-1.out" 2>&1) &
wh_p1=$!
for _ in $(seq 1 250); do
  [[ -f $wait_hit_ready ]] && break
  sleep 0.02
done
(PLANRS_CHECK_RUNNER="$wait_hit_runner" bash "$wt2_dup/scripts/check-cache.sh" run --checks web-cache >"$tmp/wait-hit-2.out" 2>&1) &
wh_p2=$!
for _ in $(seq 1 250); do
  grep -q "waiting for check lock" "$tmp/wait-hit-2.out" 2>/dev/null && break
  kill -0 "$wh_p2" 2>/dev/null || break
  sleep 0.02
done
: >"$wait_hit_release"
wait "$wh_p1"
wait "$wh_p2"
assert_eq "waiting check run reuses cache populated by lock holder" "$(wc -l <"$wait_hit_log" | tr -d ' ')" "1"
assert_contains "waiting check run reports waiting for lock" "$(cat "$tmp/wait-hit-2.out")" "waiting for check lock"
assert_contains "waiting check run hits cache after acquiring lock" "$(cat "$tmp/wait-hit-2.out")" "1 cached, 0 run"

bg_runner="$tmp/bg-runner.sh"
cat >"$bg_runner" <<'EOF'
#!/usr/bin/env bash
sleep 5 >/dev/null 2>&1 &
exit 0
EOF
chmod +x "$bg_runner"
PLANRS_CHECK_RUNNER="$bg_runner" bash "$wt/scripts/check-cache.sh" run --no-cache --checks fmt-check >/dev/null
PLANRS_CHECK_LOCK_TIMEOUT=1 PLANRS_CHECK_RUNNER="$runner" bash "$wt_it/scripts/check-cache.sh" run --no-cache --checks fmt-check >/dev/null
PLANRS_CHECK_RUNNER="$bg_runner" bash "$wt/scripts/check-cache.sh" run --no-cache --checks fmt-check,web-lint >/dev/null
PLANRS_CHECK_LOCK_TIMEOUT=1 PLANRS_CHECK_RUNNER="$runner" bash "$wt_it/scripts/check-cache.sh" run --no-cache --checks fmt-check >/dev/null

ext_lock="$tmp/ext-check.lock"
ext_ready="$tmp/ext-lock.ready"
(
  exec 8>>"$ext_lock"
  flock 8
  : >"$ext_ready"
  sleep 10
) &
ext_pid=$!
for _ in $(seq 1 100); do
  [[ -f $ext_ready ]] && break
  sleep 0.02
done
timeout_out=""
if timeout_out=$(PLANRS_CHECK_LOCK_FILE="$ext_lock" PLANRS_CHECK_RUNNER="$runner" bash "$wt2/scripts/check-cache.sh" run --no-cache --lock-timeout 0.2 --checks fmt-check 2>&1); then
  echo "FAIL: check-cache run should have timed out on held lock" >&2
  fail=1
fi
assert_contains "lock timeout prints timeout error" "$timeout_out" "timed out"
cached_fast=$(PLANRS_CHECK_LOCK_FILE="$ext_lock" PLANRS_CHECK_LOCK_TIMEOUT=0.2 PLANRS_CHECK_RUNNER="$runner" bash "$wt2/scripts/check-cache.sh" run --checks web-cache)
assert_contains "all-cached run skips lock" "$cached_fast" "1 cached, 0 run"
dry_fast=$(PLANRS_CHECK_LOCK_FILE="$ext_lock" PLANRS_CHECK_LOCK_TIMEOUT=0.2 PLANRS_CHECK_RUNNER="$runner" bash "$wt2/scripts/check-cache.sh" run --no-cache --dry-run --checks fmt-check)
assert_contains "dry-run skips lock" "$dry_fast" "[dry-run]"
kill "$ext_pid" 2>/dev/null || true
wait "$ext_pid" 2>/dev/null || true
makefile_wasm=$(
  awk -F':=' '/^WASM_CRATES[[:space:]]*:=/ { print $2 }' "$repo_root/Makefile" |
    tr ' \t' '\n' | sed '/^$/d' | LC_ALL=C sort
)
session_wasm=$(
  awk '/^WASM_CRATES=\(/ { inside=1; next } inside && /^\)/ { exit } inside { print }' \
    "$repo_root/scripts/session-build.sh" |
    tr -d ' \t' | sed '/^$/d' | LC_ALL=C sort
)
cache_wasm=$(
  awk '/^WASM_CRATES=\(/ { inside=1; next } inside && /^\)/ { exit } inside { print }' \
    "$repo_root/scripts/check-cache.sh" |
    tr -d ' \t' | sed '/^$/d' | LC_ALL=C sort
)
cache_affected_wasm=$(
  awk '/Cargo\.lock \| \.cargo\/\*/ { inside=1 } inside { print } inside && /\)/ { exit }' \
    "$repo_root/scripts/check-cache.sh" |
    grep -oE 'crates/[a-z0-9-]+/\*' | sed 's|^crates/||; s|/\*$||' | LC_ALL=C sort
)
ci_clippy_wasm=$(
  awk '/name: Lint the WASM build/ { inside=1; next } inside && /^[[:space:]]*- name:/ { exit } inside { print }' \
    "$repo_root/.github/workflows/_checks.yml" |
    grep -oE -- '-p [a-z0-9-]+' | awk '{ print $2 }' | LC_ALL=C sort -u
)
ci_cache_src_wasm=$(
  grep -E 'key:.*-wasm-.*hashFiles' "$repo_root/.github/workflows/_checks.yml" |
    grep -oE 'crates/[a-z0-9-]+/src/\*\*' | sed 's|^crates/||; s|/src/\*\*$||' | LC_ALL=C sort
)
ci_cache_toml_wasm=$(
  grep -E 'key:.*-wasm-.*hashFiles' "$repo_root/.github/workflows/_checks.yml" |
    grep -oE 'crates/[a-z0-9-]+/Cargo\.toml' | sed 's|^crates/||; s|/Cargo\.toml$||' | LC_ALL=C sort
)
dockerfile_wasm=$(
  awk '
    /for p in / { block=$0; next }
    block != "" {
      block = block " " $0
      if (/done/) {
        if (block ~ /--profile wasm-release/) {
          sub(/.*for p in /, "", block)
          sub(/; do.*/, "", block)
          gsub(/\\/, " ", block)
          print block
        }
        block=""
      }
    }
  ' "$repo_root/Dockerfile" |
    tr ' \t' '\n' | sed '/^$/d' | LC_ALL=C sort
)
cargo_member_crates=$(
  awk '/^members = \[/ { inside=1; next } inside && /^\]/ { exit } inside { print }' \
    "$repo_root/Cargo.toml" |
    grep -oE 'crates/[a-z0-9-]+' | sed 's|^crates/||' | LC_ALL=C sort
)
dockerfile_copied_crates=$(
  grep -oE '^COPY crates/[a-z0-9-]+/Cargo\.toml' "$repo_root/Dockerfile" |
    sed 's|^COPY crates/||; s|/Cargo\.toml$||' | LC_ALL=C sort
)

if [[ -z $makefile_wasm ]]; then
  echo "FAIL [T-M1 Makefile WASM_CRATES non-empty]: parsed empty list" >&2
  fail=1
fi
assert_eq "T-M1 session-build.sh matches Makefile WASM_CRATES" "$session_wasm" "$makefile_wasm"
assert_eq "T-M1 check-cache.sh WASM_CRATES matches Makefile" "$cache_wasm" "$makefile_wasm"
assert_eq "T-M1 check-cache.sh affected_checks matches Makefile" "$cache_affected_wasm" "$makefile_wasm"
assert_eq "T-M1 ci.yml clippy matches Makefile WASM_CRATES" "$ci_clippy_wasm" "$makefile_wasm"
assert_eq "T-M1 ci.yml wasm-cache src/** matches Makefile" "$ci_cache_src_wasm" "$makefile_wasm"
assert_eq "T-M1 ci.yml wasm-cache Cargo.toml matches Makefile" "$ci_cache_toml_wasm" "$makefile_wasm"
assert_eq "T-M1 Dockerfile wasm-release clean matches Makefile" "$dockerfile_wasm" "$makefile_wasm"
wasm_direct_workspace_deps=$(
  {
    printf 'planrs-wasm\n'
    awk '/^\[dependencies\]/ { inside=1; next } inside && /^\[/ { exit } inside { print }' \
      "$repo_root/crates/planrs-wasm/Cargo.toml" |
      grep -oE '^[a-z0-9-]+' |
      while IFS= read -r dep; do
        if [[ -d "$repo_root/crates/$dep" ]]; then
          printf '%s\n' "$dep"
        fi
      done
  } | LC_ALL=C sort -u
)
while IFS= read -r dep; do
  [[ -z $dep ]] && continue
  assert_contains "T-M1 Makefile WASM_CRATES includes planrs-wasm dep $dep" "$makefile_wasm" "$dep"
done <<<"$wasm_direct_workspace_deps"
assert_eq "T-M1 Dockerfile COPY manifests match Cargo.toml members" "$dockerfile_copied_crates" "$cargo_member_crates"
assert_contains "T-M1 session-build.sh uses --out-name planrs" \
  "$(cat "$repo_root/scripts/session-build.sh")" "--out-name planrs"
dockerfile_text=$(cat "$repo_root/Dockerfile")
assert_contains "T-M1 Dockerfile uses --out-name planrs" \
  "$dockerfile_text" "--out-name planrs"
assert_contains "T-M1 Dockerfile installs Binaryen release tarball" \
  "$dockerfile_text" "WebAssembly/binaryen/releases/download/version_"
assert_contains "T-M1 Dockerfile smoke-tests WASM load" \
  "$dockerfile_text" "planrs_bg.wasm"
if [[ $dockerfile_text == *"apt-get install"*"binaryen"* ]]; then
  echo "FAIL [T-M1 Dockerfile must not install Bookworm apt binaryen]" >&2
  fail=1
fi

dockerfile_stage() {
  local stage=$1
  awk -v s="$stage" '
    $0 ~ ("^FROM .* AS " s "$") { inside=1; next }
    inside && /^FROM / { exit }
    inside { print }
  ' "$repo_root/Dockerfile"
}

dockerfile_builder_stage=$(dockerfile_stage builder)
dockerfile_wasm_stage=$(dockerfile_stage wasm)
dockerfile_web_stage=$(dockerfile_stage web)

dockerfile_wasm_src=$(
  printf '%s\n' "$dockerfile_wasm_stage" |
    grep -oE '^COPY crates/[a-z0-9-]+/src ' |
    sed 's|^COPY crates/||; s|/src $||' | LC_ALL=C sort
)
dockerfile_builder_clean=$(
  printf '%s\n' "$dockerfile_builder_stage" |
    awk '
      /for p in / { block=$0; next }
      block != "" {
        block = block " " $0
        if (/done/) {
          if (block ~ /--release/) {
            sub(/.*for p in /, "", block)
            sub(/; do.*/, "", block)
            gsub(/\\/, " ", block)
            print block
          }
          block=""
        }
      }
    ' |
    tr ' \t' '\n' | sed '/^$/d; /^planrs$/d' | LC_ALL=C sort
)
dockerfile_builder_src=$(
  printf '%s\n' "$dockerfile_builder_stage" |
    grep -oE '^COPY crates/[a-z0-9-]+/src ' |
    sed 's|^COPY crates/||; s|/src $||' | LC_ALL=C sort
)

assert_eq "T-M1 Dockerfile wasm stage COPY src matches Makefile WASM_CRATES" "$dockerfile_wasm_src" "$makefile_wasm"
assert_eq "T-M1 Dockerfile builder stage COPY src matches release clean crates" "$dockerfile_builder_src" "$dockerfile_builder_clean"
if printf '%s\n' "$dockerfile_wasm_stage" | grep -qE '^COPY (crates|src|migrations|wit)[[:space:]]'; then
  echo "FAIL [T-M1 Dockerfile wasm stage must not copy server sources or all crates]" >&2
  fail=1
fi
assert_contains "T-M1 Dockerfile wasm stage normalizes /wasm timestamps" \
  "$dockerfile_wasm_stage" "touch -d '@0' /wasm/*"
assert_contains "T-M1 Dockerfile web stage copies /wasm from wasm stage" \
  "$dockerfile_web_stage" "COPY --from=wasm /wasm ./src/wasm"
if printf '%s\n' "$dockerfile_web_stage" | grep -qE '^COPY --from=builder '; then
  echo "FAIL [T-M1 Dockerfile web stage must not copy from builder stage]" >&2
  fail=1
fi
if printf '%s\n' "$dockerfile_web_stage" | grep -qE '^COPY web/[[:space:]]+\./'; then
  echo "FAIL [T-M1 Dockerfile web stage must not blindly COPY web/ ./]" >&2
  fail=1
fi
assert_contains "T-M1 Dockerfile web stage stamps deterministic PLANRS_BUILD_VERSION" \
  "$dockerfile_web_stage" 'PLANRS_BUILD_VERSION="$version" bun run build'

dockerignore_text=$(cat "$repo_root/.dockerignore")
assert_contains "T-M1 .dockerignore excludes web/src/test" "$dockerignore_text" "web/src/test"
assert_contains "T-M1 .dockerignore excludes web/src/stories" "$dockerignore_text" "web/src/stories"
assert_contains "T-M1 .dockerignore excludes web/src/**/*.test.*" "$dockerignore_text" "web/src/**/*.test.*"
assert_contains "T-M1 .dockerignore excludes crates/*/tests" "$dockerignore_text" "crates/*/tests"

git -C "$main_wt" checkout -q -b develop
printf '\npub fn dev_commit() {}\n' >>"$main_wt/src/lib.rs"
printf '{"dev":true}\n' >"$main_wt/fixtures/rich-text/v1/dev.json"
git -C "$main_wt" add src/lib.rs fixtures/rich-text/v1/dev.json
git -C "$main_wt" commit -q -m "develop rust and fixture commit"
wt_dev="$tmp/wt-dev-default"
git -C "$main_wt" worktree add -q -b feat/dev-default "$wt_dev" develop
printf '\nexport const devOnly = 1\n' >>"$wt_dev/web/src/app.ts"
assert_eq "affected defaults to develop when develop exists" \
  "$(bash "$wt_dev/scripts/check-cache.sh" affected | tr '\n' ',')" \
  "no-comments,web-check,web-lint,web-cache,web-deadcode,web-test,web-build,"
assert_contains "affected --base main still diffs against main" \
  "$(bash "$wt_dev/scripts/check-cache.sh" affected --base main)" \
  "clippy"
k_fix_dev_default=$(FIXTURES_BASE="" bash "$wt_dev/scripts/check-cache.sh" key fixtures-check)
k_fix_main_explicit=$(FIXTURES_BASE=main bash "$wt_dev/scripts/check-cache.sh" key fixtures-check)
assert_neq "fixtures-check key defaults to develop tree when develop exists" \
  "$k_fix_dev_default" "$k_fix_main_explicit"

if ((fail)); then
  exit 1
fi
echo "check-cache.test.sh: ok"
