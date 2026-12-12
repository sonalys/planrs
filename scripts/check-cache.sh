#!/usr/bin/env bash
# Content-addressed check cache and affected-path check runner (DR-0080).
#
# Maps changed files to only the checks they can affect, and caches passing
# check results by a SHA-256 of each check's exact input files, relevant tool
# versions, and environment knobs. Only passing runs are cached, and working
# tree contents (including untracked non-ignored files) are hashed directly so
# stale or dirty states never produce false cache hits.
#
# Usage:
#   scripts/check-cache.sh affected [--base REF]
#   scripts/check-cache.sh run [--base REF] [--checks c1,c2,...] [--all]
#                              [--no-cache] [--serial] [--dry-run]
#   scripts/check-cache.sh status [--base REF] [--all]
#   scripts/check-cache.sh key <check>
#   scripts/check-cache.sh clear

set -euo pipefail

CACHE_SCHEMA="v3"

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"

ALL_CHECKS=(
  spec-check
  wire-check
  fmt-check
  machete
  clippy
  clippy-wasm
  install-test
  script-test
  web-check
  web-lint
  web-cache
  web-deadcode
  test
  web-test
  web-build
)

usage() {
  sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

is_known_check() {
  local want=$1 c
  for c in "${ALL_CHECKS[@]}"; do
    [[ $c == "$want" ]] && return 0
  done
  return 1
}

cache_dir() {
  if [[ -n ${PLANRS_CHECK_CACHE_DIR:-} ]]; then
    printf '%s\n' "$PLANRS_CHECK_CACHE_DIR"
    return 0
  fi
  bash "$root/scripts/worktree-target.sh" --check-cache-dir 2>/dev/null || true
}

# List existing tracked + untracked non-ignored files matching git pathspecs.
list_files() {
  local f
  while IFS= read -r f; do
    [[ -n $f && -f $f ]] && printf '%s\n' "$f"
  done < <(git ls-files --cached --others --exclude-standard -- "$@" 2>/dev/null | LC_ALL=C sort -u)
}

# Hash file contents for the given git pathspecs (relative path + SHA-256).
hash_pathspecs() {
  local files
  files=$(list_files "$@")
  if [[ -n $files ]]; then
    printf '%s\n' "$files" | xargs -d '\n' -r sha256sum
  fi
}

# WASM-bound workspace crates (DR-0081).
# Kept in lockstep with Makefile, scripts/session-build.sh,
# .gitea/workflows/ci.yml, and Dockerfile (enforced by script-test).
WASM_CRATES=(
  authz
  planrs-api
  planrs-auth
  planrs-automation
  planrs-crdt
  planrs-local-graphql
  planrs-richtext
  planrs-wasm
)

# WASM-bound Rust pathspecs (mirrors scripts/session-build.sh).
WASM_RUST_SPECS=(
  Cargo.toml
  Cargo.lock
  .cargo
)
for _crate in "${WASM_CRATES[@]}"; do
  WASM_RUST_SPECS+=(
    "crates/$_crate"
    ":(exclude,glob)crates/$_crate/**/*.md"
    ":(exclude,glob)crates/$_crate/tests/**"
  )
done
unset _crate

# Compute a deterministic SHA-256 cache key for a single check.
check_key() {
  local check=$1
  {
    printf 'schema=%s\ncheck=%s\n' "$CACHE_SCHEMA" "$check"
    case "$check" in
      spec-check)
        printf 'jq=%s\n' "$(jq --version 2>/dev/null || echo none)"
        local append_only="${FIXTURES_APPEND_ONLY:-1}"
        local fixtures_base="${FIXTURES_BASE:-main}"
        printf 'FIXTURES_APPEND_ONLY=%s\n' "$append_only"
        if [[ $append_only != 0 ]]; then
          printf 'fixtures_base_tree=%s\n' "$(git rev-parse --verify --quiet "${fixtures_base}:fixtures" 2>/dev/null || echo none)"
        fi
        # Include the full file path list (not contents) so deleting any file
        # referenced by a Markdown link invalidates spec-check.
        printf -- '---paths---\n'
        git ls-files --cached --others --exclude-standard | LC_ALL=C sort
        printf -- '---files---\n'
        hash_pathspecs \
          '*.md' ':(glob)**/*.md' \
          fixtures \
          scripts/check-specs.sh \
          scripts/check-fixtures.sh \
          scripts/check-fixtures.test.sh
        ;;
      wire-check)
        printf 'bun=%s\n' "$(bun --version 2>/dev/null || echo none)"
        printf 'rustfmt=%s\n' "$(rustfmt --version 2>/dev/null || echo none)"
        hash_pathspecs \
          src/controller/websocket.protocol \
          scripts/wire-codegen.mjs \
          src/controller/ws_messages.rs \
          web/src/lib/api/wire.ts \
          web/src/test/wireCodec.ts \
          web/biome.jsonc \
          web/package.json \
          web/bun.lock
        ;;
      fmt-check)
        printf 'rustfmt=%s\n' "$(rustfmt --version 2>/dev/null || echo none)"
        hash_pathspecs Cargo.toml src crates tests rustfmt.toml .rustfmt.toml
        ;;
      machete)
        printf 'machete=%s\n' "$(cargo machete --version 2>/dev/null || echo none)"
        hash_pathspecs Cargo.toml Cargo.lock src crates tests
        ;;
      clippy)
        printf 'rustc=%s\n' "$(rustc --version --verbose 2>/dev/null || echo none)"
        printf 'clippy=%s\n' "$(cargo clippy --version 2>/dev/null || echo none)"
        printf 'RUSTFLAGS=%s\n' "${RUSTFLAGS:-}"
        hash_pathspecs \
          Cargo.toml Cargo.lock .cargo clippy.toml \
          src crates tests migrations wit fixtures \
          plugins/index plugins/published plugins/fixture/dist \
          themes \
          README.md web/src/lib/api/wire.vectors.json
        ;;
      clippy-wasm)
        printf 'rustc=%s\n' "$(rustc --version --verbose 2>/dev/null || echo none)"
        printf 'clippy=%s\n' "$(cargo clippy --version 2>/dev/null || echo none)"
        printf 'RUSTFLAGS=%s\n' "${RUSTFLAGS:-}"
        hash_pathspecs clippy.toml "${WASM_RUST_SPECS[@]}"
        ;;
      test)
        printf 'rustc=%s\n' "$(rustc --version --verbose 2>/dev/null || echo none)"
        printf 'RUSTFLAGS=%s\n' "${RUSTFLAGS:-}"
        printf 'PLANRS_FUZZ_ITERATIONS=%s\n' "${PLANRS_FUZZ_ITERATIONS:-}"
        # Keep PostgreSQL-enabled test passes distinct from non-PG runs.
        printf 'has_planrs_pg=%s\n' "$([[ -n ${PLANRS_TEST_DATABASE_URL:-} ]] && echo 1 || echo 0)"
        printf 'has_authz_pg=%s\n' "$([[ -n ${AUTHZ_POSTGRES_URL:-} ]] && echo 1 || echo 0)"
        hash_pathspecs \
          Cargo.toml Cargo.lock .cargo scripts/cargo-test-parallel.sh \
          src crates tests migrations wit fixtures \
          plugins/index plugins/published plugins/fixture/dist \
          themes \
          README.md web/src/lib/api/wire.vectors.json
        ;;
      install-test)
        printf 'INSTALL_SHELL=%s\n' "${INSTALL_SHELL:-}"
        hash_pathspecs scripts/install.sh scripts/install.test.sh compose.yaml
        ;;
      script-test)
        printf 'bash=%s\n' "${BASH_VERSION:-unknown}"
        printf 'bun=%s\n' "$(bun --version 2>/dev/null || echo none)"
        hash_pathspecs \
          Cargo.toml \
          Makefile \
          Dockerfile \
          .gitea/workflows/ci.yml \
          scripts/worktree-target.sh \
          scripts/worktree-env.sh \
          scripts/worktree-new.sh \
          scripts/cargo \
          scripts/cargo-test-parallel.sh \
          scripts/session-build.sh \
          scripts/web-install.sh \
          scripts/check-cache.sh \
          scripts/check-specs.sh \
          scripts/merge-queue.sh \
          scripts/agent-guard-main.sh \
          scripts/worktree-target.test.sh \
          scripts/check-cache.test.sh \
          scripts/merge-queue.test.sh \
          scripts/agent-guard-main.test.sh \
          scripts/agent-env.sh \
          scripts/agent-env.test.sh \
          scripts/agent-session.sh \
          scripts/agent-otel.test.sh \
          web/package.json \
          web/bun.lock \
          web/patches \
          web/svelte.config.js \
          web/tsconfig.app.json \
          web/vite.config.ts \
          web/src/lib/api/swAssets.ts \
          web/scripts/devSessionCookie.ts \
          web/scripts/agent-session.ts \
          web/scripts/agent-shot.mjs \
          web/scripts/agent-env.test.ts \
          web/scripts/agent-otel.ts \
          web/scripts/agent-otel.test.ts \
          web/scripts/agent-otel \
          .agents
        ;;
      web-check)
        printf 'bun=%s\n' "$(bun --version 2>/dev/null || echo none)"
        printf 'rustc=%s\n' "$(rustc --version 2>/dev/null || echo none)"
        hash_pathspecs \
          web/package.json web/bun.lock web/patches \
          web/tsconfig.json web/tsconfig.app.json web/tsconfig.node.json web/tsconfig.scripts.json \
          web/svelte.config.js web/vite.config.ts web/vitest.config.ts web/vitest.browser.config.ts \
          web/scripts web/src ':(exclude)web/src/wasm' ':(exclude,glob)web/**/*.spec.md' \
          scripts/session-build.sh \
          "${WASM_RUST_SPECS[@]}"
        ;;
      web-lint)
        printf 'bun=%s\n' "$(bun --version 2>/dev/null || echo none)"
        hash_pathspecs \
          web/biome.jsonc web/package.json web/bun.lock \
          web/src web/scripts web/public web/.storybook \
          web/vite.config.ts web/vitest.config.ts web/vitest.browser.config.ts web/svelte.config.js \
          ':(exclude)web/src/wasm' ':(exclude,glob)web/**/*.md' ':(exclude,glob)web/**/*.svg'
        ;;
      web-cache)
        printf 'node=%s\n' "$(node --version 2>/dev/null || echo none)"
        hash_pathspecs \
          web/scripts/check-unsafe-json.mjs \
          web/src ':(exclude)web/src/wasm' ':(exclude,glob)web/**/*.spec.md'
        ;;
      web-deadcode)
        printf 'bun=%s\n' "$(bun --version 2>/dev/null || echo none)"
        hash_pathspecs \
          web/knip.json web/package.json web/bun.lock \
          web/tsconfig.json web/tsconfig.app.json web/tsconfig.node.json web/tsconfig.scripts.json \
          web/public web/src ':(exclude)web/src/wasm' ':(exclude,glob)web/**/*.spec.md'
        ;;
      web-test)
        printf 'bun=%s\n' "$(bun --version 2>/dev/null || echo none)"
        printf 'rustc=%s\n' "$(rustc --version 2>/dev/null || echo none)"
        hash_pathspecs \
          web/package.json web/bun.lock web/patches \
          web/vitest.config.ts web/svelte.config.js \
          web/tsconfig.json web/tsconfig.app.json web/tsconfig.node.json web/tsconfig.scripts.json \
          web/public web/src ':(exclude)web/src/wasm' ':(exclude,glob)web/**/*.spec.md' \
          fixtures scripts/session-build.sh \
          "${WASM_RUST_SPECS[@]}"
        ;;
      web-build)
        printf 'bun=%s\n' "$(bun --version 2>/dev/null || echo none)"
        printf 'rustc=%s\n' "$(rustc --version 2>/dev/null || echo none)"
        hash_pathspecs \
          web/package.json web/bun.lock web/patches \
          web/vite.config.ts web/scripts/devSessionCookie.ts web/svelte.config.js \
          web/tsconfig.json web/tsconfig.app.json web/tsconfig.node.json web/tsconfig.scripts.json \
          web/index.html web/public web/src ':(exclude)web/src/wasm' ':(exclude,glob)web/**/*.spec.md' \
          scripts/session-build.sh \
          "${WASM_RUST_SPECS[@]}"
        ;;
      *)
        echo "check-cache: unknown check '$check'" >&2
        return 2
        ;;
    esac
  } | sha256sum | awk '{print $1}'
}

# Collect files changed since $base plus any uncommitted working-tree changes.
changed_files() {
  local base=$1
  {
    if git rev-parse --verify --quiet "$base^{commit}" >/dev/null 2>&1; then
      git diff --name-only "$base...HEAD" 2>/dev/null || true
    fi
    git diff --name-only 2>/dev/null || true
    git diff --cached --name-only 2>/dev/null || true
    git ls-files --others --exclude-standard 2>/dev/null || true
  } | LC_ALL=C sort -u | sed '/^$/d'
}

# True when any file was deleted or renamed relative to $base (committed,
# staged, or unstaged), which can break relative Markdown links (T-M2).
has_deleted_or_renamed_files() {
  local base=$1 found=''
  if git rev-parse --verify --quiet "$base^{commit}" >/dev/null 2>&1; then
    found=$(git diff --diff-filter=DR --name-only "$base...HEAD" 2>/dev/null || true)
    [[ -n $found ]] && return 0
  fi
  found=$(git diff --diff-filter=DR --name-only 2>/dev/null || true)
  [[ -n $found ]] && return 0
  found=$(git diff --cached --diff-filter=DR --name-only 2>/dev/null || true)
  [[ -n $found ]] && return 0
  return 1
}

# Print checks affected by changes relative to $base, in canonical order.
affected_checks() {
  local base=$1
  local -A need=()
  local file any=0

  if ! git rev-parse --verify --quiet "$base^{commit}" >/dev/null 2>&1; then
    printf '%s\n' "${ALL_CHECKS[@]}"
    return 0
  fi

  add_checks() {
    local c
    for c in "$@"; do
      need[$c]=1
    done
  }

  if has_deleted_or_renamed_files "$base"; then
    any=1
    add_checks spec-check
  fi

  while IFS= read -r file; do
    [[ -n $file ]] || continue
    any=1
    case "$file" in
      README.md | plugins/index/README.md | plugins/published/README.md)
        add_checks spec-check clippy test
        ;;
      *.md | docs/* | scripts/check-specs.sh | scripts/check-fixtures.sh | scripts/check-fixtures.test.sh)
        add_checks spec-check
        ;;
      fixtures/*)
        add_checks spec-check clippy test web-test
        ;;
      src/controller/websocket.protocol | scripts/wire-codegen.mjs)
        add_checks wire-check fmt-check clippy test web-check web-lint web-test web-build
        ;;
      src/controller/ws_messages.rs)
        add_checks wire-check fmt-check clippy machete test
        ;;
      web/src/lib/api/wire.ts | web/src/test/wireCodec.ts)
        add_checks wire-check web-check web-lint web-cache web-deadcode web-test web-build
        ;;
      web/src/lib/api/wire.vectors.json)
        add_checks clippy test web-check web-lint web-cache web-deadcode web-test web-build
        ;;
      web/biome.jsonc)
        add_checks wire-check web-check web-lint web-cache web-deadcode web-test web-build
        ;;
      web/package.json | web/bun.lock | web/patches/*)
        add_checks wire-check script-test web-check web-lint web-cache web-deadcode web-test web-build
        ;;
      web/vite.config.ts | web/svelte.config.js | web/tsconfig.app.json | \
      web/src/lib/api/swAssets.ts | web/scripts/devSessionCookie.ts | \
      web/scripts/agent-session.ts | web/scripts/agent-shot.mjs | \
      web/scripts/agent-env.test.ts | web/scripts/agent-otel.ts | \
      web/scripts/agent-otel.test.ts | web/scripts/agent-otel/*)
        add_checks script-test web-check web-lint web-cache web-deadcode web-test web-build
        ;;
      web/*)
        add_checks web-check web-lint web-cache web-deadcode web-test web-build
        ;;
      clippy.toml)
        add_checks clippy clippy-wasm
        ;;
      rustfmt.toml | .rustfmt.toml)
        add_checks fmt-check
        ;;
      src/* | crates/*/tests/* | \
      crates/planrs-plugins/* | crates/planrs-themes/* | crates/planrs-link-preview/* | crates/planrs-net/* | \
      migrations/* | wit/* | tests/* | \
      plugins/index/* | plugins/published/* | plugins/fixture/dist/* | \
      themes/apple-glass/* | themes/index/* | themes/published/*)
        add_checks fmt-check clippy machete test
        ;;
      Cargo.toml)
        add_checks fmt-check clippy clippy-wasm machete script-test test web-check web-test web-build
        ;;
      Cargo.lock | .cargo/* | \
      crates/authz/* | crates/planrs-api/* | crates/planrs-auth/* | \
      crates/planrs-automation/* | crates/planrs-crdt/* | \
      crates/planrs-local-graphql/* | crates/planrs-richtext/* | \
      crates/planrs-wasm/*)
        add_checks fmt-check clippy clippy-wasm machete test web-check web-test web-build
        ;;
      crates/*)
        # Conservative fallback for any newly added crate until classified.
        add_checks fmt-check clippy clippy-wasm machete script-test test web-check web-test web-build
        ;;
      scripts/install.sh | scripts/install.test.sh | compose.yaml)
        add_checks install-test
        ;;
      scripts/session-build.sh | scripts/web-install.sh)
        add_checks script-test web-check web-test web-build
        ;;
      scripts/cargo-test-parallel.sh)
        add_checks script-test test
        ;;
      scripts/worktree-target.sh | scripts/worktree-env.sh | scripts/worktree-new.sh | scripts/cargo | \
      scripts/check-cache.sh | scripts/merge-queue.sh | scripts/agent-guard-main.sh | \
      scripts/worktree-target.test.sh | scripts/check-cache.test.sh | scripts/merge-queue.test.sh | \
      scripts/agent-guard-main.test.sh | .agents/*)
        add_checks script-test
        ;;
      scripts/agent-env.sh | scripts/agent-env.test.sh | scripts/agent-session.sh | \
      scripts/agent-otel.test.sh | scripts/agent-debugger.mjs)
        add_checks script-test
        ;;
      Dockerfile | .gitea/*)
        add_checks spec-check script-test
        ;;
      .dockerignore | .gitignore | .gitattributes | plugins/*)
        add_checks spec-check
        ;;
      *)
        # Conservative fallback for Makefile or any unrecognized root file.
        add_checks "${ALL_CHECKS[@]}"
        ;;
    esac
  done < <(changed_files "$base")

  ((any)) || return 0
  local c
  for c in "${ALL_CHECKS[@]}"; do
    [[ -n ${need[$c]:-} ]] && printf '%s\n' "$c"
  done
}

# Global state for parallel lane cleanup (kept at script scope so EXIT trap
# never trips `set -u` after a function returns).
lane_tmp_dir=''
web_deps_ready=0
wasm_ready=0

cleanup_lane_tmp() {
  if [[ -n ${lane_tmp_dir:-} && -d $lane_tmp_dir ]]; then
    rm -rf -- "$lane_tmp_dir"
  fi
}

check_lane() {
  case "$1" in
    fmt-check | machete | clippy | test) printf 'rust\n' ;;
    clippy-wasm) printf 'wasm\n' ;;
    web-check | web-lint | web-cache | web-deadcode | web-test | web-build) printf 'web\n' ;;
    *) printf 'misc\n' ;;
  esac
}

execute_check() {
  local check=$1
  if [[ -n ${PLANRS_CHECK_RUNNER:-} ]]; then
    "$PLANRS_CHECK_RUNNER" "$check"
    return $?
  fi
  # Ensure web-check/web-build/web-test have web deps & WASM bindings when running.
  case "$check" in
    web-check | web-test | web-build)
      if ((web_deps_ready == 0)); then
        bash "$root/scripts/web-install.sh"
        web_deps_ready=1
      fi
      if ((wasm_ready == 0)); then
        bash "$root/scripts/session-build.sh" wasm --if-stale
        wasm_ready=1
      fi
      ;;
  esac
  case "$check" in
    clippy)
      make --no-print-directory -C "$root" clippy-native
      ;;
    *)
      make --no-print-directory -C "$root" "$check"
      ;;
  esac
}

run_one_check() {
  local cdir=$1 c=$2 key=$3 status_fd=${4:-1} log_file=${5:-}
  local t0 t1 elapsed_ms rc=0
  printf 'check-cache: RUN  %-14s (%s)\n' "$c" "${key:0:12}" >&"$status_fd"
  t0=$(date +%s%3N)
  if [[ -n $log_file ]]; then
    execute_check "$c" >"$log_file" 2>&1 || rc=$?
  else
    execute_check "$c" || rc=$?
  fi
  t1=$(date +%s%3N)
  elapsed_ms=$((t1 - t0))
  if ((rc != 0)); then
    printf 'check-cache: FAIL %-14s (%s, %dms, exit=%d)\n' "$c" "${key:0:12}" "$elapsed_ms" "$rc" >&"$status_fd"
    if [[ -n $log_file && -s $log_file ]]; then
      printf -- '--- output of %s ---\n' "$c" >&2
      cat "$log_file" >&2
      printf -- '--- end %s ---\n' "$c" >&2
    fi
    return "$rc"
  fi
  store_cache_hit "$cdir" "$c" "$key" "$elapsed_ms"
  printf 'check-cache: PASS %-14s (%s, %dms)\n' "$c" "${key:0:12}" "$elapsed_ms" >&"$status_fd"
  if [[ -n $log_file && ${PLANRS_CHECK_VERBOSE:-0} == 1 && -s $log_file ]]; then
    cat "$log_file" >&"$status_fd"
  fi
}

store_cache_hit() {
  local cdir=$1 check=$2 key=$3 elapsed_ms=$4
  [[ -n $cdir ]] || return 0
  mkdir -p "$cdir/$check" 2>/dev/null || return 0
  [[ -w "$cdir/$check" ]] || return 0
  local file="$cdir/$check/$key.ok"
  local tmp="$cdir/$check/.tmp.$key.$$"
  {
    printf 'check=%s\n' "$check"
    printf 'key=%s\n' "$key"
    printf 'timestamp=%s\n' "$(date -Is)"
    printf 'duration_ms=%s\n' "$elapsed_ms"
    printf 'head=%s\n' "$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
    printf 'worktree=%s\n' "$root"
  } >"$tmp"
  mv -f "$tmp" "$file"
}

cmd_affected() {
  local base=main
  while (($#)); do
    case $1 in
      --base)
        base=${2:?--base needs a git ref}
        shift
        ;;
      *)
        echo "check-cache: unknown option $1" >&2
        exit 2
        ;;
    esac
    shift
  done
  affected_checks "$base"
}

cmd_run() {
  local base=main all=0 no_cache=0 dry_run=0 explicit=''
  local parallel="${PLANRS_CHECK_PARALLEL:-1}"
  while (($#)); do
    case $1 in
      --base)
        base=${2:?--base needs a git ref}
        shift
        ;;
      --checks)
        explicit=${2:?--checks needs a comma-separated list}
        shift
        ;;
      --all) all=1 ;;
      --no-cache) no_cache=1 ;;
      --serial) parallel=0 ;;
      --dry-run) dry_run=1 ;;
      *)
        echo "check-cache: unknown option $1" >&2
        exit 2
        ;;
    esac
    shift
  done

  local checks=() c
  if [[ -n $explicit ]]; then
    IFS=',' read -ra checks <<<"$explicit"
    for c in "${checks[@]}"; do
      if ! is_known_check "$c"; then
        echo "check-cache: unknown check '$c'" >&2
        exit 2
      fi
    done
  elif ((all)); then
    checks=("${ALL_CHECKS[@]}")
  else
    mapfile -t checks < <(affected_checks "$base")
  fi

  if ((${#checks[@]} == 0)); then
    echo "check-cache: no affected checks (base: $base)"
    return 0
  fi

  local cdir
  cdir=$(cache_dir)

  local hits=0 ran=0 key entry
  local -A key_of=()
  local -a misses=()
  local -a rust_lane=() wasm_lane=() web_lane=() misc_lane=()
  local needs_web_deps=0

  for c in "${checks[@]}"; do
    key=$(check_key "$c")
    key_of[$c]=$key
    entry=""
    [[ -n $cdir ]] && entry="$cdir/$c/$key.ok"

    if ((no_cache == 0)) && [[ -n $entry && -f $entry ]]; then
      hits=$((hits + 1))
      touch "$entry" 2>/dev/null || true
      printf 'check-cache: HIT  %-14s (%s)\n' "$c" "${key:0:12}"
      continue
    fi

    if ((dry_run)); then
      printf 'check-cache: MISS %-14s (%s) [dry-run]\n' "$c" "${key:0:12}"
      ran=$((ran + 1))
      continue
    fi

    misses+=("$c")
    case "$(check_lane "$c")" in
      rust) rust_lane+=("$c") ;;
      wasm) wasm_lane+=("$c") ;;
      web) web_lane+=("$c") ;;
      misc) misc_lane+=("$c") ;;
    esac
    case "$c" in
      wire-check | script-test | web-lint | web-cache | web-deadcode | web-check | web-test | web-build)
        needs_web_deps=1
        ;;
    esac
  done

  if ((dry_run)); then
    printf 'check-cache: ok (%d check(s): %d cached, %d run)\n' "${#checks[@]}" "$hits" "$ran"
    return 0
  fi

  if ((${#misses[@]} == 0)); then
    printf 'check-cache: ok (%d check(s): %d cached, %d run)\n' "${#checks[@]}" "$hits" "$ran"
    return 0
  fi

  local active_lanes=0
  ((${#rust_lane[@]} > 0)) && active_lanes=$((active_lanes + 1))
  ((${#wasm_lane[@]} > 0)) && active_lanes=$((active_lanes + 1))
  ((${#web_lane[@]} > 0)) && active_lanes=$((active_lanes + 1))
  ((${#misc_lane[@]} > 0)) && active_lanes=$((active_lanes + 1))

  if [[ $parallel == 0 || $active_lanes -le 1 ]]; then
    for c in "${misses[@]}"; do
      run_one_check "$cdir" "$c" "${key_of[$c]}"
      ran=$((ran + 1))
    done
    printf 'check-cache: ok (%d check(s): %d cached, %d run)\n' "${#checks[@]}" "$hits" "$ran"
    return 0
  fi

  # Sync web node_modules once up front (~170ms when warm) so web and wire-check
  # never race bun install; WASM builds run inside the web lane in its own
  # wasm-target subdir so rust and misc lanes start immediately.
  if [[ -z ${PLANRS_CHECK_RUNNER:-} ]] && ((needs_web_deps)); then
    bash "$root/scripts/web-install.sh"
    web_deps_ready=1
  fi

  lane_tmp_dir=$(mktemp -d "${TMPDIR:-/tmp}/planrs-check-lanes.XXXXXX")
  trap cleanup_lane_tmp EXIT

  # Stream live RUN/PASS/FAIL lines on fd 3 while buffering per-check output.
  exec 3>&1

  local -a lane_names=() lane_pids=() lane_logs=()
  spawn_lane() {
    local name=$1
    shift
    local log="$lane_tmp_dir/$name.err"
    (
      set -euo pipefail
      local item item_log
      for item in "$@"; do
        item_log="$lane_tmp_dir/${name}-${item}.log"
        run_one_check "$cdir" "$item" "${key_of[$item]}" 3 "$item_log"
      done
    ) 2>"$log" &
    lane_names+=("$name")
    lane_pids+=("$!")
    lane_logs+=("$log")
  }

  printf 'check-cache: running %d lane(s) in parallel (%d check(s) to run)\n' "$active_lanes" "${#misses[@]}"
  ((${#misc_lane[@]} > 0)) && spawn_lane misc "${misc_lane[@]}"
  ((${#web_lane[@]} > 0)) && spawn_lane web "${web_lane[@]}"
  ((${#wasm_lane[@]} > 0)) && spawn_lane wasm "${wasm_lane[@]}"
  ((${#rust_lane[@]} > 0)) && spawn_lane rust "${rust_lane[@]}"

  local failed=0 i rc
  for ((i = 0; i < ${#lane_pids[@]}; i++)); do
    rc=0
    wait "${lane_pids[$i]}" || rc=$?
    if ((rc != 0)); then
      failed=$rc
      if [[ -s ${lane_logs[$i]} ]]; then
        cat "${lane_logs[$i]}" >&2
      fi
    fi
  done

  exec 3>&-
  cleanup_lane_tmp
  lane_tmp_dir=''
  trap - EXIT

  if ((failed != 0)); then
    return "$failed"
  fi

  ran=${#misses[@]}
  printf 'check-cache: ok (%d check(s): %d cached, %d run)\n' "${#checks[@]}" "$hits" "$ran"
}

cmd_status() {
  local base=main all=0
  while (($#)); do
    case $1 in
      --base)
        base=${2:?--base needs a git ref}
        shift
        ;;
      --all) all=1 ;;
      *)
        echo "check-cache: unknown option $1" >&2
        exit 2
        ;;
    esac
    shift
  done

  local cdir
  cdir=$(cache_dir)
  echo "cache_dir: ${cdir:-<unavailable>}"
  if [[ -n $cdir && -d $cdir ]]; then
    echo "entries: $(find "$cdir" -type f -name '*.ok' 2>/dev/null | wc -l)"
  else
    echo "entries: 0"
  fi

  local checks=() c key state
  if ((all)); then
    checks=("${ALL_CHECKS[@]}")
  else
    mapfile -t checks < <(affected_checks "$base")
    if ((${#checks[@]} == 0)); then
      echo "affected (vs $base): none"
      return 0
    fi
  fi

  for c in "${checks[@]}"; do
    key=$(check_key "$c")
    state="MISS"
    if [[ -n $cdir && -f "$cdir/$c/$key.ok" ]]; then
      state="HIT"
    fi
    printf '  %-14s %-4s %s\n' "$c" "$state" "${key:0:12}"
  done
}

cmd_clear() {
  local cdir
  cdir=$(cache_dir)
  if [[ -z $cdir || ! -d $cdir ]]; then
    echo "check-cache: nothing to clear"
    return 0
  fi
  if [[ $cdir != */planrs-check-cache && -z ${PLANRS_CHECK_CACHE_DIR:-} ]]; then
    echo "check-cache: refusing to clear unexpected path $cdir" >&2
    return 1
  fi
  rm -rf -- "$cdir"
  echo "check-cache: cleared $cdir"
}

case "${1:-}" in
  affected)
    shift
    cmd_affected "$@"
    ;;
  run)
    shift
    cmd_run "$@"
    ;;
  status)
    shift
    cmd_status "$@"
    ;;
  key)
    shift
    [[ $# -eq 1 ]] || { echo "usage: scripts/check-cache.sh key <check>" >&2; exit 2; }
    is_known_check "$1" || { echo "check-cache: unknown check '$1'" >&2; exit 2; }
    check_key "$1"
    ;;
  clear)
    cmd_clear
    ;;
  -h | --help | '')
    usage
    ;;
  *)
    echo "check-cache: unknown command '$1'" >&2
    usage >&2
    exit 2
    ;;
esac
