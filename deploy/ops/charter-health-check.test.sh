#!/bin/bash
# A check of charter-fund-check.sh and charter-allow-check.sh on fake health files:
# a fresh cycle is ok, a stale one fails, and one stamped well in the future (the clock
# stepped back after it was written) fails instead of reading as a negative age.
#   bash charter-health-check.test.sh
set -u
here="$(cd "$(dirname "$0")" && pwd)"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0
want() { # want <exit> <output> <pattern> <label>
  if [ "$1" = "$4" ] && printf '%s\n' "$2" | grep -qE -- "$3"; then echo "  pass: $5"; else echo "  FAIL: $5 (exit $1, output: $2)"; fails=$((fails + 1)); fi
}
check() { # check <script> <env name> <at offset ms> -> sets out, code
  mkdir -p "$T/home/data"
  printf '{"at":%s,"problems":[]}' "$(( $(date +%s) * 1000 + $3 ))" > "$T/home/data/health.json"
  out=$(env "$2=$T/home" bash "$here/$1" 2>&1); code=$?
}
for pair in "charter-fund-check.sh CHARTER_FUND_HOME fund" "charter-allow-check.sh CHARTER_ALLOW_HOME biller"; do
  set -- $pair
  check "$1" "$2" 0;        want "$code" "$out" '^ok: ' 0 "$3 fresh cycle is ok"
  check "$1" "$2" -3600000; want "$code" "$out" 'minutes ago' 1 "$3 stale cycle fails"
  check "$1" "$2" 3600000;  want "$code" "$out" 'in the future' 1 "$3 future cycle fails"
  check "$1" "$2" 30000;    want "$code" "$out" '^ok: ' 0 "$3 a few seconds ahead is still ok"
done
if [ "$fails" = 0 ]; then echo ok; else echo "FAILED: $fails"; exit 1; fi
