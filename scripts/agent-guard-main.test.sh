#!/usr/bin/env bash
# Hermetic tests for:
# - scripts/worktree-new.sh (creation, validation, idempotency, invocation from worktree)
# - scripts/agent-guard-main.sh (SessionStart + PreToolUse worktree guardrail)
# - scripts/check-specs.sh (.worktrees/ exclusion and AGENTS.md size cap)
# - .agents/hooks.json (valid JSON and command targets resolve)
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/planrs-guard-test.XXXXXX")
trap 'rm -rf "$tmp"' EXIT

export HOME="$tmp/home"
export XDG_CONFIG_HOME="$tmp/xdg"
export GIT_CONFIG_GLOBAL=/dev/null
export GIT_CONFIG_SYSTEM=/dev/null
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

# 0. Verify checked-in .agents/hooks.json is valid JSON and points at existing script.
jq -e '."worktree-guard".SessionStart[0].command and ."worktree-guard".PreToolUse[0].matcher' \
  "$repo_root/.agents/hooks.json" >/dev/null || {
  echo "FAIL: .agents/hooks.json schema check failed" >&2
  fail=1
}
[[ -x $repo_root/scripts/agent-guard-main.sh ]] || {
  echo "FAIL: scripts/agent-guard-main.sh is not executable" >&2
  fail=1
}
[[ -x $repo_root/scripts/worktree-new.sh ]] || {
  echo "FAIL: scripts/worktree-new.sh is not executable" >&2
  fail=1
}

# Build a miniature repository with main checkout, a linked worktree, and a feature clone.
main_repo="$tmp/main-repo"
artifact_dir="$tmp/artifacts"
outside_dir="$tmp/outside"
mkdir -p "$main_repo/scripts" "$main_repo/docs/specs" "$main_repo/docs/design" \
  "$artifact_dir" "$outside_dir"

cp "$repo_root/scripts/worktree-new.sh" \
  "$repo_root/scripts/agent-guard-main.sh" \
  "$repo_root/scripts/check-specs.sh" \
  "$main_repo/scripts/"
chmod +x "$main_repo/scripts/"*.sh

cat >"$main_repo/scripts/check-fixtures.sh" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
cat >"$main_repo/scripts/check-fixtures.test.sh" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod +x "$main_repo/scripts/check-fixtures.sh" "$main_repo/scripts/check-fixtures.test.sh"

cat >"$main_repo/.gitignore" <<'EOF'
/.worktrees/
EOF
cat >"$main_repo/AGENTS.md" <<'EOF'
# Agent instructions
Keep it concise.
EOF
cat >"$main_repo/docs/specs/README.md" <<'EOF'
# Spec index
| Prefix | Owner |
| --- | --- |
| `FR-TEST` | [sample.spec.md](sample.spec.md) |

| [sample.spec.md](sample.spec.md) | Sample |
EOF
cat >"$main_repo/docs/specs/sample.spec.md" <<'EOF'
# Sample
Status: accepted (2026-12-09)
- **FR-TEST-001** The sample shall pass.
## Acceptance criteria
- Checked by agent-guard-main.test.sh.
EOF
cat >"$main_repo/docs/design/README.md" <<'EOF'
# Design index
EOF

git -C "$main_repo" init -q -b main
git -C "$main_repo" config user.email "test@example.com"
git -C "$main_repo" config user.name "Test"
git -C "$main_repo" add .
git -C "$main_repo" commit -q -m "init"

# 1. worktree-new.sh rejects invalid or reserved slugs.
if (cd "$main_repo" && bash scripts/worktree-new.sh "bad/slug" >/dev/null 2>&1); then
  echo "FAIL: worktree-new should reject slash in slug" >&2
  fail=1
fi
if (cd "$main_repo" && bash scripts/worktree-new.sh "main" >/dev/null 2>&1); then
  echo "FAIL: worktree-new should reject reserved slug 'main'" >&2
  fail=1
fi

# 2. worktree-new.sh creates .worktrees/<slug>, is idempotent, and works from another worktree.
wt1=$(cd "$main_repo" && bash scripts/worktree-new.sh feat-alpha 2>/dev/null)
assert_eq "worktree-new creates .worktrees/feat-alpha" "$wt1" "$main_repo/.worktrees/feat-alpha"
[[ -f $wt1/.git ]] || {
  echo "FAIL: $wt1/.git should be a linked worktree file" >&2
  fail=1
}
assert_eq "worktree-new checks out matching branch" \
  "$(git -C "$wt1" symbolic-ref --quiet --short HEAD)" "feat-alpha"

wt1_again=$(cd "$main_repo" && bash scripts/worktree-new.sh feat-alpha 2>/dev/null)
assert_eq "worktree-new is idempotent" "$wt1_again" "$wt1"

wt2=$(cd "$wt1" && bash scripts/worktree-new.sh feat-beta 2>/dev/null)
assert_eq "worktree-new from linked worktree still places under main/.worktrees" \
  "$wt2" "$main_repo/.worktrees/feat-beta"

# Main checkout stays clean because /.worktrees/ is gitignored.
assert_eq "main checkout stays clean with .worktrees present" \
  "$(git -C "$main_repo" status --porcelain)" ""

# 3. check-specs.sh ignores .worktrees/ and enforces the AGENTS.md size cap.
spec_out=$(cd "$main_repo" && bash scripts/check-specs.sh 2>&1) || {
  echo "FAIL: check-specs.sh failed with .worktrees present: $spec_out" >&2
  fail=1
}
assert_contains "check-specs passes with active .worktrees" "$spec_out" "spec-check: ok"

# Bloated AGENTS.md (> 10,000 bytes) fails check-specs.sh.
python3 -c 'print("x" * 10050)' >"$wt1/AGENTS.md"
if bloated_out=$(cd "$wt1" && bash scripts/check-specs.sh 2>&1); then
  echo "FAIL: check-specs.sh should reject >10KB AGENTS.md" >&2
  fail=1
else
  assert_contains "check-specs reports AGENTS.md limit" "$bloated_out" "AGENTS.md is"
fi
git -C "$wt1" checkout -- AGENTS.md

# 4. agent-guard-main.sh SessionStart behavior.
guard="$main_repo/scripts/agent-guard-main.sh"

ss_main=$(
  jq -n --arg cwd "$main_repo" '{hookEventName:"SessionStart",cwd:$cwd}' |
    bash "$guard"
)
assert_contains "SessionStart warns on main checkout" \
  "$(printf '%s' "$ss_main" | jq -r '.injectSteps[0].systemMessage.systemMessage // ""')" \
  "Main checkout detected"

ss_wt=$(
  jq -n --arg cwd "$wt1" '{hookEventName:"SessionStart",cwd:$cwd}' |
    bash "$guard"
)
assert_eq "SessionStart is silent in linked worktree" "$ss_wt" "{}"

# 5. agent-guard-main.sh PreToolUse behavior.
run_pre() {
  local cwd=$1 tool=$2 path=$3
  jq -n \
    --arg cwd "$cwd" \
    --arg tool "$tool" \
    --arg path "$path" \
    --arg ws "$main_repo" \
    --arg art "$artifact_dir" \
    '{hookEventName:"PreToolUse",cwd:$cwd,workspacePaths:[$ws],artifactDirectoryPath:$art,toolCall:{name:$tool,args:{Path:$path}}}' |
    bash "$guard"
}

# 5a. Denies edit of existing file in main checkout on main.
res=$(run_pre "$main_repo" edit_file "$main_repo/AGENTS.md")
assert_eq "PreToolUse denies edit_file on main" "$(printf '%s' "$res" | jq -r '.decision')" "deny"
assert_contains "PreToolUse deny cites worktree-new.sh" "$(printf '%s' "$res" | jq -r '.reason')" "worktree-new.sh"

# 5b. Denies write of non-existent nested file in main checkout on main.
res=$(run_pre "$main_repo" write_file "$main_repo/src/new/nested.rs")
assert_eq "PreToolUse denies write_file for new nested path on main" "$(printf '%s' "$res" | jq -r '.decision')" "deny"

# 5c. Denies relative path resolving into main checkout.
res=$(run_pre "$main_repo" edit_file "docs/specs/README.md")
assert_eq "PreToolUse denies relative path on main" "$(printf '%s' "$res" | jq -r '.decision')" "deny"

# 5d. Denies manual file write under .worktrees/not-a-worktree (no .git file yet).
res=$(run_pre "$main_repo" write_file "$main_repo/.worktrees/fake-dir/foo.txt")
assert_eq "PreToolUse denies write into non-worktree dir under .worktrees" "$(printf '%s' "$res" | jq -r '.decision')" "deny"

# 5e. Allows write_file and edit_file inside a real linked worktree under .worktrees/.
res=$(run_pre "$main_repo" edit_file "$wt1/AGENTS.md")
assert_eq "PreToolUse allows edit_file inside .worktrees/<slug>" "$(printf '%s' "$res" | jq -r '.decision')" "allow"

res=$(run_pre "$main_repo" write_file "$wt1/new/dir/file.ts")
assert_eq "PreToolUse allows new nested file inside .worktrees/<slug>" "$(printf '%s' "$res" | jq -r '.decision')" "allow"

# 5f. Allows legacy TargetFile arg name too.
res=$(
  jq -n --arg cwd "$main_repo" --arg path "$main_repo/AGENTS.md" --arg ws "$main_repo" \
    '{hookEventName:"PreToolUse",cwd:$cwd,workspacePaths:[$ws],toolCall:{name:"write_to_file",args:{TargetFile:$path}}}' |
    bash "$guard"
)
assert_eq "PreToolUse handles TargetFile arg and denies main" "$(printf '%s' "$res" | jq -r '.decision')" "deny"

# 5g. Allows writes inside artifactDirectoryPath.
res=$(run_pre "$main_repo" write_file "$artifact_dir/plan.md")
assert_eq "PreToolUse allows artifactDirectoryPath" "$(printf '%s' "$res" | jq -r '.decision')" "allow"

# 5h. Asks (never auto-allows) for paths outside workspacePaths and artifactDirectoryPath.
res=$(run_pre "$main_repo" write_file "$outside_dir/note.txt")
assert_eq "PreToolUse asks for path outside workspace and artifacts" "$(printf '%s' "$res" | jq -r '.decision')" "ask"

# 5i. Allows isolated branch clone (e.g. Antigravity Workspace:"branch") on non-main branch.
branch_clone="$tmp/branch-clone"
git clone -q "$main_repo" "$branch_clone"
git -C "$branch_clone" checkout -q -b subagent-worker-1234
res=$(
  jq -n --arg cwd "$branch_clone" --arg path "$branch_clone/AGENTS.md" --arg ws "$branch_clone" \
    '{hookEventName:"PreToolUse",cwd:$cwd,workspacePaths:[$ws],toolCall:{name:"edit_file",args:{Path:$path}}}' |
    bash "$guard"
)
assert_eq "PreToolUse allows isolated branch clone on feature branch" "$(printf '%s' "$res" | jq -r '.decision')" "allow"

if ((fail)); then
  exit 1
fi
echo "agent-guard-main.test.sh: ok"
