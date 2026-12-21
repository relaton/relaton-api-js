#!/usr/bin/env bash
# Run a d1_flip lane change (promote, degrade) from the commit that the
# Worker runs now. The lane lock can make the change wait behind a deploy
# that puts a newer commit live; d1_flip then exits 3, and this script
# makes a checkout of the new commit and tries again.
set -uo pipefail

for attempt in 1 2 3; do
  if ! lane_dir=$(scripts/lane_checkout.sh); then
    echo "lane run: no checkout of the deployed commit, running from this checkout" >&2
    lane_dir=.
  fi
  (cd "$lane_dir" && node --experimental-strip-types scripts/d1_flip.ts "$@")
  code=$?
  if [ "$code" -ne 3 ]; then
    exit "$code"
  fi
  echo "lane run: the deployed commit changed (try ${attempt}), checking it out again" >&2
done
exit 3
