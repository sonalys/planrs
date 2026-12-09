#!/usr/bin/env bash
# Validate the specification system:
# - every spec has a valid status and at least one well-formed requirement ID;
# - requirement IDs are unique and use a registered prefix;
# - every spec and design record is linked from its index;
# - relative Markdown links in hand-written docs resolve;
# - AGENTS.md stays within its anti-bloat byte budget.
set -euo pipefail

cd "$(dirname "$0")/.."

fail=0
error() {
  printf 'spec-check: %s\n' "$*" >&2
  fail=1
}

spec_index="docs/specs/README.md"
design_index="docs/design/README.md"

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

# Run fixture checks concurrently with Markdown/spec validation so the wall
# time is max(specs, fixtures) instead of their sum.
fixtures_log="$tmp_dir/fixtures.log"
fixtures_test_log="$tmp_dir/fixtures-test.log"
bash scripts/check-fixtures.sh >"$fixtures_log" 2>&1 &
fixtures_pid=$!
bash scripts/check-fixtures.test.sh >"$fixtures_test_log" 2>&1 &
fixtures_test_pid=$!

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

ids_file="$tmp_dir/ids.txt"
: >"$ids_file"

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

# Validate index coverage and every relative Markdown link in one Python pass
# (avoids ~1,000+ per-link `realpath` subshell forks in bash).
if command -v python3 >/dev/null 2>&1; then
  if ! python3 - "$spec_index" "$design_index" "${specs[@]}" <<'PY'
import os
import re
import sys

spec_index = sys.argv[1]
design_index = sys.argv[2]
specs = [s[2:] if s.startswith("./") else s for s in sys.argv[3:]]

link_re = re.compile(r"\]\(([^)]+)\)")
skip_prefixes = ("http://", "https://", "mailto:", "#")

def link_targets(path):
    with open(path, encoding="utf-8", errors="replace") as fh:
        return link_re.findall(fh.read())

def canonical_links(index_path):
    base = os.path.dirname(os.path.abspath(index_path))
    resolved = set()
    for link in link_targets(index_path):
        if not link or link.startswith(skip_prefixes):
            continue
        p = link.split("#", 1)[0].split("?", 1)[0]
        if not p:
            continue
        resolved.add(os.path.normpath(os.path.join(base, p)))
    return resolved

errors = []
spec_links = canonical_links(spec_index)
design_links = canonical_links(design_index)

with open(spec_index, encoding="utf-8", errors="replace") as fh:
    spec_index_lines = fh.readlines()

specs_dir = os.path.abspath(os.path.dirname(spec_index))
for spec in specs:
    abs_spec = os.path.realpath(spec)
    if abs_spec not in spec_links:
        errors.append(f"{spec} is not linked from {spec_index}")
    rel_link = os.path.relpath(abs_spec, specs_dir)
    needle = f"]({rel_link})"
    if not any(line.startswith("| [") and needle in line for line in spec_index_lines):
        errors.append(f"{spec} is not linked from a registry table row in {spec_index}")

design_dir = "docs/design"
if os.path.isdir(design_dir):
    for name in sorted(os.listdir(design_dir)):
        if re.match(r"^[0-9]{4}-.*\.md$", name):
            rec = os.path.join(design_dir, name)
            if os.path.realpath(rec) not in design_links:
                errors.append(f"{rec} is not linked from {design_index}")

md_files = []
for cur, dirs, files in os.walk("."):
    rel_cur = os.path.relpath(cur, ".")
    dirs[:] = sorted(
        d for d in dirs
        if not (rel_cur == "." and d in (".git", ".worktrees", "target"))
        and not (rel_cur == ".opencode" and d == "tools")
        and not (rel_cur == "web" and d in ("node_modules", "dist", "storybook-static"))
    )
    for fn in sorted(files):
        if fn.endswith(".md"):
            md_files.append(os.path.normpath(os.path.join(cur, fn)))

for doc in md_files:
    doc_dir = os.path.dirname(os.path.abspath(doc))
    for link in link_targets(doc):
        if not link or link.startswith(skip_prefixes):
            continue
        p = link.split("#", 1)[0].split("?", 1)[0]
        if not p:
            continue
        target = os.path.normpath(os.path.join(doc_dir, p))
        if not os.path.exists(target):
            errors.append(f"{doc}: broken link '{link}'")

for err in errors:
    print(f"spec-check: {err}", file=sys.stderr)
sys.exit(1 if errors else 0)
PY
  then
    fail=1
  fi
else
  # Fallback without python3.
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
fi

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

# Wait for the concurrent fixture checks.
if ! wait "$fixtures_pid"; then
  cat "$fixtures_log" >&2
  error "scripts/check-fixtures.sh failed (see above)"
else
  cat "$fixtures_log"
fi
if ! wait "$fixtures_test_pid"; then
  cat "$fixtures_test_log" >&2
  error "scripts/check-fixtures.sh fails its own test"
else
  cat "$fixtures_test_log"
fi

if ((fail)); then
  printf 'spec-check: failed\n' >&2
  exit 1
fi

printf 'spec-check: ok (%d specs, %d requirement ids)\n' \
  "${#specs[@]}" "$(wc -l < "$ids_file" | tr -d ' ')"
