#!/usr/bin/env bash
# Rebuilds documents_search (the query-side v2 projection) from the stored
# documents_v2 JSON, walking the paged /admin/build-search route until
# exhausted. No flavor argument: the walk is key-ordered across flavors.
# Requires ADMIN_TOKEN in the environment. START_CURSOR resumes the walk
# after that key. END_KEY stops the walk after the page whose last key
# reaches it. PAGE_WAIT waits that many seconds between pages, to keep
# the read load of the walk low. A page that fails with a network error or a 5xx status
# is tried MAX_ATTEMPTS times, with a wait of RETRY_DELAY seconds that
# doubles after each failure. Any other status stops the walk at once.
set -euo pipefail
BASE_URL="${BASE_URL:-https://api.relaton.org}"
LIMIT="${LIMIT:-300}"
MAX_ATTEMPTS="${MAX_ATTEMPTS:-5}"
RETRY_DELAY="${RETRY_DELAY:-5}"
PAGE_WAIT="${PAGE_WAIT:-0}"
END_KEY="${END_KEY:-}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN}"
[[ "$MAX_ATTEMPTS" =~ ^[1-9][0-9]*$ ]] || { echo "MAX_ATTEMPTS must be a positive integer" >&2; exit 1; }
[[ "$RETRY_DELAY" =~ ^[0-9]+$ ]] || { echo "RETRY_DELAY must be a whole number of seconds" >&2; exit 1; }
[[ "$PAGE_WAIT" =~ ^[0-9]+$ ]] || { echo "PAGE_WAIT must be a whole number of seconds" >&2; exit 1; }
[[ "$LIMIT" =~ ^[1-9][0-9]*$ ]] || { echo "LIMIT must be a positive integer" >&2; exit 1; }

DRY_RUN="${DRY_RUN:-}"
body_file=$(mktemp)
tally_file=$(mktemp)
trap 'rm -f "$body_file" "$tally_file"' EXIT
echo '{"scanned": 0, "changed": {}, "samples": []}' >"$tally_file"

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
if sys.argv[2] in ('scanned', 'written', 'datesWritten'):
    print(int(page.get(sys.argv[2]) or 0))
else:
    print(page.get(sys.argv[2]) or '', end='')
" "$resp" "$1" 2>/dev/null
}

add_to_tally() {
  python3 -c "
import json, sys
tally_path, page = sys.argv[1], json.loads(sys.argv[2])
with open(tally_path) as f:
    tally = json.load(f)
tally['scanned'] += int(page.get('scanned') or 0)
for flavor, counts in (page.get('changed') or {}).items():
    total = tally['changed'].setdefault(flavor, {'rows': 0, 'norm': 0, 'undated_norm': 0, 'allparts_norm': 0})
    for column, n in counts.items():
        total[column] = total.get(column, 0) + int(n)
for sample in page.get('samples') or []:
    same = [s for s in tally['samples'] if s['flavor'] == sample['flavor'] and s['column'] == sample['column']]
    if len(same) < 5:
        tally['samples'].append(sample)
with open(tally_path, 'w') as f:
    json.dump(tally, f)
" "$tally_file" "$resp"
}

cursor="${START_CURSOR:-}"
total=0
total_written=0
total_dates_written=0
while :; do
  url="$BASE_URL/admin/build-search?limit=$LIMIT"
  if [ "$DRY_RUN" = "1" ]; then url="$url&dry_run=1"; fi
  [ -n "$cursor" ] && url="$url&cursor=$(python3 -c "import urllib.parse,sys; print(urllib.parse.quote(sys.argv[1], safe=''))" "$cursor")"
  resp=$(fetch_page "$url")
  if ! scanned=$(page_field scanned) || ! next=$(page_field nextCursor) || ! last_key=$(page_field lastKey); then
    echo "unreadable response at cursor=${cursor}: $resp" >&2
    exit 1
  fi
  total=$((total + scanned))
  if [ "$DRY_RUN" = "1" ]; then
    add_to_tally
    echo "cursor=${cursor:0:30} scanned=$scanned total=$total"
  else
    written=$(page_field written)
    dates_written=$(page_field datesWritten)
    total_written=$((total_written + written))
    total_dates_written=$((total_dates_written + dates_written))
    echo "cursor=${cursor:0:30} scanned=$scanned written=$written dates_written=$dates_written total=$total"
  fi
  [ -n "$next" ] || break
  if [ -n "$END_KEY" ] && python3 -c "import sys; sys.exit(0 if sys.argv[1] >= sys.argv[2] else 1)" "$last_key" "$END_KEY"; then
    echo "reached END_KEY=${END_KEY} at ${last_key}"
    break
  fi
  cursor=$next
  [ "$PAGE_WAIT" = "0" ] || sleep "$PAGE_WAIT"
done
if [ "$DRY_RUN" = "1" ]; then
  echo "dry run summary: $(cat "$tally_file")"
  if [ -n "${DRY_RUN_REPORT:-}" ]; then cp "$tally_file" "$DRY_RUN_REPORT"; fi
  echo "build-search dry run complete: $total rows"
else
  echo "build-search complete: $total rows, $total_written written, $total_dates_written dates written"
fi
