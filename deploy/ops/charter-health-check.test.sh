#!/bin/bash
# Test for charter-allow-check.sh and charter-fund-check.sh against scratch homes.
#   bash deploy/ops/charter-health-check.test.sh      (needs jq)
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/allow/data" "$T/fund/data"
fails=0
stamp() { echo $(( ($(date +%s) + $1) * 1000 )); }
put() { echo "{\"at\":$(stamp "$2"),\"problems\":[]}" > "$T/$1/data/health.json"; }
# expect <allow|fund> <exit> <text> <name>
expect() {
  if [ "$1" = allow ]; then out="$(CHARTER_ALLOW_HOME="$T/allow" "$here/charter-allow-check.sh")"; else out="$(CHARTER_FUND_HOME="$T/fund" "$here/charter-fund-check.sh")"; fi
  rc=$?
  if [ "$rc" = "$2" ] && grep -q "$3" <<<"$out"; then echo "PASS $4"
  else echo "FAIL $4: exit $rc: $out"; fails=1; fi
}
for kind in allow fund; do
  put "$kind" -60;  expect "$kind" 0 '^ok:' "$kind fresh stamp ok"
  put "$kind" 60;   expect "$kind" 0 '^ok:' "$kind small clock skew ok"
  put "$kind" 3600; expect "$kind" 1 '^FAIL:.*in the future' "$kind far-future stamp fails"
  put "$kind" -3600; expect "$kind" 1 '^FAIL:' "$kind stale stamp fails"
done
exit "$fails"
