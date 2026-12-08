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
#                              [--no-cache] [--dry-run]
#   scripts/check-cache.sh status [--base REF] [--all]
#   scripts/check-cache.sh key <check>
#   scripts/check-cache.sh clear

set -euo pipefail

CACHE_SCHEMA="v1"

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"

ALL_CHECKS=(
  spec-check
  wire-check
  fmt-check
  machete
  clippy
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

# WASM-bound Rust pathspecs (mirrors scripts/session-build.sh and src/lib.rs).
WASM_RUST_SPECS=(
  Cargo.toml
  Cargo.lock
  .cargo
  src
  ':(exclude)src/main.rs'
  ':(exclude)src/adapters.rs'
  ':(exclude)src/adapters'
  ':(exclude)src/controller.rs'
  ':(exclude)src/controller'
  ':(exclude)src/oidc.rs'
  ':(exclude)src/oidc'
  ':(exclude)src/plugins.rs'
  ':(exclude)src/plugins'
  ':(exclude)src/ports.rs'
  ':(exclude)src/ports'
  ':(exclude)src/seed.rs'
  ':(exclude)src/seed'
  ':(exclude)src/telemetry.rs'
  ':(exclude)src/telemetry'
  ':(exclude,glob)src/**/*.md'
  crates
  ':(exclude,glob)crates/**/*.md'
  ':(exclude,glob)crates/*/tests/**'
  ':(exclude)crates/planrs-plugins/src'
  ':(exclude)crates/planrs-link-preview/src'
)

# Compute a deterministic SHA-256 cache key for a single check.
check_key() {
  local check=$1
  {
    printf 'schema=%s\ncheck=%s\n' "$CACHE_SCHEMA" "$check"
    case "$check" in
      spec-check)
        printf 'jq=%s\n' "$(jq --version 2>/dev/null || echo none)"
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
          src/controller/ws_protocol.rs \
          web/src/lib/api/wsProtocol.ts \
          web/src/lib/api/wire.vectors.json \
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
          README.md web/src/lib/api/wire.vectors.json
        ;;
      test)
        printf 'rustc=%s\n' "$(rustc --version --verbose 2>/dev/null || echo none)"
        printf 'RUSTFLAGS=%s\n' "${RUSTFLAGS:-}"
        # Keep PostgreSQL-enabled test passes distinct from non-PG runs.
        printf 'has_planrs_pg=%s\n' "$([[ -n ${PLANRS_TEST_DATABASE_URL:-} ]] && echo 1 || echo 0)"
        printf 'has_authz_pg=%s\n' "$([[ -n ${AUTHZ_POSTGRES_URL:-} ]] && echo 1 || echo 0)"
        hash_pathspecs \
          Cargo.toml Cargo.lock .cargo \
          src crates tests migrations wit fixtures \
          plugins/index plugins/published plugins/fixture/dist \
          README.md web/src/lib/api/wire.vectors.json
        ;;
      install-test)
        printf 'INSTALL_SHELL=%s\n' "${INSTALL_SHELL:-}"
        hash_pathspecs scripts/install.sh scripts/install.test.sh compose.yaml
        ;;
      script-test)
        printf 'bash=%s\n' "${BASH_VERSION:-unknown}"
        hash_pathspecs \
          scripts/worktree-target.sh \
          scripts/worktree-env.sh \
          scripts/cargo \
          scripts/session-build.sh \
          scripts/web-install.sh \
          scripts/check-cache.sh \
          scripts/merge-queue.sh \
          scripts/worktree-target.test.sh \
          scripts/check-cache.test.sh \
          scripts/merge-queue.test.sh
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
          web/vite.config.ts web/svelte.config.js \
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

  while IFS= read -r file; do
    [[ -n $file ]] || continue
    any=1
    case "$file" in
      *.spec.md | docs/* | AGENTS.md | scripts/check-specs.sh | scripts/check-fixtures.sh | scripts/check-fixtures.test.sh)
        add_checks spec-check
        ;;
      README.md)
        add_checks spec-check clippy test
        ;;
      fixtures/*)
        add_checks spec-check clippy test web-test
        ;;
      src/controller/websocket.protocol | scripts/wire-codegen.mjs)
        add_checks wire-check fmt-check clippy test web-check web-lint web-test web-build
        ;;
      src/controller/ws_protocol.rs)
        add_checks wire-check fmt-check clippy machete test
        ;;
      web/src/lib/api/wsProtocol.ts)
        add_checks wire-check web-check web-lint web-cache web-deadcode web-test web-build
        ;;
      web/src/lib/api/wire.vectors.json)
        add_checks wire-check clippy test web-check web-lint web-cache web-deadcode web-test web-build
        ;;
      web/biome.jsonc | web/package.json | web/bun.lock)
        add_checks wire-check web-check web-lint web-cache web-deadcode web-test web-build
        ;;
      web/*)
        add_checks web-check web-lint web-cache web-deadcode web-test web-build
        ;;
      clippy.toml)
        add_checks clippy
        ;;
      rustfmt.toml | .rustfmt.toml)
        add_checks fmt-check
        ;;
      src/main.rs | src/adapters.rs | src/adapters/* | src/controller.rs | src/controller/* | \
      src/oidc.rs | src/oidc/* | src/plugins.rs | src/plugins/* | src/ports.rs | src/ports/* | \
      src/seed.rs | src/seed/* | src/telemetry.rs | src/telemetry/* | \
      crates/planrs-plugins/src/* | crates/planrs-plugins/tests/* | \
      crates/planrs-link-preview/src/* | crates/planrs-link-preview/tests/* | \
      migrations/* | wit/* | tests/* | \
      plugins/index/* | plugins/published/* | plugins/fixture/dist/*)
        add_checks fmt-check clippy machete test
        ;;
      Cargo.toml | Cargo.lock | .cargo/* | src/* | crates/*)
        add_checks fmt-check clippy machete test web-check web-test web-build
        ;;
      scripts/install.sh | scripts/install.test.sh | compose.yaml)
        add_checks install-test
        ;;
      scripts/session-build.sh | scripts/web-install.sh)
        add_checks script-test web-check web-test web-build
        ;;
      scripts/worktree-target.sh | scripts/worktree-env.sh | scripts/cargo | \
      scripts/check-cache.sh | scripts/merge-queue.sh | \
      scripts/worktree-target.test.sh | scripts/check-cache.test.sh | scripts/merge-queue.test.sh)
        add_checks script-test
        ;;
      scripts/agent-env.sh | scripts/agent-session.sh | scripts/agent-lsp*.sh | \
      scripts/setup-agent-lsp.sh | scripts/check-agent-lsp.mjs | scripts/agent-debugger.mjs | \
      .opencode/*)
        add_checks script-test
        ;;
      Dockerfile | .dockerignore | .gitea/* | .gitignore | .gitattributes | plugins/*)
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

execute_check() {
  local check=$1
  if [[ -n ${PLANRS_CHECK_RUNNER:-} ]]; then
    "$PLANRS_CHECK_RUNNER" "$check"
    return $?
  fi
  # Ensure web-check has WASM bindings when needed before invoking svelte-check.
  if [[ $check == web-check || $check == web-build ]]; then
    bash "$root/scripts/web-install.sh"
    bash "$root/scripts/session-build.sh" wasm --if-stale
  fi
  make --no-print-directory -C "$root" "$check"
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

  local hits=0 ran=0 key entry t0 t1 elapsed_ms
  for c in "${checks[@]}"; do
    key=$(check_key "$c")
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

    printf 'check-cache: RUN  %-14s (%s)\n' "$c" "${key:0:12}"
    t0=$(date +%s%3N)
    execute_check "$c"
    t1=$(date +%s%3N)
    elapsed_ms=$((t1 - t0))
    ran=$((ran + 1))
    store_cache_hit "$cdir" "$c" "$key" "$elapsed_ms"
    printf 'check-cache: PASS %-14s (%s, %dms)\n' "$c" "${key:0:12}" "$elapsed_ms"
  done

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
