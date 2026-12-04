#!/usr/bin/env bash
# Check the frozen rich-text fixtures (DR-0068 (i)) against their hash
# manifests. For each version directory fixtures/rich-text/v*/:
# - MANIFEST.sha256 exists and every line is "<sha256>  <file>";
# - every listed file exists and has its hash;
# - every file of the directory but the manifest is listed.
# The fixtures and the manifest are written by the crate:
#   UPDATE_RICHTEXT_FIXTURES=1 scripts/cargo test -p planrs-richtext --test fixtures
# Called from scripts/check-specs.sh, so `make spec-check` runs it.
set -euo pipefail

cd "$(dirname "$0")/.."
export LC_ALL=C

fail=0
error() {
  printf 'check-fixtures: %s\n' "$*" >&2
  fail=1
}

shopt -s nullglob
dirs=(fixtures/rich-text/v*/)
if ((${#dirs[@]} == 0)); then
  error "no fixtures/rich-text/v*/ directory"
fi

files=0
for dir in "${dirs[@]}"; do
  dir="${dir%/}"
  manifest="$dir/MANIFEST.sha256"
  if [[ ! -f "$manifest" ]]; then
    error "$manifest is missing"
    continue
  fi

  if grep -qvE '^[0-9a-f]{64}  [^/]+$' "$manifest"; then
    error "$manifest: a line is not '<sha256>  <file>'"
  fi

  if ! (cd "$dir" && sha256sum --check --quiet --strict MANIFEST.sha256) >&2; then
    error "$manifest: a file and its hash disagree, or a listed file is missing"
  fi

  while IFS= read -r unlisted; do
    if [[ -n "$unlisted" ]]; then
      error "$dir/$unlisted is not listed in $manifest"
    fi
  done < <(
    comm -13 \
      <(sed -E 's/^[0-9a-f]{64}  //' "$manifest" | sort) \
      <(find "$dir" -mindepth 1 -maxdepth 1 -type f ! -name MANIFEST.sha256 -printf '%f\n' | sort)
  )

  if find "$dir" -mindepth 1 ! -type f | grep -q .; then
    error "$dir holds something other than files"
  fi

  # ---------------------------------------------------------------------
  # APPEND-ONLY CHECK: NOT YET (DR-0068 (i), package 5).
  # From package 5, where conformance is first tested, this check also
  # fails when an entry of the manifest on `main` changed or went, so the
  # manifest is append-only against `main`. Until then fixtures may change
  # as the adapter is made to conform. Package 5 adds, here:
  #   git show "main:$manifest" | while IFS= read -r entry; do
  #     grep -qxF "$entry" "$manifest" || error "$manifest: '$entry' changed or went"
  #   done
  # ---------------------------------------------------------------------

  files=$((files + $(wc -l < "$manifest")))
done

if ((fail)); then
  printf 'check-fixtures: failed\n' >&2
  exit 1
fi

printf 'check-fixtures: ok (%d directories, %d files)\n' "${#dirs[@]}" "$files"
