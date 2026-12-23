#!/usr/bin/env bash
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
main_repo="$tmp/main-repo"
artifact_dir="$tmp/artifacts"
outside_dir="$tmp/outside"
mkdir -p "$main_repo/scripts" "$main_repo/src" "$artifact_dir" "$outside_dir"

cp "$repo_root/scripts/worktree-new.sh" \
  "$repo_root/scripts/agent-guard-main.sh" \
  "$main_repo/scripts/"
cat >"$main_repo/scripts/web-install.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
echo "stub install output"
printf 'installed\n' >>"$root/.stub-web-installed"
EOF
chmod +x "$main_repo/scripts/"*.sh

cat >"$main_repo/.gitignore" <<'EOF'
/.worktrees/
EOF
cat >"$main_repo/Cargo.toml" <<'EOF'
[workspace]
EOF
cat >"$main_repo/src/lib.rs" <<'EOF'
pub fn sample() {}
EOF

git -C "$main_repo" init -q -b main
git -C "$main_repo" config user.email "test@example.com"
git -C "$main_repo" config user.name "Test"
git -C "$main_repo" add .
git -C "$main_repo" commit -q -m "init"
if (cd "$main_repo" && bash scripts/worktree-new.sh "bad/slug" >/dev/null 2>&1); then
  echo "FAIL: worktree-new should reject slash in slug" >&2
  fail=1
fi
if (cd "$main_repo" && bash scripts/worktree-new.sh "main" >/dev/null 2>&1); then
  echo "FAIL: worktree-new should reject reserved slug 'main'" >&2
  fail=1
fi
if (cd "$main_repo" && bash scripts/worktree-new.sh "develop" >/dev/null 2>&1); then
  echo "FAIL: worktree-new should reject reserved slug 'develop'" >&2
  fail=1
fi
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
wt3=$(cd "$main_repo" && bash scripts/worktree-new.sh --install feat-gamma 2>/dev/null)
assert_eq "worktree-new --install keeps stdout strictly equal to worktree path" \
  "$wt3" "$main_repo/.worktrees/feat-gamma"
assert_eq "worktree-new --install runs web-install.sh once" \
  "$(wc -l <"$wt3/.stub-web-installed" | tr -d ' ')" "1"
wt3_again=$(cd "$main_repo" && bash scripts/worktree-new.sh --install feat-gamma 2>/dev/null)
assert_eq "worktree-new --install is idempotent and re-verifies deps" "$wt3_again" "$wt3"
assert_eq "worktree-new --install invokes web-install.sh on reuse" \
  "$(wc -l <"$wt3/.stub-web-installed" | tr -d ' ')" "2"
assert_eq "main checkout stays clean with .worktrees present" \
  "$(git -C "$main_repo" status --porcelain)" ""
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
res=$(run_pre "$main_repo" edit_file "$main_repo/Cargo.toml")
assert_eq "PreToolUse denies edit_file on main" "$(printf '%s' "$res" | jq -r '.decision')" "deny"
assert_contains "PreToolUse deny cites worktree-new.sh" "$(printf '%s' "$res" | jq -r '.reason')" "worktree-new.sh"
res=$(run_pre "$main_repo" write_file "$main_repo/src/new/nested.rs")
assert_eq "PreToolUse denies write_file for new nested path on main" "$(printf '%s' "$res" | jq -r '.decision')" "deny"
res=$(run_pre "$main_repo" edit_file "src/lib.rs")
assert_eq "PreToolUse denies relative path on main" "$(printf '%s' "$res" | jq -r '.decision')" "deny"
res=$(run_pre "$main_repo" write_file "$main_repo/.worktrees/fake-dir/foo.txt")
assert_eq "PreToolUse denies write into non-worktree dir under .worktrees" "$(printf '%s' "$res" | jq -r '.decision')" "deny"
res=$(run_pre "$main_repo" edit_file "$wt1/Cargo.toml")
assert_eq "PreToolUse allows edit_file inside .worktrees/<slug>" "$(printf '%s' "$res" | jq -r '.decision')" "allow"

res=$(run_pre "$main_repo" write_file "$wt1/new/dir/file.ts")
assert_eq "PreToolUse allows new nested file inside .worktrees/<slug>" "$(printf '%s' "$res" | jq -r '.decision')" "allow"
res=$(
  jq -n --arg cwd "$main_repo" --arg path "$main_repo/Cargo.toml" --arg ws "$main_repo" \
    '{hookEventName:"PreToolUse",cwd:$cwd,workspacePaths:[$ws],toolCall:{name:"write_to_file",args:{TargetFile:$path}}}' |
    bash "$guard"
)
assert_eq "PreToolUse handles TargetFile arg and denies main" "$(printf '%s' "$res" | jq -r '.decision')" "deny"
res=$(run_pre "$main_repo" write_file "$artifact_dir/plan.md")
assert_eq "PreToolUse allows artifactDirectoryPath" "$(printf '%s' "$res" | jq -r '.decision')" "allow"
res=$(run_pre "$main_repo" write_file "$outside_dir/note.txt")
assert_eq "PreToolUse asks for path outside workspace and artifacts" "$(printf '%s' "$res" | jq -r '.decision')" "ask"
branch_clone="$tmp/branch-clone"
git clone -q "$main_repo" "$branch_clone"
git -C "$branch_clone" checkout -q -b subagent-worker-1234
res=$(
  jq -n --arg cwd "$branch_clone" --arg path "$branch_clone/Cargo.toml" --arg ws "$branch_clone" \
    '{hookEventName:"PreToolUse",cwd:$cwd,workspacePaths:[$ws],toolCall:{name:"edit_file",args:{Path:$path}}}' |
    bash "$guard"
)
assert_eq "PreToolUse allows isolated branch clone on feature branch" "$(printf '%s' "$res" | jq -r '.decision')" "allow"

main_head=$(git -C "$main_repo" rev-parse HEAD)
git -C "$main_repo" checkout -q -b develop
printf 'pub fn dev_only() {}\n' >>"$main_repo/src/lib.rs"
git -C "$main_repo" add src/lib.rs
git -C "$main_repo" commit -q -m "develop commit"
dev_head=$(git -C "$main_repo" rev-parse HEAD)

ss_dev=$(
  jq -n --arg cwd "$main_repo" '{hookEventName:"SessionStart",cwd:$cwd}' |
    bash "$guard"
)
assert_contains "SessionStart warns on develop checkout" \
  "$(printf '%s' "$ss_dev" | jq -r '.injectSteps[0].systemMessage.systemMessage // ""')" \
  "branch 'develop'"

res=$(run_pre "$main_repo" edit_file "$main_repo/Cargo.toml")
assert_eq "PreToolUse denies edit_file on develop" "$(printf '%s' "$res" | jq -r '.decision')" "deny"
assert_contains "PreToolUse deny cites branch 'develop'" "$(printf '%s' "$res" | jq -r '.reason')" "branch 'develop'"

res=$(run_pre "$main_repo" write_file "$main_repo/src/new/dev_file.rs")
assert_eq "PreToolUse denies write_file on develop" "$(printf '%s' "$res" | jq -r '.decision')" "deny"

wt_dev=$(cd "$main_repo" && bash scripts/worktree-new.sh feat-dev 2>/dev/null)
assert_eq "worktree-new defaults base ref to develop when present" \
  "$(git -C "$wt_dev" rev-parse HEAD)" "$dev_head"

wt_from_main=$(cd "$main_repo" && bash scripts/worktree-new.sh feat-from-main main 2>/dev/null)
assert_eq "worktree-new honors explicit main base ref when develop exists" \
  "$(git -C "$wt_from_main" rev-parse HEAD)" "$main_head"

if ((fail)); then
  exit 1
fi
echo "agent-guard-main.test.sh: ok"
