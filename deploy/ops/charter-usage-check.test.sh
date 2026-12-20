#!/bin/bash
# A check of charter-usage-check.sh's seen-state commit on scratch dirs: the alert
# command beside it is a stub that fails while $T/alert.fail exists. A failed
# delivery must leave usage-seen.json untouched so the next run retries the same
# event; a delivered one commits it. Run it beside charter-usage-check.sh:
# bash charter-usage-check.test.sh
set -u
here="$(cd "$(dirname "$0")" && pwd)"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0
mkdir -p "$T/bin" "$T/state" "$T/data"
cp "$here/charter-usage-check.sh" "$T/bin/"
cat > "$T/bin/charter-alert.sh" <<'STUB'
#!/bin/bash
echo "$*" >> "$ALERT_LOG"
[ -f "$ALERT_FAIL" ] && exit 1
exit 0
STUB
chmod +x "$T/bin/charter-alert.sh"
cat > "$T/data/door-ledger.json" <<'JSON'
[{"leaseId":"lease-outside-1","payer":"0x1111111111111111111111111111111111111111","createdAt":1000,"ticksPaidByRenter":1,"offer":{"id":"home-1"}}]
JSON
# Not a first run: an existing seen state with nothing in it.
echo '{"leases":[],"renewed":[],"pitches":[],"decided":[],"residents":[],"claims":[]}' > "$T/state/usage-seen.json"
run() {
  CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$T/state" CHARTER_DOOR_DATA="$T/data" \
    ALERT_LOG="$T/alerts.log" ALERT_FAIL="$T/alert.fail" bash "$T/bin/charter-usage-check.sh" --alert
}
seen() { grep -c 'lease-outside-1' "$T/state/usage-seen.json" 2>/dev/null; }
check() { # check <label> <want 0|1> <got>
  if [ "$2" = "$3" ]; then echo "  pass: $1"; else echo "  FAIL: $1 (want $2, got $3)"; fails=$((fails + 1)); fi
}

touch "$T/alert.fail"
run; check "a failed delivery exits non-zero" 1 "$([ "$?" != 0 ] && echo 1 || echo 0)"
check "a failed delivery leaves the event unseen" 0 "$(seen)"
rm -f "$T/alert.fail"
run; check "the retry delivers and exits 0" 0 "$?"
check "the delivered event is committed as seen" 1 "$(seen)"
before=$(grep -c 'usage event' "$T/alerts.log")
run; check "nothing new exits 0" 0 "$?"
check "a seen event is not delivered again" "$before" "$(grep -c 'usage event' "$T/alerts.log")"

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED: $fails"; exit 1; fi
