#!/bin/bash
# Test for charter-allow-check.sh against a scratch home: a health stamp far in
# the future (clock stepped back after the file was written) must FAIL like a
# stale one, not read ok until the clock catches up; ordinary skew still passes.
#   bash deploy/ops/charter-allow-check.test.sh      (needs bash 4+, jq)
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/home/data" "$T/state"
fails=0
run() { CHARTER_ALLOW_HOME="$T/home" ALLOW_FAIL_AFTER=1 CHARTER_OPS_STATE="$T/state" "$here/charter-allow-check.sh" "$@"; }
expect() { if grep -q "$1" <<<"$2"; then echo "PASS $1"; else echo "FAIL missing: $1"; echo "$2"; fails=1; fi; }
now_ms=$(( $(date +%s) * 1000 ))

# 1. Stamp a day in the future: exit 1, FAIL, alert state fail.
echo "{\"at\":$((now_ms + 86400000)),\"problems\":[]}" > "$T/home/data/health.json"
out=$(run --alert); rc=$?
[ "$rc" = 1 ] && echo "PASS exit 1 on future stamp" || { echo "FAIL exit $rc on future stamp"; echo "$out"; fails=1; }
expect '^FAIL: .*last cycle is stamped .* in the future' "$out"
[ "$(cat "$T/state/allow.state" 2>/dev/null)" = fail ] && echo "PASS allow alert state is fail" || { echo "FAIL allow alert state not fail"; fails=1; }

# 2. Stamp a minute in the future (ordinary skew): exit 0, ok, state recovers.
echo "{\"at\":$((now_ms + 60000)),\"problems\":[]}" > "$T/home/data/health.json"
out=$(run --alert); rc=$?
[ "$rc" = 0 ] && echo "PASS exit 0 on small future skew" || { echo "FAIL exit $rc on small future skew"; echo "$out"; fails=1; }
expect '^ok:' "$out"
[ "$(cat "$T/state/allow.state" 2>/dev/null)" = ok ] && echo "PASS allow alert state recovers to ok" || { echo "FAIL allow alert state not ok"; fails=1; }

# 3. Fresh stamp, no problems: ok. Stale stamp: FAIL. Problems: FAIL.
echo "{\"at\":$now_ms,\"problems\":[]}" > "$T/home/data/health.json"
out=$(run); rc=$?
[ "$rc" = 0 ] && echo "PASS exit 0 on fresh stamp" || { echo "FAIL exit $rc on fresh stamp"; echo "$out"; fails=1; }
echo "{\"at\":$((now_ms - 3600000)),\"problems\":[]}" > "$T/home/data/health.json"
out=$(run); rc=$?
[ "$rc" = 1 ] && echo "PASS exit 1 on stale stamp" || { echo "FAIL exit $rc on stale stamp"; echo "$out"; fails=1; }
echo "{\"at\":$now_ms,\"problems\":[{\"key\":\"k\",\"msg\":\"m\",\"at\":$now_ms}]}" > "$T/home/data/health.json"
out=$(run); rc=$?
[ "$rc" = 1 ] && echo "PASS exit 1 on problems" || { echo "FAIL exit $rc on problems"; echo "$out"; fails=1; }

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED"; exit 1; fi
