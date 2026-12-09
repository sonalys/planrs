#!/usr/bin/env bash
# Compile the Rust workspace tests once and execute all test binaries in
# parallel (DR-0080). `cargo test --workspace` executes test binaries one by
# one serially even on high-core machines; running them concurrently (heaviest
# suites first) cuts wall-clock test time dramatically without skipping a
# single test.
#
# Environment overrides:
#   PLANRS_TEST_SERIAL=1     fall back to plain `cargo test`
#   PLANRS_TEST_JOBS=N       max concurrent test binaries (default: min(nproc, 8))
#   PLANRS_TEST_VERBOSE=1    print passing binary output too (default: failures only)
set -euo pipefail

if [[ ${PLANRS_TEST_SERIAL:-0} == 1 ]] || ! command -v jq >/dev/null 2>&1; then
  exec cargo test --workspace --all-targets --all-features "$@"
fi

# Any extra args (such as test filters) pass through to plain cargo test.
if (($# > 0)); then
  exec cargo test --workspace --all-targets --all-features "$@"
fi

tmp_dir=$(mktemp -d "${TMPDIR:-/tmp}/planrs-rust-tests.XXXXXX")
trap 'rm -rf -- "$tmp_dir"' EXIT

artifacts_json="$tmp_dir/artifacts.jsonl"
t_build0=$(date +%s%3N)
cargo test --workspace --all-targets --all-features --no-run \
  --message-format=json-render-diagnostics >"$artifacts_json"
t_build1=$(date +%s%3N)
printf 'cargo-test-parallel: compiled test targets in %dms\n' "$((t_build1 - t_build0))"

# Extract executable test binaries (priority\tlabel\tmanifest_dir\texecutable),
# scheduling heaviest suites first (LPT) to minimize tail latency.
manifest_list="$tmp_dir/binaries.tsv"
jq -r '
  select(.reason == "compiler-artifact" and .executable != null and .profile.test == true)
  | (.target.name) as $tname
  | (.target.kind[0] // "test") as $tkind
  | (.package_id | split("#")) as $pid
  | (if (($pid[1]? // "") | contains("@")) then ($pid[1] | split("@")[0]) else ($pid[0] | split("/")[-1]) end) as $pkg
  | (.manifest_path | sub("/Cargo\\.toml$"; "")) as $mdir
  | (if ($tname | test("robustness")) then 0
     elif ($pkg == "planrs" and $tname == "planrs" and $tkind == "lib") then 1
     elif ($tname | test("integration|conformance")) then 2
     elif ($pkg | test("planrs-automation|planrs-crdt")) then 3
     else 5 end) as $prio
  | "\($prio)\t\($pkg)/\($tname)[\($tkind)]\t\($mdir)\t\(.executable)"
' "$artifacts_json" | LC_ALL=C sort -u | LC_ALL=C sort -t$'\t' -k1,1n -k2,2 >"$manifest_list"

mapfile -t entries <"$manifest_list"
if ((${#entries[@]} == 0)); then
  echo "cargo-test-parallel: no test binaries found" >&2
  exit 1
fi

cpus=$(nproc 2>/dev/null || echo 4)
max_jobs=${PLANRS_TEST_JOBS:-$((cpus < 8 ? cpus : 8))}
((max_jobs < 1)) && max_jobs=1
per_bin_threads=$((cpus / 2))
((per_bin_threads < 2)) && per_bin_threads=2

# Stream concise per-binary progress on fd 3 while keeping full logs buffered.
exec 3>&1

declare -a pids=() labels=() logs=() rcfiles=()
active=0
idx=0

for entry in "${entries[@]}"; do
  IFS=$'\t' read -r _prio label mdir exe <<<"$entry"
  log="$tmp_dir/test-$idx.log"
  rcfile="$tmp_dir/test-$idx.rc"
  labels+=("$label")
  logs+=("$log")
  rcfiles+=("$rcfile")
  (
    t0=$(date +%s%3N)
    rc=0
    (
      cd "$mdir"
      CARGO_MANIFEST_DIR="$mdir" "$exe" --test-threads="$per_bin_threads"
    ) >"$log" 2>&1 || rc=$?
    printf '%d\n' "$rc" >"$rcfile"
    t1=$(date +%s%3N)
    elapsed=$((t1 - t0))
    summary=$(grep -E '^test result:' "$log" | tail -n1 || true)
    if ((rc == 0)); then
      printf '  PASS %-36s (%dms) %s\n' "$label" "$elapsed" "$summary" >&3
    else
      printf '  FAIL %-36s (%dms) exit=%d\n' "$label" "$elapsed" "$rc" >&3
    fi
    exit "$rc"
  ) &
  pids+=("$!")
  idx=$((idx + 1))
  active=$((active + 1))

  if ((active >= max_jobs)); then
    wait -n 2>/dev/null || true
    active=$((active - 1))
  fi
done

wait || true

failed=0
for ((i = 0; i < ${#pids[@]}; i++)); do
  rc=$(cat "${rcfiles[$i]}" 2>/dev/null || echo 1)
  if ((rc != 0)); then
    failed=$rc
    printf '\n=== FAILED: %s ===\n' "${labels[$i]}" >&2
    cat "${logs[$i]}" >&2
  elif [[ ${PLANRS_TEST_VERBOSE:-0} == 1 ]]; then
    cat "${logs[$i]}"
  fi
done

exec 3>&-

t_done=$(date +%s%3N)
if ((failed != 0)); then
  printf 'cargo-test-parallel: FAILED (%d binaries, exec %dms, total %dms)\n' \
    "${#entries[@]}" "$((t_done - t_build1))" "$((t_done - t_build0))" >&2
  exit "$failed"
fi

printf 'cargo-test-parallel: ok (%d binaries, exec %dms, total %dms)\n' \
  "${#entries[@]}" "$((t_done - t_build1))" "$((t_done - t_build0))"
