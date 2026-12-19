#!/bin/bash
# A check of charter-usage-check.sh's seen-state commit on scratch dirs: events are marked
# seen only once every alert is delivered. Run it beside the script:
# bash charter-usage-check.test.sh
set -u
here="$(cd "$(dirname "$0")" && pwd)"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/state" "$T/data"
fails=0
check() { # check <label> <condition...>
  local label="$1"; shift
  if "$@"; then echo "  pass: $label"; else echo "  FAIL: $label"; fails=$((fails + 1)); fi
}
run() { CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$T/state" CHARTER_DOOR_DATA="$T/data" \
  TELEGRAM_BOT_TOKEN_FILE="${TELEGRAM_BOT_TOKEN_FILE:-}" TELEGRAM_CHAT_ID="${TELEGRAM_CHAT_ID:-}" NTFY_URL= \
  bash "$here/charter-usage-check.sh" --alert; }
echo '[]' > "$T/data/door-ledger.json"
printf '%s\n' '{"grantId":"g123456789","name":"Ada","state":"queued","createdAt":1}' > "$T/data/grants.jsonl"
echo '{"leases":[],"renewed":[],"pitches":[],"decided":[],"residents":[],"claims":[]}' > "$T/state/usage-seen.json"

# A named but unusable Telegram channel: delivery fails, the pitch stays unseen.
TELEGRAM_CHAT_ID=1 run; rc=$?
check "failed delivery exits nonzero" test "$rc" -ne 0
check "failed delivery leaves the pitch unseen" bash -c "! grep -q g123456789 '$T/state/usage-seen.json'"
check "failed delivery leaves no candidate behind" bash -c "test -z \"\$(ls '$T/state'/usage-seen.json.tmp.* 2>/dev/null)\""

# No channel (log-only): the same pitch is delivered to the log and only then marked seen.
run; rc=$?
check "log-only delivery exits 0" test "$rc" -eq 0
check "delivered pitch is marked seen" grep -q g123456789 "$T/state/usage-seen.json"
check "the event reached the log" grep -q 'EVENT:.*new grant pitch' "$T/state/alerts.log"

# An overlapping run's candidate is never committed or deleted by this run:
# a foreign usage-seen.json.tmp.* survives both a failed and a delivered run,
# and only this run's own events are marked seen.
echo '{"leases":[],"renewed":[],"pitches":["foreign-event"],"decided":[],"residents":[],"claims":[]}' > "$T/state/usage-seen.json.tmp.99999"
printf '%s\n' '{"grantId":"h987654321","name":"Bo","state":"queued","createdAt":2}' >> "$T/data/grants.jsonl"
TELEGRAM_CHAT_ID=1 run; rc=$?
check "overlap failed delivery exits nonzero" test "$rc" -ne 0
check "foreign candidate survives a failed run" grep -q foreign-event "$T/state/usage-seen.json.tmp.99999"
check "failed run does not commit the foreign event" bash -c "! grep -q foreign-event '$T/state/usage-seen.json'"
run; rc=$?
check "overlap delivered run exits 0" test "$rc" -eq 0
check "delivered run marks only its own event seen" grep -q h987654321 "$T/state/usage-seen.json"
check "delivered run does not commit the foreign event" bash -c "! grep -q foreign-event '$T/state/usage-seen.json'"
check "foreign candidate survives a delivered run" grep -q foreign-event "$T/state/usage-seen.json.tmp.99999"
rm -f "$T/state/usage-seen.json.tmp.99999"

# Nothing new: still exits 0 and keeps the seen state.
run; rc=$?
check "nothing new exits 0" test "$rc" -eq 0
check "seen state survives a quiet run" grep -q g123456789 "$T/state/usage-seen.json"

# A first run records what is already there and sends nothing.
rm -rf "$T/state"; mkdir -p "$T/state"
run; rc=$?
check "first run exits 0" test "$rc" -eq 0
check "first run records the pitch as seen" grep -q g123456789 "$T/state/usage-seen.json"

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED: $fails"; exit 1; fi
