#!/usr/bin/env bash
set -euo pipefail

command -v jq >/dev/null || {
  printf 'check-fixtures.test: jq is required (install jq; see README.md)\n' >&2
  exit 1
}

cd "$(dirname "$0")/.."
root="$PWD"
export LC_ALL=C
unset $(git rev-parse --local-env-vars)
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/home/.config"
export HOME="$work/home" XDG_CONFIG_HOME="$work/home/.config"

failures=0
fail() {
  printf 'check-fixtures.test: %s\n' "$*" >&2
  failures=$((failures + 1))
}

repo="$work/repo"
dir="fixtures/rich-text/v1"
mkdir -p "$repo/scripts" "$repo/$dir"
cp "$root/scripts/check-fixtures.sh" "$repo/scripts/"
cp "$root/$dir/names.json" "$repo/$dir/"
printf '<rich-text v="1"><p>a</p></rich-text>' > "$repo/$dir/a.xml"

git_repo() {
  GIT_AUTHOR_NAME=fixtures-test GIT_AUTHOR_EMAIL=fixtures-test@example.invalid \
    GIT_COMMITTER_NAME=fixtures-test GIT_COMMITTER_EMAIL=fixtures-test@example.invalid \
    git -C "$repo" -c core.hooksPath=/dev/null -c commit.gpgsign=false "$@"
}
rehash() {
  (cd "$repo/$dir" && find . -maxdepth 1 -type f ! -name MANIFEST.sha256 -printf '%f\n' \
    | sort | xargs sha256sum > MANIFEST.sha256)
}
names() {
  jq "$1" "$repo/$dir/names.json" > "$work/names.json"
  mv "$work/names.json" "$repo/$dir/names.json"
}

rehash
git_repo init --quiet --initial-branch=main
git_repo add --all
git_repo commit --quiet -m base
git_repo checkout --quiet -b no-manifest
git_repo rm --quiet "$dir/MANIFEST.sha256"
git_repo commit --quiet -m "no manifest"
git_repo checkout --quiet main
case_seq=0
active_cases=0
max_cases=12
fail_dir="$work/failures"
mkdir -p "$fail_dir"
base_repo="$repo"

check() {
  local name="$1" want="$2" message="${3:-}"
  local case_change="${change:-:}" case_base="${base:-main}"
  case_seq=$((case_seq + 1))
  local cid=$case_seq
  (
    local case_dir="$work/case-$cid"
    mkdir -p "$case_dir"
    repo="$case_dir/repo"
    cp -a "$base_repo" "$repo"
    work="$case_dir"
    eval "$case_change"
    rehash
    git_repo add --all
    set +e
    local output status
    output="$(FIXTURES_BASE="$case_base" bash "$repo/scripts/check-fixtures.sh" 2>&1)"
    status=$?
    set -e
    if [[ "$want" == ok && $status -ne 0 ]]; then
      printf '%s: should pass, failed: %s\n' "$name" "$output" >"$fail_dir/$cid.err"
    elif [[ "$want" == fails && $status -eq 0 ]]; then
      printf '%s: should fail, passed\n' "$name" >"$fail_dir/$cid.err"
    elif [[ "$want" == fails && "$output" != *"$message"* ]]; then
      printf "%s: should fail with '%s', said: %s\n" "$name" "$message" "$output" >"$fail_dir/$cid.err"
    fi
  ) &
  active_cases=$((active_cases + 1))
  if ((active_cases >= max_cases)); then
    wait -n || true
    active_cases=$((active_cases - 1))
  fi
}

wait_checks() {
  wait
  active_cases=0
  local err
  for err in "$fail_dir"/*.err; do
    [[ -f "$err" ]] || continue
    fail "$(cat "$err")"
  done
}

change=':' check "unchanged" ok
change='printf "<b>a</b>" > "$repo/$dir/b.xml"' check "a fixture added" ok
change='printf x >> "$repo/$dir/a.xml"' check "a fixture changed" fails "a.xml changed or went"
change='rm "$repo/$dir/a.xml"' check "a fixture removed" fails "a.xml changed or went"
change='names ".elements.aside = {\"attributes\": {}, \"holds\": \"blocks\", \"kind\": \"block\"}"' \
  check "an element added" ok
change='names ".elements.p.attributes.dir = {\"type\": \"string\"}"' \
  check "an attribute added without saying it is optional" fails "names.json drops or changes"
change='names ".markOrder |= [.[0], \"sup\"] + .[1:] | .marks.sup = {\"keys\": {}}"' \
  check "a mark added among the others" ok
change='names ".contentRules += [\"an aside holds blocks\"]"' check "a content rule appended" ok
change='names "del(.elements.p.attributes.align)"' \
  check "an attribute removed" fails "names.json drops or changes"
change='names ".elements.h.attributes.level.default = 2"' \
  check "a default changed" fails "names.json drops or changes"
change='names ".markOrder |= [.[1], .[0]] + .[2:]"' \
  check "marks reordered" fails "names.json drops or changes"
change='names ".contentRules |= [\"first\"] + ."' \
  check "a content rule inserted first" fails "names.json drops or changes"
change='names ".elements.p.holds = \"blocks\""' check "an element's holds changed" fails "names.json drops or changes"
change='names ".depth.body = 98"' check "a depth changed" fails "names.json drops or changes"
change='names ".escapes.text = \"changed\""' check "an escape changed" fails "names.json drops or changes"
change='names "del(.elements.hr)"' check "an element removed" fails "names.json drops or changes"
change='names "del(.marks.u)"' check "a mark removed" fails "names.json drops or changes"
change='names ".contentRules |= .[1:]"' check "a content rule removed" fails "names.json drops or changes"
change='names ".elements.pre.attributes.lang.pattern = \"^[a-z]+$\""' \
  check "a constraint key added to an attribute" fails "names.json drops or changes"
change='names ".marks.link.keys.href.pattern = \"^https?:\""' \
  check "a constraint key added to a mark key" fails "names.json drops or changes"
change='names ".elements.p.attributes.align.oneOf |= [\"justify\"] + ."' check "a oneOf grown" ok
change='names ".roots[\"text:body\"].holds += [\"x-new\"]"' check "a root's holds grown" ok
change='names ".kinds[\"x-kind\"] = \"a new kind\""' check "a kind added" ok
change='rm "$repo/$dir/names.json"' check "names.json deleted" fails "names.json is missing"
change='mkdir -p "$repo/fixtures/rich-text/v2" && printf x > "$repo/fixtures/rich-text/v2/a.xml" && (cd "$repo/fixtures/rich-text/v2" && sha256sum a.xml > MANIFEST.sha256)' \
  check "a new version directory" ok
change='names ".elements.p.attributes.align.oneOf |= .[1:]"' check "a oneOf shrunk" fails "names.json drops or changes"
change='names ".elements.pre.attributes.lang.oneOf = [\"rust\"]"' check "a oneOf added" fails "names.json drops or changes"
change='names "del(.elements.p.attributes.align.oneOf)"' check "a oneOf removed" fails "names.json drops or changes"
change='names ".roots[\"text:body\"].holds |= .[1:]"' check "a root's holds shrunk" fails "names.json drops or changes"
change='names "del(.roots[\"text:labels\"])"' check "a root removed" fails "names.json drops or changes"
change='names ".roots[\"text:body\"].is = \"changed\""' check "a root's is changed" fails "names.json drops or changes"
change='names ".kinds.atom = \"changed\""' check "a kind changed" fails "names.json drops or changes"
change='names ".holdsMeans.inline = \"changed\""' check "a holds meaning changed" fails "names.json drops or changes"
change='names "del(.escapes)"' check "a top-level key removed" fails "names.json drops or changes"
change='names ".reserved = \"changed\""' check "reserved changed" fails "names.json drops or changes"
change='names ".listedLater = \"changed\""' check "listedLater changed" fails "names.json drops or changes"
change='names ".markOrder |= map(select(. != \"u\"))"' check "a mark dropped from markOrder" fails "names.json drops or changes"
change='names ".excludes.code = \"changed\""' check "an excludes entry changed" fails "names.json drops or changes"
change='names ".excludes.link = \"code\""' \
  check "an exclusion between marks the base lists" fails "names.json drops or changes"
change='names ".marks[\"x-new\"] = {\"keys\": {}} | .markOrder += [\"x-new\"] | .excludes[\"x-new\"] = \"every other mark\""' \
  check "an exclusion for a new mark" ok
change='names ".marks.link.keys.rel = {\"type\": \"string or null\"}"' \
  check "a nullable key added to a mark" fails "names.json drops or changes"
change='names ".marks.link.keys.rel = {\"type\": \"string\"}"' \
  check "a required key added to a mark" fails "names.json drops or changes"
change='names ".elements.p.attributes.x = {\"type\": \"string\", \"required\": false, \"alwaysStored\": false, \"default\": null}"' \
  check "an optional attribute added" ok
change='names ".elements[\"x-new\"] = {\"attributes\": {\"id\": {\"type\": \"string\", \"required\": true, \"alwaysStored\": false, \"default\": null}}, \"holds\": \"nothing\", \"kind\": \"block\"}"' \
  check "a new element with a required attribute" ok
change='names ".elements.p.attributes.x = {\"type\": \"string\", \"required\": true, \"alwaysStored\": false, \"default\": null}"' \
  check "a required attribute added" fails "names.json drops or changes"
change='names ".elements.p.attributes.x = {\"type\": \"string\", \"required\": false, \"alwaysStored\": true, \"default\": \"\"}"' \
  check "an always-stored attribute added" fails "names.json drops or changes"
change=':' base=no-manifest check "a base without the manifest" fails "without its MANIFEST.sha256"
change=':' base=missing check "the base ref missing" fails "base ref 'missing' is missing"
wait_checks
base=main
git_repo checkout --quiet --force main
git_repo clean --quiet -fdx
bin="$work/bin"
mkdir -p "$bin"
for tool in bash git sha256sum sort sed find grep comm wc cat dirname env; do
  ln -s "$(command -v "$tool")" "$bin/$tool"
done
if output="$(PATH="$bin" bash "$repo/scripts/check-fixtures.sh" 2>&1)"; then
  fail "jq absent: should fail, passed"
elif [[ "$output" != *"jq is required"* ]]; then
  fail "jq absent: said: $output"
fi
git_repo checkout --quiet --force main
git_repo clean --quiet -fdx
printf x > "$repo/$dir/stray.json"
if output="$(FIXTURES_APPEND_ONLY=0 bash "$repo/scripts/check-fixtures.sh" 2>&1)"; then
  fail "an untracked file: should fail, passed"
elif [[ "$output" != *"stray.json is untracked"* ]]; then
  fail "an untracked file: said: $output"
fi
git_repo checkout --quiet --force main
git_repo clean --quiet -fdx
git_repo checkout --quiet -b develop
printf '<rich-text v="1"><p>dev</p></rich-text>' > "$repo/$dir/dev.xml"
rehash
git_repo add --all
git_repo commit --quiet -m "add develop fixture"
git_repo checkout --quiet -b feat-dev
rm "$repo/$dir/dev.xml"
rehash
git_repo add --all
if output="$(bash "$repo/scripts/check-fixtures.sh" 2>&1)"; then
  fail "default base develop: deleting develop fixture should fail, passed"
elif [[ "$output" != *"dev.xml changed or went since 'develop'"* ]]; then
  fail "default base develop: said: $output"
fi
if ! output="$(FIXTURES_BASE=main bash "$repo/scripts/check-fixtures.sh" 2>&1)"; then
  fail "explicit FIXTURES_BASE=main with develop present: should pass, failed: $output"
fi

if ((failures)); then
  printf 'check-fixtures.test: %d failed\n' "$failures" >&2
  exit 1
fi
printf 'check-fixtures.test: ok\n'
