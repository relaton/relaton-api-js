#!/usr/bin/env bash
# Print a directory whose checkout is the commit that the Worker runs now
# (the DEPLOYED_SHA var), with its dependencies installed. A lane change
# (promote, degrade) is a Worker deploy, so it must run from that commit:
# an ingest run that started before a merge would otherwise deploy older
# code. When the deployed commit is not known, or is this checkout, it
# prints the current directory.
set -euo pipefail

deployed=$(node --experimental-strip-types scripts/d1_flip.ts status | jq -r '.deployed_sha // empty')
head=$(git rev-parse HEAD)
if [ -z "$deployed" ] || [ "$deployed" = "$head" ]; then
  pwd
  exit 0
fi

dir="${RUNNER_TEMP:-/tmp}/lane-${deployed}"
if [ ! -d "$dir" ]; then
  echo "lane checkout: this run is at ${head}, the Worker runs ${deployed}" >&2
  git fetch --quiet --depth 1 origin "$deployed" >&2
  git worktree add --quiet --detach "$dir" "$deployed" >&2
  (cd "$dir" && npm ci --silent) >&2
fi
echo "$dir"
