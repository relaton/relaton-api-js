#!/usr/bin/env bash
# Apply the D1 migrations to one database, with 3 tries. A dark-side
# import can overload the database (code 7429), and a long statement can
# pass the request limit (code 7009). wrangler skips the migration files
# that are already applied, so a new try runs only the files still missing.
set -uo pipefail

database="$1"
for attempt in 1 2 3; do
  if npx wrangler d1 migrations apply "$database" --remote 2>&1 | tee migrate.log; then
    exit 0
  fi
  if ! grep -Eqi '7429|7009|overloaded|upstream service unavailable|long-running import|import is in progress' migrate.log; then
    exit 1
  fi
  if [ "$attempt" -lt 3 ]; then
    echo "migrations of ${database} failed on a busy database (try ${attempt}), waiting 60 s"
    sleep 60
  fi
done
exit 1
