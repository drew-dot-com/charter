#!/bin/bash
# Test for charter-allow-check.sh against scratch health files: fresh is ok,
# stale and problems fail, a stamp far in the future fails instead of reading
# fresh until the clock catches up, and a health file that does not parse as
# {at, problems} fails instead of reading ok.
#   bash deploy/ops/charter-allow-check.test.sh   (needs bash 4+, jq)
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/home/data" "$T/state"
fails=0
run() {
  env -u TELEGRAM_BOT_TOKEN_FILE -u TELEGRAM_CHAT_ID -u NTFY_URL \
    CHARTER_OPS_ENV=/nonexistent CHARTER_ALLOW_HOME="${TEST_HOME:-$T/home}" \
    CHARTER_OPS_STATE="$T/state" "$here/charter-allow-check.sh" "$@"
}
expect() { if grep -q "$1" <<<"$2"; then echo "PASS $1"; else echo "FAIL missing: $1"; echo "$2"; fails=1; fi; }
expect_absent() { if grep -q "$1" <<<"$2"; then echo "FAIL unexpected: $1"; echo "$2"; fails=1; else echo "PASS absent: $1"; fi; }
now=$(( $(date +%s) * 1000 ))
write() { printf '%s' "$1" > "$T/home/data/health.json"; }

# 1. Fresh, no problems: ok (control).
write "{\"at\":$now,\"problems\":[]}"
out=$(run --alert); rc=$?
[ "$rc" = 0 ] && echo "PASS exit 0 on fresh health file" || { echo "FAIL exit $rc on fresh health file"; echo "$out"; fails=1; }
expect '^ok: the biller' "$out"

# 2. A stamp a little in the future is ordinary clock skew: still ok, and the
# age shown is never negative.
write "{\"at\":$(( now + 60000 )),\"problems\":[]}"
out=$(run); rc=$?
[ "$rc" = 0 ] && echo "PASS exit 0 on stamp 1 minute in the future" || { echo "FAIL exit $rc on stamp 1 minute in the future"; echo "$out"; fails=1; }
expect 'last cycle was 0 s ago' "$out"

# 3. A stamp far in the future fails and alerts (FAIL_AFTER is 2, so the second
# run is the one that stamps the alert), instead of reading fresh for a day.
write "{\"at\":$(( now + 86400000 )),\"problems\":[]}"
out=$(run --alert); rc=$?
[ "$rc" = 1 ] && echo "PASS exit 1 on stamp a day in the future" || { echo "FAIL exit $rc on stamp a day in the future"; echo "$out"; fails=1; }
expect '^FAIL: the biller.*health stamp is .* minutes in the future' "$out"
expect_absent '^ok:' "$out"
out=$(run --alert); rc=$?
[ "$(cat "$T/state/allow.state" 2>/dev/null)" = fail ] && echo "PASS future stamp alerts fail" || { echo "FAIL future stamp alert state $(cat "$T/state/allow.state" 2>/dev/null)"; fails=1; }

# 4. Stale still fails as stale, and problems still fail (controls).
write "{\"at\":$(( now - 3600000 )),\"problems\":[]}"
out=$(run); rc=$?
[ "$rc" = 1 ] && echo "PASS exit 1 on stale health file" || { echo "FAIL exit $rc on stale health file"; echo "$out"; fails=1; }
expect 'last cycle was 60 minutes ago' "$out"
write "{\"at\":$now,\"problems\":[{\"key\":\"held\",\"msg\":\"waiting\",\"at\":$now}]}"
out=$(run); rc=$?
[ "$rc" = 1 ] && echo "PASS exit 1 on reported problems" || { echo "FAIL exit $rc on reported problems"; echo "$out"; fails=1; }
expect '^FAIL: 1 problem(s): held: waiting' "$out"

# 5. A health file that does not parse as {at, problems} fails, never ok.
for bad in \
  'not json{{{' \
  '' \
  '[]' \
  "{\"problems\":[]}" \
  "{\"at\":\"$now\",\"problems\":[]}" \
  "{\"at\":$now.5,\"problems\":[]}" \
  "{\"at\":-1,\"problems\":[]}" \
  "{\"at\":$now}" \
  "{\"at\":$now,\"problems\":\"none\"}"
do
  write "$bad"
  out=$(run); rc=$?
  [ "$rc" = 1 ] && echo "PASS exit 1 on malformed health file: ${bad:-<empty>}" || { echo "FAIL exit $rc on malformed health file: ${bad:-<empty>}"; echo "$out"; fails=1; }
  expect 'does not parse' "$out"
  expect_absent '^ok:' "$out"
done

# 6. Missing file with the home present fails; no home at all skips (controls).
rm -f "$T/home/data/health.json"
out=$(run); rc=$?
[ "$rc" = 1 ] && echo "PASS exit 1 on missing health file" || { echo "FAIL exit $rc on missing health file"; echo "$out"; fails=1; }
expect 'is missing' "$out"
out=$(TEST_HOME="$T/no-such-home" run); rc=$?
[ "$rc" = 0 ] && echo "PASS exit 0 with no biller home" || { echo "FAIL exit $rc with no biller home"; echo "$out"; fails=1; }
expect '^skip:' "$out"

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED"; exit 1; fi
