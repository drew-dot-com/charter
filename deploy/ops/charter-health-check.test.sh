#!/bin/bash
# A check of charter-allow-check.sh and charter-fund-check.sh on a fake health file:
#   bash charter-health-check.test.sh
# A stamp an hour old is stale at the default 10 minutes, and a mistyped
# ALLOW_STALE_MS / FUND_STALE_MS falls back to that default instead of passing.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0
mkdir -p "$T/allow/data" "$T/fund/data"
old_ms=$(( ($(date +%s) - 3600) * 1000 ))
printf '{"at": %s, "problems": []}\n' "$old_ms" > "$T/allow/data/health.json"
printf '{"at": %s, "problems": []}\n' "$old_ms" > "$T/fund/data/health.json"

out=$(CHARTER_ALLOW_HOME="$T/allow" ALLOW_STALE_MS=abc bash "$here/charter-allow-check.sh"); rc=$?; echo "$out"
if [ "$rc" = 1 ]; then echo "  pass: mistyped ALLOW_STALE_MS still fails a stale biller"; else echo "  FAIL: allow rc=$rc"; fails=$((fails + 1)); fi
out=$(CHARTER_FUND_HOME="$T/fund" FUND_STALE_MS=abc bash "$here/charter-fund-check.sh"); rc=$?; echo "$out"
if [ "$rc" = 1 ]; then echo "  pass: mistyped FUND_STALE_MS still fails a stale fund"; else echo "  FAIL: fund rc=$rc"; fails=$((fails + 1)); fi

now_ms=$(( $(date +%s) * 1000 ))
printf '{"at": %s, "problems": []}\n' "$now_ms" > "$T/allow/data/health.json"
out=$(CHARTER_ALLOW_HOME="$T/allow" ALLOW_STALE_MS=abc bash "$here/charter-allow-check.sh"); rc=$?; echo "$out"
if [ "$rc" = 0 ]; then echo "  pass: a fresh stamp still passes"; else echo "  FAIL: fresh rc=$rc"; fails=$((fails + 1)); fi

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED: $fails"; exit 1; fi
