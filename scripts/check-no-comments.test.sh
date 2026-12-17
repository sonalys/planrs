#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
checker="$repo_root/scripts/check-no-comments.py"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/planrs-no-comments-test.XXXXXX")
trap 'rm -rf "$tmp"' EXIT

fail=0

expect_pass() {
  local name=$1 file=$2 out=''
  if ! out=$(python3 "$checker" --root "$tmp" "$file" 2>&1); then
    printf 'FAIL [%s]: expected pass, got:\n%s\n' "$name" "$out" >&2
    fail=1
  fi
}

expect_fail() {
  local name=$1 file=$2 needle=$3 out=''
  if out=$(python3 "$checker" --root "$tmp" "$file" 2>&1); then
    printf 'FAIL [%s]: expected failure, but passed (%s)\n' "$name" "$out" >&2
    fail=1
  elif [[ $out != *"$needle"* ]]; then
    printf 'FAIL [%s]: expected %q to contain %q\n' "$name" "$out" "$needle" >&2
    fail=1
  fi
}

cat >"$tmp/clean.rs" <<'EOF'
#[allow(dead_code)]
fn url() -> &'static str {
    let a = "https://example.com/*not a comment*/";
    let b = r#"// inside raw string
    /* also inside raw string */"#;
    let c = 'a';
    let d: &'static str = b;
    let _ = (a, c, d);
    "ok"
}
EOF
expect_pass "rust strings raw-strings attributes lifetimes" "$tmp/clean.rs"

cat >"$tmp/bad_line.rs" <<'EOF'
fn x() {
    let a = 1; // forbidden
}
EOF
expect_fail "rust line comment" "$tmp/bad_line.rs" "bad_line.rs:2:"

cat >"$tmp/bad_block.rs" <<'EOF'
fn x() {
    /* nested /* block */ comment */
    let a = 1;
}
EOF
expect_fail "rust block comment" "$tmp/bad_block.rs" "bad_block.rs:2:"

cat >"$tmp/clean.ts" <<'EOF'
#!/usr/bin/env node
class Demo {
  #secret = 1
  #compute(): number {
    const url = 'https://example.com/a//b'
    const tpl = `prefix // ${this.#secret} /* ok */`
    const re = /https?:\/\/[^/]+/gi
    const ratio = (10 + 2) / 3 / 2
    if (re.test(url)) return /abc/.test(tpl) ? ratio : 0
    return 0
  }
}
EOF
expect_pass "ts shebang private fields regex division template" "$tmp/clean.ts"

cat >"$tmp/bad_line.ts" <<'EOF'
const x = 1
// nope
export { x }
EOF
expect_fail "ts line comment" "$tmp/bad_line.ts" "bad_line.ts:2:"

cat >"$tmp/bad_block.ts" <<'EOF'
const x = /* nope */ 1
export { x }
EOF
expect_fail "ts block comment" "$tmp/bad_block.ts" "bad_block.ts:1:"

cat >"$tmp/clean.svelte" <<'EOF'
<script lang="ts">
  const url = 'https://example.com'
  const items = [1, 2]
</script>
{#each items as item (item)}
  <span data-hint="<!-- not a comment -->">#{item}</span>
{/each}
<style>
  .a {
    color: #ff0;
    background: linear-gradient(to right, #f00, #00f);
  }
</style>
EOF
expect_pass "svelte blocks hash text and css hex" "$tmp/clean.svelte"

cat >"$tmp/bad_html.svelte" <<'EOF'
<div>
  <!-- forbidden html comment -->
</div>
EOF
expect_fail "svelte html comment" "$tmp/bad_html.svelte" "bad_html.svelte:2:"

cat >"$tmp/bad_script.svelte" <<'EOF'
<script lang="ts">
  const x = 1 // forbidden
</script>
<div>{x}</div>
EOF
expect_fail "svelte script comment" "$tmp/bad_script.svelte" "bad_script.svelte:2:"

cat >"$tmp/bad_style.svelte" <<'EOF'
<div>ok</div>
<style>
  /* forbidden css comment */
  div { color: #000; }
</style>
EOF
expect_fail "svelte style comment" "$tmp/bad_style.svelte" "bad_style.svelte:3:"

cat >"$tmp/clean_ignore.svelte" <<'EOF'
<script lang="ts">
  let { initial }: { initial: number } = $props()
  // svelte-ignore state_referenced_locally
  let count = $state(initial)
  /* svelte-ignore state_referenced_locally */
  let copy = $state(initial)
</script>
<!-- svelte-ignore a11y_autofocus -->
<input autofocus value={count + copy} />
<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
<div role="group" onclick={() => {}}></div>
<style>
  /* svelte-ignore css_unused_selector */
  .unused { color: #000; }
</style>
EOF
expect_pass "svelte ignore directives" "$tmp/clean_ignore.svelte"

cat >"$tmp/clean_module.svelte.ts" <<'EOF'
// svelte-ignore state_referenced_locally
export const value = 1
EOF
expect_pass "svelte module ignore directive" "$tmp/clean_module.svelte.ts"

cat >"$tmp/bad_ignore_prose.svelte" <<'EOF'
<!-- svelte-ignore a11y_autofocus intentional modal focus -->
<input autofocus />
EOF
expect_fail "svelte ignore with prose" "$tmp/bad_ignore_prose.svelte" "bad_ignore_prose.svelte:1:"

cat >"$tmp/bad_ignore_empty.svelte" <<'EOF'
<!-- svelte-ignore -->
<div></div>
EOF
expect_fail "svelte ignore without codes" "$tmp/bad_ignore_empty.svelte" "bad_ignore_empty.svelte:1:"

cat >"$tmp/bad_ignore_plain_ts.ts" <<'EOF'
// svelte-ignore state_referenced_locally
export const value = 1
EOF
expect_fail "svelte ignore in plain ts" "$tmp/bad_ignore_plain_ts.ts" "bad_ignore_plain_ts.ts:1:"

cat >"$tmp/bad_ignore_html.html" <<'EOF'
<!-- svelte-ignore a11y_autofocus -->
<input autofocus />
EOF
expect_fail "svelte ignore in plain html" "$tmp/bad_ignore_html.html" "bad_ignore_html.html:1:"

cat >"$tmp/clean.css" <<'EOF'
.swatch {
  background: url(https://example.com/a.png), linear-gradient(to right, #f00, #0f0, #00f);
  content: "/* not a comment */";
}
EOF
expect_pass "css urls hex colors and strings" "$tmp/clean.css"

cat >"$tmp/bad.css" <<'EOF'
.swatch {
  /* forbidden */
  color: #fff;
}
EOF
expect_fail "css block comment" "$tmp/bad.css" "bad.css:2:"

cat >"$tmp/clean.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
count=$#
stripped="${1##*/}"
quoted="# not a comment"
case "$stripped" in
  /*) echo "abs" ;;
  *) echo "$count $quoted" ;;
esac
cat <<'INNER'
#!/bin/sh
# heredoc data is allowed
INNER
EOF
expect_pass "shell shebang param expansion glob quotes heredoc" "$tmp/clean.sh"

cat >"$tmp/bad.sh" <<'EOF'
#!/usr/bin/env bash
echo hi # forbidden inline comment
EOF
expect_fail "shell inline comment" "$tmp/bad.sh" "bad.sh:2:"

cat >"$tmp/clean.sql" <<'EOF'
SELECT '-- not a comment', '/* also not */', $$-- dollar quoted$$;
EOF
expect_pass "sql strings and dollar quotes" "$tmp/clean.sql"

cat >"$tmp/bad.sql" <<'EOF'
SELECT 1; -- forbidden
EOF
expect_fail "sql line comment" "$tmp/bad.sql" "bad.sql:1:"

cat >"$tmp/clean.py" <<'EOF'
#!/usr/bin/env python3
s = "# not a comment"
print(s)
EOF
expect_pass "python shebang and string" "$tmp/clean.py"

cat >"$tmp/bad.py" <<'EOF'
#!/usr/bin/env python3
x = 1 # forbidden
EOF
expect_fail "python comment" "$tmp/bad.py" "bad.py:2:"

cat >"$tmp/clean.yaml" <<'EOF'
tuples:
  - { user: group:inner#member, relation: viewer, object: doc:1 }
text: |
  # inside block scalar
EOF
expect_pass "yaml plain hash and block scalar" "$tmp/clean.yaml"

cat >"$tmp/bad.yaml" <<'EOF'
key: value # forbidden
EOF
expect_fail "yaml comment" "$tmp/bad.yaml" "bad.yaml:1:"

cat >"$tmp/clean.toml" <<'EOF'
color = "#ff0000"
EOF
expect_pass "toml string hash" "$tmp/clean.toml"

cat >"$tmp/bad.toml" <<'EOF'
# forbidden
a = 1
EOF
expect_fail "toml comment" "$tmp/bad.toml" "bad.toml:1:"

cat >"$tmp/Makefile" <<'EOF'
all: ## Build target
	@echo "# inside recipe"
EOF
expect_pass "makefile target help description" "$tmp/Makefile"

cat >"$tmp/bad.mk" <<'EOF'
# forbidden
all:
	@echo ok
EOF
expect_fail "makefile standalone comment" "$tmp/bad.mk" "bad.mk:1:"

cat >"$tmp/bad.wit" <<'EOF'
/// forbidden wit doc
package test:pkg@0.1.0;
EOF
expect_fail "wit comment" "$tmp/bad.wit" "bad.wit:1:"

cat >"$tmp/bad.jsonc" <<'EOF'
{
  // forbidden jsonc comment
  "a": 1
}
EOF
expect_fail "jsonc comment" "$tmp/bad.jsonc" "bad.jsonc:2:"

if ((fail)); then
  exit 1
fi
echo "check-no-comments.test.sh: ok"
