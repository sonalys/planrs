#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
export LC_ALL=C

fail=0
error() {
  printf 'check-fixtures: %s\n' "$*" >&2
  fail=1
}
append_only="${FIXTURES_APPEND_ONLY:-1}"
if [[ -n ${FIXTURES_BASE:-} ]]; then
  base_ref="$FIXTURES_BASE"
elif git rev-parse --verify --quiet "refs/heads/develop^{commit}" >/dev/null 2>&1; then
  base_ref="develop"
else
  base_ref="main"
fi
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
    return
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
expression_dirs=(fixtures/expression/v*/)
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
