#!/bin/bash
# Test for charter-allow-check.sh and charter-fund-check.sh against a scratch home; nothing is alerted.
#   bash deploy/ops/charter-health-check.test.sh      (needs jq)
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/data"
fails=0
# put <offset seconds from now> [problems json]
put() { echo "{\"at\":$(( ($(date +%s) + $1) * 1000 )),\"problems\":${2:-[]}}" > "$T/data/health.json"; }
# expect <allow|fund> <exit> <text> <name>
expect() {
  if [ "$1" = allow ]; then out="$(CHARTER_ALLOW_HOME="$T" "$here/charter-allow-check.sh")"; else out="$(CHARTER_FUND_HOME="$T" "$here/charter-fund-check.sh")"; fi
  rc=$?
  if [ "$rc" = "$2" ] && grep -q "$3" <<<"$out"; then echo "PASS $1 $4"
  else echo "FAIL $1 $4: exit $rc: $out"; fails=1; fi
}
for svc in allow fund; do
  put -60;    expect "$svc" 0 '^ok:' 'fresh stamp is ok'
  put -3600;  expect "$svc" 1 'minutes ago' 'stale stamp fails'
  put 86400;  expect "$svc" 1 'minutes in the future' 'a stamp a day in the future fails, it does not read as ok'
  put 60;     expect "$svc" 0 '^ok:' 'a stamp a minute in the future is ordinary clock skew'
  put 86400 '[{"key":"x","msg":"held","at":1}]'; expect "$svc" 1 'problems: x: held' 'problems are still named on a future stamp'
done
if [ "$fails" = 0 ]; then echo ok; else echo FAILED; exit 1; fi
