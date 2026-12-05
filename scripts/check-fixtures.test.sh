#!/usr/bin/env bash
# Test scripts/check-fixtures.sh, its append-only path included (enabled
# here with FIXTURES_APPEND_ONLY=1 although it is off until DR-0068
# package 5), against a temporary git repository holding a copy of the
# script and a small fixture directory with the real names.json.
# Called from scripts/check-specs.sh, so `make spec-check` runs it.
set -euo pipefail

command -v jq >/dev/null || {
  printf 'check-fixtures.test: jq is required (install jq; see README.md)\n' >&2
  exit 1
}

cd "$(dirname "$0")/.."
root="$PWD"
export LC_ALL=C
# Hermetic: no repository, configuration, or hook of the caller's (a git
# hook runs with GIT_DIR and the like set) reaches the temporary one.
# shellcheck disable=SC2046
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

# Writes the manifest of the fixture directory, as the crate does.
rehash() {
  (cd "$repo/$dir" && find . -maxdepth 1 -type f ! -name MANIFEST.sha256 -printf '%f\n' \
    | sort | xargs sha256sum > MANIFEST.sha256)
}

# Rewrites names.json with a jq program.
names() {
  jq "$1" "$repo/$dir/names.json" > "$work/names.json"
  mv "$work/names.json" "$repo/$dir/names.json"
}

rehash
git_repo init --quiet --initial-branch=main
git_repo add --all
git_repo commit --quiet -m base

# A base on which the version directory has no manifest.
git_repo checkout --quiet -b no-manifest
git_repo rm --quiet "$dir/MANIFEST.sha256"
git_repo commit --quiet -m "no manifest"
git_repo checkout --quiet main

# Runs the check with the append-only path on, after `change`; expects it
# to pass (`ok`) or to fail naming `message`. Every case starts from main.
check() {
  local name="$1" want="$2" message="${3:-}" output status
  git_repo checkout --quiet --force main
  git_repo clean --quiet -fdx
  eval "$change"
  rehash
  git_repo add --all
  set +e
  output="$(FIXTURES_APPEND_ONLY=1 FIXTURES_BASE="${base:-main}" bash "$repo/scripts/check-fixtures.sh" 2>&1)"
  status=$?
  set -e
  if [[ "$want" == ok && $status -ne 0 ]]; then
    fail "$name: should pass, failed: $output"
  elif [[ "$want" == fails && $status -eq 0 ]]; then
    fail "$name: should fail, passed"
  elif [[ "$want" == fails && "$output" != *"$message"* ]]; then
    fail "$name: should fail with '$message', said: $output"
  fi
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
base=main

# Without jq, the append-only path fails rather than passes.
git_repo checkout --quiet --force main
git_repo clean --quiet -fdx
bin="$work/bin"
mkdir -p "$bin"
for tool in bash git sha256sum sort sed find grep comm wc cat dirname env; do
  ln -s "$(command -v "$tool")" "$bin/$tool"
done
if output="$(PATH="$bin" FIXTURES_APPEND_ONLY=1 bash "$repo/scripts/check-fixtures.sh" 2>&1)"; then
  fail "jq absent: should fail, passed"
elif [[ "$output" != *"jq is required"* ]]; then
  fail "jq absent: said: $output"
fi

# An untracked file fails even with the append-only path off.
git_repo checkout --quiet --force main
git_repo clean --quiet -fdx
printf x > "$repo/$dir/stray.json"
if output="$(bash "$repo/scripts/check-fixtures.sh" 2>&1)"; then
  fail "an untracked file: should fail, passed"
elif [[ "$output" != *"stray.json is untracked"* ]]; then
  fail "an untracked file: said: $output"
fi

if ((failures)); then
  printf 'check-fixtures.test: %d failed\n' "$failures" >&2
  exit 1
fi
printf 'check-fixtures.test: ok\n'
