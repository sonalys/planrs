#!/usr/bin/env bash
# Check the frozen rich-text fixtures (DR-0068 (i)) against their hash
# manifests. For each version directory fixtures/rich-text/v*/:
# - MANIFEST.sha256 exists and every line is "<sha256>  <file>";
# - every listed file exists and has its hash;
# - every file of the directory but the manifest is listed;
# and no file under fixtures/rich-text/ is untracked (a generated file not
# yet added would pass here and be missing everywhere else).
# From DR-0068 package 5 the manifest is also append-only against a base
# ref (see check_append_only below; disabled until then).
# The fixtures and the manifest are written by the crate:
#   UPDATE_RICHTEXT_FIXTURES=1 scripts/cargo test -p planrs-richtext --test fixtures
# Called from scripts/check-specs.sh, so `make spec-check` runs it.
# The expression format's fixtures (DR-0074 decision 1), each
# fixtures/expression/v*/ directory, get the same manifest checks, but not
# the append-only check until DR-0074 package E4 freezes them; they are
# written by
#   UPDATE_EXPRESSION_FIXTURES=1 scripts/cargo test -p planrs-richtext --test expression_fixtures
set -euo pipefail

cd "$(dirname "$0")/.."
export LC_ALL=C

fail=0
error() {
  printf 'check-fixtures: %s\n' "$*" >&2
  fail=1
}

# -----------------------------------------------------------------------
# APPEND-ONLY CHECK: DISABLED UNTIL DR-0068 PACKAGE 5.
# Package 5, where conformance is first tested, sets `append_only=1`: from
# then on an entry of a manifest on the base ref (`main`) must still be in
# the manifest here, unchanged, so a frozen fixture never changes or goes.
# Until then fixtures may change as the adapter is made to conform.
# FIXTURES_APPEND_ONLY=1 runs the check now (to test it); FIXTURES_BASE
# names another base ref. A CI checkout must fetch the base ref
# (`git fetch origin main:main`): a missing one fails, never passes. The
# check of names.json needs jq.
# -----------------------------------------------------------------------
# TODO(DR-0068 package 5): in CI, compare against a fetched origin/main
# (`git fetch origin main` in the job, FIXTURES_BASE=origin/main): the
# checkout holds no local `main`, and a missing base fails.
append_only="${FIXTURES_APPEND_ONLY:-0}"
base_ref="${FIXTURES_BASE:-main}"

# Whether names.json on the base is kept in the one here, so a new
# element, attribute, mark, kind, root, or rule is additive (DR-0068 (i))
# and anything else, a change of meaning, fails:
# - `elements`, each element's `attributes`, `marks`, `excludes`,
#   `kinds`, `holdsMeans`, `roots`, `depth`, and the top level may gain
#   keys; every key of the base must stay;
# - a listed mark stays exactly as the base lists it, its `keys` included:
#   a mark's value is complete, so a new key, even a nullable one, would
#   make every stored value of that mark not canonical (decided after
#   package 2e's review, reversing 2d's);
# - a new key of `excludes` names a mark the base does not list: an
#   exclusion between two marks the base lists would change what stored
#   runs mean;
# - a new attribute of an element the base lists is optional: neither
#   `required` nor `alwaysStored`, so what is stored without it stays
#   canonical;
# - an attribute's descriptor stays exactly equal, but its `oneOf` may
#   grow (the base's values a subset, in any order: the list is no order
#   of meaning); a new constraint key (`oneOf`, `pattern`, `min`, ...) on
#   it fails;
# - each element's keys but `attributes` (`kind`, `holds`), each entry of
#   `excludes`, `kinds`, `holdsMeans`, and `depth`, and every other
#   top-level value (`escapes`, `order`, `reserved`, ...) stay exactly
#   equal; a root's `holds` may grow (a subset, in any order), its other
#   keys equal;
# - the marks of the base's `markOrder` keep their order (a new mark may be
#   placed among them), and the base's `contentRules` stay the first rules
#   (a new rule is appended).
names_kept() {
  jq -n --argjson base "$1" --argjson now "$2" '
    def subset($b; $n): ($n | type) == "array" and all($b[]; . as $x | any($n[]; . == $x));
    def attr_kept($b; $n):
      ($n | type) == "object"
      and ($b | del(.oneOf)) == ($n | del(.oneOf))
      and (if ($b | has("oneOf")) then ($n | has("oneOf")) and subset($b.oneOf; $n.oneOf)
           else ($n | has("oneOf") | not) end);
    def element_kept($b; $n):
      ($n | type) == "object"
      and ($b | del(.attributes)) == ($n | del(.attributes))
      and (($n.attributes // {}) | type) == "object"
      and all(($b.attributes // {}) | keys[];
        . as $a | ($n.attributes | has($a)) and attr_kept($b.attributes[$a]; $n.attributes[$a]))
      and all(($n.attributes // {}) | keys[] | select(. as $a | ($b.attributes // {}) | has($a) | not);
        . as $a | $n.attributes[$a].required == false and $n.attributes[$a].alwaysStored == false);
    def root_kept($b; $n):
      ($n | type) == "object"
      and ($b | del(.holds)) == ($n | del(.holds))
      and subset($b.holds // []; $n.holds // []);
    def entries_kept($b; $n):
      ($n | type) == "object" and all($b | keys[]; . as $k | ($n | has($k)) and $b[$k] == $n[$k]);
    ($now | type) == "object"
    and all($base | keys[]; . as $k | $now | has($k))
    and all(($base.elements // {}) | keys[];
      . as $e | (($now.elements // {}) | has($e)) and element_kept($base.elements[$e]; $now.elements[$e]))
    and entries_kept($base.marks // {}; $now.marks // {})
    and entries_kept($base.excludes // {}; $now.excludes // {})
    and all(($now.excludes // {}) | keys[] | select(. as $k | ($base.excludes // {}) | has($k) | not);
      . as $k | ($base.marks // {}) | has($k) | not)
    and entries_kept($base.kinds // {}; $now.kinds // {})
    and entries_kept($base.holdsMeans // {}; $now.holdsMeans // {})
    and entries_kept($base.depth // {}; $now.depth // {})
    and all(($base.roots // {}) | keys[];
      . as $r | (($now.roots // {}) | has($r)) and root_kept($base.roots[$r]; $now.roots[$r]))
    and ([($now.markOrder // [])[] | select(. as $m | any(($base.markOrder // [])[]; . == $m))]
         == ($base.markOrder // []))
    and (($now.contentRules // [])[:(($base.contentRules // []) | length)] == ($base.contentRules // []))
    and all($base | keys[]
            | select(IN("elements", "marks", "excludes", "kinds", "holdsMeans", "depth",
                        "roots", "markOrder", "contentRules") | not);
      . as $k | $base[$k] == $now[$k])
  ' | grep -qx true
}

# Every entry of the base's manifest of $1 is in the manifest here,
# unchanged; names.json, which grows with the vocabulary, is kept instead
# (names_kept).
check_append_only() {
  local dir="$1" manifest="$1/MANIFEST.sha256" base listed entry file
  command -v jq >/dev/null || {
    error "append-only: jq is required"
    return
  }
  if ! base="$(git rev-parse --verify --quiet "${base_ref}^{commit}")"; then
    error "append-only: the base ref '$base_ref' is missing (fetch it, or set FIXTURES_BASE)"
    return
  fi
  if ! git cat-file -e "$base:$dir" 2>/dev/null; then
    return # a version directory new since the base: nothing frozen yet
  fi
  if ! git cat-file -e "$base:$manifest" 2>/dev/null; then
    error "append-only: $dir is on '$base_ref' without its MANIFEST.sha256"
    return
  fi
  if ! listed="$(git show "$base:$manifest")"; then
    error "append-only: cannot read $manifest on '$base_ref'"
    return
  fi
  while IFS= read -r entry; do
    [[ -n "$entry" ]] || continue
    file="${entry#*  }"
    if [[ "$file" == names.json ]]; then
      local was now
      if ! was="$(git show "$base:$dir/names.json")"; then
        error "append-only: cannot read $dir/names.json on '$base_ref'"
      elif ! now="$(cat "$dir/names.json")"; then
        error "append-only: $dir/names.json is missing"
      elif ! names_kept "$was" "$now"; then
        error "append-only: $dir/names.json drops or changes what '$base_ref' lists"
      fi
    elif ! grep -qxF -- "$entry" "$manifest"; then
      error "append-only: $dir/$file changed or went since '$base_ref'"
    fi
  done <<< "$listed"
}

shopt -s nullglob
dirs=(fixtures/rich-text/v*/)
if ((${#dirs[@]} == 0)); then
  error "no fixtures/rich-text/v*/ directory"
fi
# DR-0074: the expression format's directories, checked alike below.
expression_dirs=(fixtures/expression/v*/)
if ((${#expression_dirs[@]} == 0)); then
  error "no fixtures/expression/v*/ directory"
fi
dirs+=("${expression_dirs[@]}")

if ! untracked="$(git ls-files --others --exclude-standard -- fixtures/rich-text)"; then
  error "cannot list the untracked files of fixtures/rich-text"
elif [[ -n "$untracked" ]]; then
  while IFS= read -r file; do
    error "$file is untracked: run \`git add fixtures/rich-text\` (or remove it) before the check"
  done <<< "$untracked"
fi
if ! untracked="$(git ls-files --others --exclude-standard -- fixtures/expression)"; then
  error "cannot list the untracked files of fixtures/expression"
elif [[ -n "$untracked" ]]; then
  while IFS= read -r file; do
    error "$file is untracked: run \`git add fixtures/expression\` (or remove it) before the check"
  done <<< "$untracked"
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

  # Not the expression format's until DR-0074 package E4.
  if [[ "$append_only" == 1 && "$dir" != fixtures/expression/* ]]; then
    check_append_only "$dir"
  fi

  files=$((files + $(wc -l < "$manifest")))
done

if ((fail)); then
  printf 'check-fixtures: failed\n' >&2
  exit 1
fi

printf 'check-fixtures: ok (%d directories, %d files)\n' "${#dirs[@]}" "$files"
