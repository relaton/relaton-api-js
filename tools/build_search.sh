#!/usr/bin/env bash
# Rebuilds documents_search (the query-side v2 projection) from the stored
# documents_v2 JSON, walking the paged /admin/build-search route until
# exhausted. No flavor argument: the walk is key-ordered across flavors.
# Requires ADMIN_TOKEN in the environment. START_CURSOR resumes the walk
# after that key. A page that fails with a network error or a 5xx status
# is tried MAX_ATTEMPTS times, with a wait of RETRY_DELAY seconds that
# doubles after each failure. Any other status stops the walk at once.
set -euo pipefail
BASE_URL="${BASE_URL:-https://api.relaton.org}"
LIMIT="${LIMIT:-300}"
MAX_ATTEMPTS="${MAX_ATTEMPTS:-5}"
RETRY_DELAY="${RETRY_DELAY:-5}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN}"
[[ "$MAX_ATTEMPTS" =~ ^[1-9][0-9]*$ ]] || { echo "MAX_ATTEMPTS must be a positive integer" >&2; exit 1; }
[[ "$RETRY_DELAY" =~ ^[0-9]+$ ]] || { echo "RETRY_DELAY must be a whole number of seconds" >&2; exit 1; }

body_file=$(mktemp)
trap 'rm -f "$body_file"' EXIT

fetch_page() {
  local url=$1 attempt=1 delay=$RETRY_DELAY status
  while :; do
    : >"$body_file"
    status=$(curl -sS -o "$body_file" -w '%{http_code}' -X POST "$url" -H "Authorization: Bearer $ADMIN_TOKEN" 2>&1) || true
    case "$status" in
      2??) cat "$body_file"; return 0 ;;
      5??|000|*[!0-9]*) ;;
      *)
        echo "HTTP $status at cursor=${cursor}: $(cat "$body_file")" >&2
        echo "build-search stopped. Resume with START_CURSOR=${cursor}" >&2
        return 1 ;;
    esac
    echo "attempt $attempt/$MAX_ATTEMPTS failed at cursor=${cursor}: HTTP $status $(cat "$body_file" 2>/dev/null)" >&2
    if [ "$attempt" -ge "$MAX_ATTEMPTS" ]; then
      echo "build-search stopped. Resume with START_CURSOR=${cursor}" >&2
      return 1
    fi
    sleep "$delay"
    attempt=$((attempt + 1))
    delay=$((delay * 2))
  done
}

page_field() {
  python3 -c "
import json, sys
page = json.loads(sys.argv[1])
if sys.argv[2] == 'scanned':
    print(int(page.get('scanned') or 0))
else:
    print(page.get('nextCursor') or '', end='')
" "$resp" "$1" 2>/dev/null
}

cursor="${START_CURSOR:-}"
total=0
while :; do
  url="$BASE_URL/admin/build-search?limit=$LIMIT"
  [ -n "$cursor" ] && url="$url&cursor=$(python3 -c "import urllib.parse,sys; print(urllib.parse.quote(sys.argv[1], safe=''))" "$cursor")"
  resp=$(fetch_page "$url")
  if ! scanned=$(page_field scanned) || ! next=$(page_field nextCursor); then
    echo "unreadable response at cursor=${cursor}: $resp" >&2
    exit 1
  fi
  total=$((total + scanned))
  echo "cursor=${cursor:0:30} scanned=$scanned total=$total"
  [ -n "$next" ] || break
  cursor=$next
done
echo "build-search complete: $total rows"
