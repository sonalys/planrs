#!/usr/bin/env bash
# Validate the specification system:
# - every spec has a valid status and at least one well-formed requirement ID;
# - requirement IDs are unique and use a registered prefix;
# - every spec and design record is linked from its index;
# - relative Markdown links in hand-written docs resolve.
set -euo pipefail

cd "$(dirname "$0")/.."

fail=0
error() {
  printf 'spec-check: %s\n' "$*" >&2
  fail=1
}

spec_index="docs/specs/README.md"
design_index="docs/design/README.md"

mapfile -t specs < <(
  find . -name '*.spec.md' \
    -not -path './.git/*' \
    -not -path './.worktrees/*' \
    -not -path './target/*' \
    -not -path './.opencode/tools/*' \
    -not -path './web/node_modules/*' \
    -not -path './web/dist/*' \
    -not -path './web/storybook-static/*' \
    -not -path './web/playwright-report/*' \
    -not -path './web/test-results/*' \
    | sort
)
if ((${#specs[@]} == 0)); then
  error "no *.spec.md files found"
fi

ids_file="$(mktemp)"
trap 'rm -f "$ids_file"' EXIT

for spec in "${specs[@]}"; do
  rel="${spec#./}"

  if ! grep -qE '^Status: (draft|proposed|accepted|implemented) \([0-9]{4}-[0-9]{2}-[0-9]{2}\)$|^Status: superseded by .+' "$spec"; then
    error "$rel: missing or invalid 'Status:' line"
  fi

  if ! awk '
    /^## (Acceptance criteria|Verification)/ { found = 1; next }
    found && /^## / { exit 1 }
    found && NF { ok = 1; exit }
    END { exit ok ? 0 : 1 }
  ' "$spec"; then
    error "$rel: missing or empty '## Acceptance criteria' / '## Verification' section"
  fi

  definitions="$(grep -nE '^[[:space:]]*[-*][[:space:]]+\*\*(FR|NFR)-' "$spec" || true)"
  if [[ -z "$definitions" ]]; then
    error "$rel: no requirement definitions (expected '- **FR-AREA-001** ...')"
    continue
  fi

  while IFS= read -r line; do
    if [[ ! "$line" =~ ^[0-9]+:[[:space:]]*[-*][[:space:]]+\*\*(FR|NFR)-[A-Z]+-[0-9]{3}\*\* ]]; then
      error "$rel: malformed requirement definition: $line"
    fi
  done <<< "$definitions"

  grep -E '^[[:space:]]*[-*][[:space:]]+\*\*(FR|NFR)-[A-Z]+-[0-9]{3}\*\*' "$spec" \
    | grep -oE '\*\*(FR|NFR)-[A-Z]+-[0-9]{3}\*\*' \
    | tr -d '*' \
    | sed "s|^|$rel:|" \
    >> "$ids_file" || true
done

if [[ -s "$ids_file" ]]; then
  while IFS= read -r duplicate; do
    where="$(awk -F: -v id="$duplicate" '$2 == id { print $1 }' "$ids_file" \
      | sort -u | paste -sd, -)"
    error "duplicate requirement id $duplicate in $where"
  done < <(cut -d: -f2- "$ids_file" | sort | uniq -d)
fi

# Every used prefix must be registered in the prefix table.
while IFS= read -r prefix; do
  if ! grep -qF "\`$prefix\`" "$spec_index"; then
    error "requirement prefix $prefix is not registered in $spec_index"
  fi
done < <(cut -d: -f2- "$ids_file" | sed -E 's/-[0-9]{3}$//' | sort -u)

# Resolve Markdown link targets relative to the linking file.
link_targets() {
  local file="$1"
  grep -oE '\]\([^)]+\)' "$file" 2>/dev/null \
    | sed -e 's/^](//' -e 's/)$//' || true
}

canonical_links() {
  local index="$1"
  local base
  base="$(dirname "$index")"
  while IFS= read -r link; do
    case "$link" in
      http://*|https://*|mailto:*|'#'*|'') continue ;;
    esac
    local path="${link%%#*}"
    path="${path%%\?*}"
    [[ -z "$path" ]] && continue
    realpath -m "$base/$path"
  done < <(link_targets "$index")
}

spec_links="$(canonical_links "$spec_index")"
design_links="$(canonical_links "$design_index")"

for spec in "${specs[@]}"; do
  if ! grep -qxF "$(realpath "$spec")" <<< "$spec_links"; then
    error "${spec#./} is not linked from $spec_index"
  fi

  rel_link="$(realpath -m --relative-to=docs/specs "$spec")"
  if ! grep -F "]($rel_link)" "$spec_index" | grep -qE '^\| \['; then
    error "${spec#./} is not linked from a registry table row in $spec_index"
  fi
done

while IFS= read -r record; do
  if ! grep -qxF "$(realpath "$record")" <<< "$design_links"; then
    error "${record#./} is not linked from $design_index"
  fi
done < <(find docs/design -maxdepth 1 -name '[0-9][0-9][0-9][0-9]-*.md' | sort)

# Check relative links in hand-written Markdown. Generated output is excluded.
while IFS= read -r doc; do
  while IFS= read -r link; do
    case "$link" in
      http://*|https://*|mailto:*|'#'*|'') continue ;;
    esac
    path="${link%%#*}"
    path="${path%%\?*}"
    [[ -z "$path" ]] && continue
    target="$(realpath -m "$(dirname "$doc")/$path")"
    if [[ ! -e "$target" ]]; then
      error "${doc#./}: broken link '$link'"
    fi
  done < <(link_targets "$doc")
done < <(
  find . -name '*.md' \
    -not -path './.git/*' \
    -not -path './.worktrees/*' \
    -not -path './target/*' \
    -not -path './.opencode/tools/*' \
    -not -path './web/node_modules/*' \
    -not -path './web/dist/*' \
    -not -path './web/storybook-static/*' \
    | sort
)

# Keep root AGENTS.md concise so agent harnesses never truncate or dilute it
# (Antigravity truncates rule files at 24,000 bytes; keep well under half).
agents_max_bytes=10000
if [[ ! -f AGENTS.md ]]; then
  error "AGENTS.md is missing"
else
  agents_bytes="$(wc -c < AGENTS.md | tr -d ' ')"
  if ((agents_bytes > agents_max_bytes)); then
    error "AGENTS.md is ${agents_bytes} bytes (limit ${agents_max_bytes}); keep AGENTS.md a lean rulebook/map and move detailed runbooks to docs/agents/"
  fi
fi

# The frozen rich-text fixtures match their hash manifests (DR-0068 (i)).
if ! bash scripts/check-fixtures.sh; then
  error "scripts/check-fixtures.sh failed (see above)"
fi
# The check itself, its append-only path included, against a temporary
# repository.
if ! bash scripts/check-fixtures.test.sh; then
  error "scripts/check-fixtures.sh fails its own test"
fi

if ((fail)); then
  printf 'spec-check: failed\n' >&2
  exit 1
fi

printf 'spec-check: ok (%d specs, %d requirement ids)\n' \
  "${#specs[@]}" "$(wc -l < "$ids_file" | tr -d ' ')"
