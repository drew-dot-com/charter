#!/bin/bash
# Test for charter-allow-check.sh against a scratch home: fresh, stale, future-stamped
# and problem health files. A stamp far in the future (the clock stepped back after the
# file was written) must fail, not read ok until wall-clock time catches up; a stamp a
# little in the future is ordinary skew and still passes.
#   bash deploy/ops/charter-allow-check.test.sh      (needs bash 4+, jq)
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/home/data" "$T/state"
fails=0

run() { CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$T/state" CHARTER_ALLOW_HOME="$T/home" ALLOW_FAIL_AFTER=1 "$here/charter-allow-check.sh" "$@"; }
health() { # health <at epoch ms> [problems json]
  printf '{"at":%s,"problems":%s}' "$1" "${2:-[]}" > "$T/home/data/health.json"
}
check() { # check <label> <want rc> <want pattern> <output> <rc>
  if [ "$5" = "$2" ] && grep -q "$3" <<<"$4"; then echo "PASS $1"
  else echo "FAIL $1 (rc $5, want $2 and /$3/)"; echo "$4"; fails=1; fi
}
now_ms=$(( $(date +%s) * 1000 ))

# 1. A fresh cycle, no problems: ok.
health "$now_ms"; out=$(run --alert); rc=$?
check "fresh health file is ok" 0 '^ok: ' "$out" "$rc"
[ "$(cat "$T/state/allow.state" 2>/dev/null)" = ok ] && echo "PASS alert state ok" || { echo "FAIL alert state not ok"; fails=1; }

# 2. A stamp a little in the future (clock skew inside the stale window): still ok.
health $(( now_ms + 60000 )); out=$(run); rc=$?
check "a stamp a minute in the future is ok" 0 '^ok: ' "$out" "$rc"

# 3. A stamp far in the future: fail, and the alert state goes to fail, not ok.
health $(( now_ms + 86400000 )); out=$(run --alert); rc=$?
check "a stamp a day in the future fails" 1 '^FAIL: .* stamped .* minutes in the future' "$out" "$rc"
[ "$(cat "$T/state/allow.state" 2>/dev/null)" = fail ] && echo "PASS alert state fail on a future stamp" || { echo "FAIL alert state not fail on a future stamp"; fails=1; }

# 4. A stale stamp still fails the old way.
health $(( now_ms - 3600000 )); out=$(run); rc=$?
check "a stale health file fails" 1 '^FAIL: .* last cycle was .* minutes ago' "$out" "$rc"

# 5. Problems still fail, fresh or not.
health "$now_ms" '[{"key":"held","msg":"waiting","at":1}]'; out=$(run); rc=$?
check "problems fail" 1 '^FAIL: 1 problem(s): held: waiting' "$out" "$rc"

# 6. No health file: fail while the home exists, skip when it does not.
rm -f "$T/home/data/health.json"; out=$(run); rc=$?
check "a missing health file fails" 1 '^FAIL: .* is missing' "$out" "$rc"
out=$(CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$T/state" CHARTER_ALLOW_HOME="$T/no-such-home" "$here/charter-allow-check.sh"); rc=$?
check "no home at all skips" 0 '^skip: ' "$out" "$rc"

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED"; exit 1; fi
