#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/planrs-wt-test.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
export HOME="$tmp/home"
export XDG_CONFIG_HOME="$tmp/xdg"
export GIT_CONFIG_GLOBAL=/dev/null
export GIT_CONFIG_SYSTEM=/dev/null
unset CI PLANRS_WASM_PROFILE RUSTFLAGS CARGO_ENCODED_RUSTFLAGS CARGO_TARGET_DIR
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
main_wt="$tmp/main-repo"
build_root="$tmp/build"
cargo_default="$build_root/cargo"
mkdir -p "$main_wt/scripts" "$cargo_default"
cp "$repo_root/scripts/worktree-target.sh" \
  "$repo_root/scripts/worktree-env.sh" \
  "$repo_root/scripts/session-build.sh" \
  "$repo_root/scripts/web-install.sh" \
  "$main_wt/scripts/"
chmod +x "$main_wt/scripts/"*.sh

git -C "$main_wt" init -q -b main
git -C "$main_wt" config user.email "test@example.com"
git -C "$main_wt" config user.name "Test"
printf 'hello\n' >"$main_wt/README.md"
git -C "$main_wt" add .
git -C "$main_wt" commit -q -m "init"

export PLANRS_CARGO_DEFAULT_TARGET="$cargo_default"
assert_eq "main --print empty" \
  "$(bash "$main_wt/scripts/worktree-target.sh" --print)" \
  ""
assert_eq "main --sccache-dir sibling" \
  "$(bash "$main_wt/scripts/worktree-target.sh" --sccache-dir)" \
  "$build_root/sccache"
assert_eq "main --wasm-cache-dir" \
  "$(bash "$main_wt/scripts/worktree-target.sh" --wasm-cache-dir)" \
  "$cargo_default/planrs-wasm-cache"
assert_eq "main --check-cache-dir" \
  "$(bash "$main_wt/scripts/worktree-target.sh" --check-cache-dir)" \
  "$cargo_default/planrs-check-cache"
wt_a="$tmp/wt-alpha"
git -C "$main_wt" worktree add -q -b feat/alpha "$wt_a"
assert_eq "linked --print" \
  "$(bash "$wt_a/scripts/worktree-target.sh" --print)" \
  "$cargo_default/planrs-worktrees/wt-alpha"
fake_bin="$tmp/fake-bin"
mkdir -p "$fake_bin"
printf '#!/usr/bin/env bash\nexit 0\n' >"$fake_bin/sccache"
chmod +x "$fake_bin/sccache"

main_env=$(
  env -i PATH="$fake_bin:/usr/bin:/bin" HOME="$HOME" \
    PLANRS_CARGO_DEFAULT_TARGET="$cargo_default" \
    bash -c '. "$1/scripts/worktree-env.sh"; printf "%s|%s|%s|%s|%s" "${CARGO_TARGET_DIR:-}" "${RUSTC_WRAPPER:-}" "${SCCACHE_DIR:-}" "${SCCACHE_CACHE_SIZE:-}" "${CARGO_INCREMENTAL:-}"' \
    _ "$main_wt"
)
assert_eq "worktree-env main enables sccache + CARGO_INCREMENTAL=0" \
  "$main_env" \
  "|$fake_bin/sccache|$build_root/sccache|25G|0"

wt_env=$(
  env -i PATH="$fake_bin:/usr/bin:/bin" HOME="$HOME" \
    PLANRS_CARGO_DEFAULT_TARGET="$cargo_default" \
    bash -c '. "$1/scripts/worktree-env.sh"; printf "%s|%s|%s|%s|%s" "${CARGO_TARGET_DIR:-}" "${RUSTC_WRAPPER:-}" "${SCCACHE_DIR:-}" "${SCCACHE_CACHE_SIZE:-}" "${CARGO_INCREMENTAL:-}"' \
    _ "$wt_a"
)
assert_eq "worktree-env linked sets target + sccache + CARGO_INCREMENTAL=0" \
  "$wt_env" \
  "$cargo_default/planrs-worktrees/wt-alpha|$fake_bin/sccache|$build_root/sccache|25G|0"

wt_uds=$(
  env -i PATH="$fake_bin:/usr/bin:/bin" HOME="$HOME" \
    PLANRS_CARGO_DEFAULT_TARGET="$cargo_default" \
    bash -c '. "$1/scripts/worktree-env.sh"; printf "%s" "${SCCACHE_SERVER_UDS:-}"' \
    _ "$wt_a"
)
assert_contains "worktree-env sets per-checkout SCCACHE_SERVER_UDS" "$wt_uds" "planrs-sccache-"
assert_eq "main and linked worktrees get distinct SCCACHE_SERVER_UDS paths" \
  "$([[ $wt_uds != "$(bash "$main_wt/scripts/worktree-target.sh" --sccache-uds)" ]] && echo distinct || echo same)" \
  "distinct"

inc_override_env=$(
  env -i PATH="$fake_bin:/usr/bin:/bin" HOME="$HOME" \
    PLANRS_CARGO_DEFAULT_TARGET="$cargo_default" \
    CARGO_INCREMENTAL="1" \
    bash -c '. "$1/scripts/worktree-env.sh"; printf "%s" "${CARGO_INCREMENTAL:-}"' \
    _ "$wt_a"
)
assert_eq "worktree-env respects explicit CARGO_INCREMENTAL override" \
  "$inc_override_env" \
  "1"

disabled_env=$(
  env -i PATH="$fake_bin:/usr/bin:/bin" HOME="$HOME" \
    PLANRS_CARGO_DEFAULT_TARGET="$cargo_default" \
    RUSTC_WRAPPER="" \
    bash -c '. "$1/scripts/worktree-env.sh"; printf "%s" "${RUSTC_WRAPPER:-DISABLED}"' \
    _ "$main_wt"
)
assert_eq "worktree-env respects empty RUSTC_WRAPPER override" \
  "$disabled_env" \
  "DISABLED"
wt_dead="$tmp/wt-prunable"
git -C "$main_wt" worktree add -q -b feat/prunable "$wt_dead"
mkdir -p "$cargo_default/planrs-worktrees/wt-alpha" \
  "$cargo_default/planrs-worktrees/wt-prunable" \
  "$cargo_default/planrs-worktrees/wt-gone" \
  "$cargo_default/planrs-worktrees/wt-locked"
rm -rf "$wt_dead"
exec 7>"$cargo_default/planrs-worktrees/wt-locked/.planrs-session-build.lock"
flock 7
bash "$main_wt/scripts/worktree-target.sh" --prune 2>/dev/null
flock -u 7
exec 7>&-

[[ -d "$cargo_default/planrs-worktrees/wt-alpha" ]] || { echo "FAIL: live wt-alpha deleted" >&2; fail=1; }
[[ ! -d "$cargo_default/planrs-worktrees/wt-prunable" ]] || { echo "FAIL: prunable wt-prunable not deleted" >&2; fail=1; }
[[ ! -d "$cargo_default/planrs-worktrees/wt-gone" ]] || { echo "FAIL: dead wt-gone not deleted" >&2; fail=1; }
[[ -d "$cargo_default/planrs-worktrees/wt-locked" ]] || { echo "FAIL: locked wt-locked was deleted" >&2; fail=1; }
mkdir -p "$cargo_default/planrs-wasm-cache"
for i in $(seq -w 1 13); do
  d="$cargo_default/planrs-wasm-cache/entry-$i"
  mkdir -p "$d"
  touch -d "2026-12-01 00:$i:00" "$d/.complete"
done
bash "$main_wt/scripts/worktree-target.sh" --prune 2>/dev/null
remaining=$(find "$cargo_default/planrs-wasm-cache" -mindepth 1 -maxdepth 1 -type d | wc -l)
assert_eq "wasm cache pruned to 10" "$remaining" "10"
[[ ! -d "$cargo_default/planrs-wasm-cache/entry-01" ]] || { echo "FAIL: oldest wasm entry kept" >&2; fail=1; }
[[ -d "$cargo_default/planrs-wasm-cache/entry-13" ]] || { echo "FAIL: newest wasm entry deleted" >&2; fail=1; }
mkdir -p \
  "$cargo_default/debug/incremental/old-crate" \
  "$cargo_default/debug/incremental/new-crate" \
  "$cargo_default/debug/build/planrs/oldhash" \
  "$cargo_default/debug/build/planrs/newhash"
touch -d "15 days ago" \
  "$cargo_default/debug/incremental/old-crate" \
  "$cargo_default/debug/build/planrs/oldhash"
touch "$cargo_default/debug/incremental/new-crate/fresh" \
  "$cargo_default/debug/build/planrs/newhash/fresh"

bash "$main_wt/scripts/worktree-target.sh" --gc 7 2>/dev/null
[[ ! -d "$cargo_default/debug/incremental/old-crate" ]] || { echo "FAIL: old incremental kept" >&2; fail=1; }
[[ -d "$cargo_default/debug/incremental/new-crate" ]] || { echo "FAIL: fresh incremental deleted" >&2; fail=1; }
[[ ! -d "$cargo_default/debug/build/planrs/oldhash" ]] || { echo "FAIL: old build hash kept" >&2; fail=1; }
[[ -d "$cargo_default/debug/build/planrs/newhash" ]] || { echo "FAIL: fresh build hash deleted" >&2; fail=1; }
mkdir -p "$wt_a/src/controller" "$wt_a/crates/planrs-api/src" "$wt_a/crates/planrs-wasm/src" "$wt_a/web"
printf '[workspace]\n' >"$wt_a/Cargo.toml"
printf 'lock\n' >"$wt_a/Cargo.lock"
printf 'pub fn core() {}\n' >"$wt_a/src/lib.rs"
printf 'fn main() {}\n' >"$wt_a/src/main.rs"
printf 'pub fn api() {}\n' >"$wt_a/src/controller/mod.rs"
printf 'pub fn x() {}\n' >"$wt_a/crates/planrs-api/src/lib.rs"
printf 'pub fn w() {}\n' >"$wt_a/crates/planrs-wasm/src/lib.rs"
fake_wasm_bin="$tmp/fake-wasm-bin"
mkdir -p "$fake_wasm_bin"
printf '#!/usr/bin/env bash\necho "rustc 1.100.0"\n' >"$fake_wasm_bin/rustc"
printf '#!/usr/bin/env bash\necho "wasm-bindgen 0.2.130"\n' >"$fake_wasm_bin/wasm-bindgen"
printf '#!/usr/bin/env bash\necho "CARGO SHOULD NOT RUN ON CACHE HIT" >&2; exit 99\n' >"$fake_wasm_bin/cargo"
chmod +x "$fake_wasm_bin/"*
wasm_key=$(
  PATH="$fake_wasm_bin:/usr/bin:/bin" bash -c '
    cd "$1"
    {
      printf "v2\n"
      printf "profile=%s\n" "wasm-dev"
      printf "rustc=%s\n" "$(rustc --version --verbose)"
      printf "wasm-bindgen=%s\n" "$(wasm-bindgen --version)"
      printf "wasm-opt=%s\n" "skipped"
      printf "RUSTFLAGS=\nCARGO_ENCODED_RUSTFLAGS=\n"
      sha256sum scripts/session-build.sh
      printf "%s\n" Cargo.lock Cargo.toml crates/planrs-api/src/lib.rs crates/planrs-wasm/src/lib.rs | LC_ALL=C sort -u | xargs -d "\n" sha256sum
    } | sha256sum | awk "{print \$1}"
  ' _ "$wt_a"
)
seed_dir="$cargo_default/planrs-wasm-cache/$wasm_key"
mkdir -p "$seed_dir"
printf 'fake-wasm-bytes' >"$seed_dir/planrs_bg.wasm"
printf 'export const ok = 1;\n' >"$seed_dir/planrs.js"
: >"$seed_dir/.complete"

restore_out=$(
  PATH="$fake_wasm_bin:/usr/bin:/bin" \
    PLANRS_WASM_CACHE_DIR="$cargo_default/planrs-wasm-cache" \
    bash "$wt_a/scripts/session-build.sh" wasm --if-stale 2>&1
)
assert_contains "session-build restores WASM from cache" "$restore_out" "restored web/src/wasm from cache"
assert_eq "restored wasm content" "$(cat "$wt_a/web/src/wasm/planrs_bg.wasm")" "fake-wasm-bytes"
assert_eq "restored js content" "$(cat "$wt_a/web/src/wasm/planrs.js")" "export const ok = 1;"
sleep 1
touch "$wt_a/src/lib.rs" "$wt_a/src/controller/mod.rs"
printf 'Status: accepted\n' >"$wt_a/crates/planrs-api/api.spec.md"
stale_out=$(
  PATH="$fake_wasm_bin:/usr/bin:/bin" \
    PLANRS_WASM_CACHE_DIR="$cargo_default/planrs-wasm-cache" \
    bash "$wt_a/scripts/session-build.sh" wasm --if-stale 2>&1
)
assert_eq "server-only or spec edit does not invalidate wasm_stale" "$stale_out" ""
fake_release_bin="$tmp/fake-release-bin"
fake_release_target="$tmp/fake-release-target"
wasm_opt_calls="$tmp/wasm-opt-calls"
mkdir -p "$fake_release_bin" "$fake_release_target"
: >"$wasm_opt_calls"
printf '#!/usr/bin/env bash\necho "rustc 1.100.0"\n' >"$fake_release_bin/rustc"
cat >"$fake_release_bin/cargo" <<'EOF'
#!/usr/bin/env bash
if [[ ${1:-} == metadata ]]; then
  printf '{"target_directory":"%s"}\n' "$FAKE_TARGET"
  exit 0
fi
mkdir -p "$CARGO_TARGET_DIR/wasm32-unknown-unknown/wasm-release"
printf 'raw-wasm' >"$CARGO_TARGET_DIR/wasm32-unknown-unknown/wasm-release/planrs_wasm.wasm"
EOF
cat >"$fake_release_bin/wasm-bindgen" <<'EOF'
#!/usr/bin/env bash
out_dir=""
while (($#)); do
  if [[ $1 == --out-dir ]]; then
    out_dir=$2
    shift 2
  else
    shift
  fi
done
printf 'export default function init() {}\n' >"$out_dir/planrs.js"
printf 'unoptimized-wasm' >"$out_dir/planrs_bg.wasm"
EOF
cat >"$fake_release_bin/wasm-opt" <<'EOF'
#!/usr/bin/env bash
if [[ ${1:-} == --version ]]; then
  echo "$FAKE_WASM_OPT_VERSION"
  exit 0
fi
echo "$@" >>"$FAKE_WASM_OPT_CALLS"
out=""
while (($#)); do
  if [[ $1 == -o ]]; then
    out=$2
    shift 2
  else
    shift
  fi
done
printf 'optimized-wasm' >"$out"
EOF
chmod +x "$fake_release_bin/"*
old_opt_out=$(
  PATH="$fake_release_bin:/usr/bin:/bin" \
    RUSTC_WRAPPER="" \
    FAKE_TARGET="$fake_release_target" \
    FAKE_WASM_OPT_VERSION="wasm-opt version 108" \
    FAKE_WASM_OPT_CALLS="$wasm_opt_calls" \
    PLANRS_WASM_CACHE_DIR="$tmp/wasm-opt-cache" \
    bash "$wt_a/scripts/session-build.sh" wasm --release --no-cache 2>&1
)
assert_contains "session-build skips old wasm-opt 108" "$old_opt_out" "skipping wasm-opt (need version >= 120"
assert_eq "old wasm-opt 108 was not invoked" "$(wc -l <"$wasm_opt_calls" | tr -d ' ')" "0"
assert_eq "old wasm-opt keeps unoptimized output" "$(cat "$wt_a/web/src/wasm/planrs_bg.wasm")" "unoptimized-wasm"
new_opt_out=$(
  PATH="$fake_release_bin:/usr/bin:/bin" \
    RUSTC_WRAPPER="" \
    FAKE_TARGET="$fake_release_target" \
    FAKE_WASM_OPT_VERSION="wasm-opt version 133 (version_133)" \
    FAKE_WASM_OPT_CALLS="$wasm_opt_calls" \
    PLANRS_WASM_CACHE_DIR="$tmp/wasm-opt-cache" \
    bash "$wt_a/scripts/session-build.sh" wasm --release --no-cache 2>&1
)
assert_eq "modern wasm-opt 133 was invoked" "$(wc -l <"$wasm_opt_calls" | tr -d ' ')" "1"
assert_eq "modern wasm-opt writes optimized output" "$(cat "$wt_a/web/src/wasm/planrs_bg.wasm")" "optimized-wasm"
mkdir -p "$wt_a/web/node_modules" "$wt_a/web/patches"
printf '{"name":"web"}\n' >"$wt_a/web/package.json"
printf 'lock-v1\n' >"$wt_a/web/bun.lock"
printf 'patch-v1\n' >"$wt_a/web/patches/a.patch"

bun_calls="$tmp/bun-calls"
: >"$bun_calls"
printf '#!/usr/bin/env bash\necho "$@" >> "%s"\nmkdir -p node_modules\n' "$bun_calls" >"$fake_bin/bun"
chmod +x "$fake_bin/bun"
touch -d "10 seconds ago" "$wt_a/web/node_modules"
PATH="$fake_bin:/usr/bin:/bin" bash "$wt_a/scripts/web-install.sh"
assert_eq "web-install ran once" "$(wc -l <"$bun_calls" | tr -d ' ')" "1"
assert_contains "web-install uses --prefer-offline" "$(cat "$bun_calls")" "--prefer-offline"
PATH="$fake_bin:/usr/bin:/bin" bash "$wt_a/scripts/web-install.sh"
assert_eq "web-install cached skip" "$(wc -l <"$bun_calls" | tr -d ' ')" "1"
printf 'lock-v2\n' >"$wt_a/web/bun.lock"
PATH="$fake_bin:/usr/bin:/bin" bash "$wt_a/scripts/web-install.sh"
assert_eq "web-install re-ran on lockfile change" "$(wc -l <"$bun_calls" | tr -d ' ')" "2"

if ((fail)); then
  exit 1
fi
echo "worktree-target.test.sh: ok"
