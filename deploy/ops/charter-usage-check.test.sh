#!/bin/bash
# A check of charter-usage-check.sh --alert delivery failure on a scratch ledger and state dir:
# an event whose send fails must not be recorded as seen, so the next run retries it; once a
# channel delivers (or none is configured, log-only) it is recorded once and not repeated.
# Run it beside charter-usage-check.sh: bash charter-usage-check.test.sh
set -u
here="$(cd "$(dirname "$0")" && pwd)"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/state" "$T/data"
fails=0
check() { # check <label> <got> <want>
  if [ "$2" = "$3" ]; then echo "  pass: $1"; else echo "  FAIL: $1 (got $2, want $3)"; fails=$((fails + 1)); fi
}
seen_lease() { local n; n=$(grep -c 'lease123456' "$T/state/usage-seen.json" 2>/dev/null); echo "${n:-0}"; }
events() { local n; n=$(grep -c 'EVENT:' "$T/state/alerts.log" 2>/dev/null); echo "${n:-0}"; }
run() { CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$T/state" CHARTER_DOOR_DATA="$T/data" \
  bash "$here/charter-usage-check.sh" --alert >/dev/null 2>&1; echo $?; }

cat > "$T/data/door-ledger.json" <<'JSON'
[{"leaseId":"lease123456","payer":"0x1111111111111111111111111111111111111111","createdAt":1,"ticksPaidByRenter":1,"offer":{"id":"home"}}]
JSON
echo '{"leases":[],"renewed":[],"pitches":[],"decided":[],"residents":[],"claims":[]}' > "$T/state/usage-seen.json"

# Unreachable ntfy: the send fails, the run exits 1, and the lease is not marked seen.
check "failed send exits 1" "$(NTFY_URL=http://127.0.0.1:9/topic run)" 1
check "failed send leaves the event unseen" "$(seen_lease)" 0
check "the event was attempted once" "$(events)" 1

# The next run retries the same event instead of printing "nothing new".
check "retry with the channel still down exits 1" "$(NTFY_URL=http://127.0.0.1:9/topic run)" 1
check "the event was attempted again" "$(events)" 2
check "still unseen after the failed retry" "$(seen_lease)" 0

# No channel configured (log-only): recorded once, then not repeated.
check "log-only run exits 0" "$(run)" 0
check "log-only run records the event as seen" "$(seen_lease)" 1
check "log-only run attempted the event" "$(events)" 3
check "next run exits 0" "$(run)" 0
check "recorded event is not repeated" "$(events)" 3

# A first run (no seen file) records what is already there and sends nothing.
rm -f "$T/state/usage-seen.json"
check "first run exits 0" "$(run)" 0
check "first run records the existing lease" "$(seen_lease)" 1
check "first run sends nothing" "$(events)" 3

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED: $fails"; exit 1; fi
