#!/bin/bash
# A check of charter-usage-check.sh's seen state on scratch state/data dirs:
# events are marked seen only after every alert is delivered. Run it beside
# charter-usage-check.sh: bash charter-usage-check.test.sh
set -u
here="$(cd "$(dirname "$0")" && pwd)"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/state" "$T/data"
fails=0
run() { # run [env assignments...] — one --alert run; echoes its exit status
  env CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$T/state" CHARTER_DOOR_DATA="$T/data" \
    FIRST_PARTY_PAYERS=0xmine "$@" bash "$here/charter-usage-check.sh" --alert >/dev/null 2>&1
  echo $?
}
seen_has() { grep -q "$1" "$T/state/usage-seen.json" 2>/dev/null; }
check() { # check <label> <got> <want>
  if [ "$2" = "$3" ]; then echo "  pass: $1"; else echo "  FAIL: $1 (got $2, want $3)"; fails=$((fails + 1)); fi
}
lease() { printf '{"leaseId":"%s","payer":"%s","createdAt":%s,"ticksPaidByRenter":1,"offer":{"id":"h:o"}}' "$1" "$2" "$3"; }

# First run records what is already there and sends nothing.
printf '[%s]' "$(lease L1aaaaaa 0xoutside1 1)" > "$T/data/door-ledger.json"
check "first run exits 0" "$(run)" 0
seen_has L1aaaaaa && echo "  pass: first run records the existing lease" || { echo "  FAIL: first run did not record"; fails=$((fails + 1)); }

# A new outside lease while the alert channel is half-configured: delivery
# fails, the run exits 1 and the lease stays unseen for the next run.
printf '[%s,%s]' "$(lease L1aaaaaa 0xoutside1 1)" "$(lease L2bbbbbb 0xoutside2 2)" > "$T/data/door-ledger.json"
check "failed delivery exits 1" "$(run TELEGRAM_CHAT_ID=42)" 1
if seen_has L2bbbbbb; then echo "  FAIL: undelivered event was marked seen"; fails=$((fails + 1)); else echo "  pass: undelivered event stays unseen"; fi

# The next run delivers (log-only control) and only then marks it seen.
check "retry exits 0" "$(run)" 0
seen_has L2bbbbbb && echo "  pass: delivered event is marked seen" || { echo "  FAIL: delivered event not marked seen"; fails=$((fails + 1)); }
grep -q 'EVENT: .*outside wallet' "$T/state/alerts.log" && echo "  pass: the retried alert was delivered" || { echo "  FAIL: retried alert missing from the log"; fails=$((fails + 1)); }

# Nothing new: exits 0 and changes nothing.
check "nothing-new run exits 0" "$(run)" 0

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED: $fails"; exit 1; fi
