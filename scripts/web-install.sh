#!/usr/bin/env bash
# Install web/node_modules only when missing or out of sync with package.json,
# bun.lock, or web/patches/ (DR-0080). Uses --prefer-offline so cached packages
# install without registry round-trips.
#
# Usage: scripts/web-install.sh [--force]

set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
web_dir="$root/web"
stamp_file="$web_dir/node_modules/.planrs-deps.sha256"

force=0
while (($#)); do
  case $1 in
    --force) force=1 ;;
    -h | --help)
      echo "Usage: scripts/web-install.sh [--force]"
      exit 0
      ;;
    *)
      echo "web-install: unknown option $1" >&2
      exit 2
      ;;
  esac
  shift
done

deps_hash() {
  (
    cd "$web_dir"
    {
      sha256sum package.json bun.lock
      if [[ -d patches ]]; then
        find patches -type f | LC_ALL=C sort | xargs -d '\n' -r sha256sum
      fi
    } | sha256sum | awk '{print $1}'
  )
}

want=$(deps_hash)
if ((force == 0)) && [[ -d "$web_dir/node_modules" ]]; then
  if [[ -f "$stamp_file" && "$(cat "$stamp_file" 2>/dev/null || true)" == "$want" ]]; then
    exit 0
  fi
  # Backwards compatibility: an existing node_modules installed before this
  # stamp existed is assumed current if newer than bun.lock and package.json.
  if [[ ! -f "$stamp_file" && "$web_dir/node_modules" -nt "$web_dir/bun.lock" && "$web_dir/node_modules" -nt "$web_dir/package.json" ]]; then
    printf '%s\n' "$want" >"$stamp_file" 2>/dev/null || true
    exit 0
  fi
fi

(
  cd "$web_dir"
  bun install --frozen-lockfile --prefer-offline
)
printf '%s\n' "$want" >"$stamp_file"
