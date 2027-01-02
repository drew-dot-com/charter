#!/bin/bash
# Test for charter-allow-check.sh with charter-alert.sh, with no channel and no network.
#   bash deploy/ops/charter-allow-check.test.sh
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/home/data" "$T/state"
fails=0
run() { CHARTER_OPS_ENV=/nonexistent CHARTER_ALLOW_HOME="$T/home" CHARTER_OPS_STATE="$T/state" "$here/charter-allow-check.sh" "$@" 2>&1; }
health() { echo "{\"at\":$(date +%s)000,\"problems\":[$1]}" > "$T/home/data/health.json"; }   # health <problems>
downs() { grep -c "^[^ ]* $1 DOWN" "$T/state/alerts.log" 2>/dev/null; }
# expect <exit> <text> <alerts of allow> <alerts for lost pulls> <name>
expect() {
  out="$(run --alert)"; rc=$?; st="$(downs allow)/$(downs 'allow-pull_lost-[^ ]*')"
  if [ "$rc" = "$1" ] && grep -qF -- "$2" <<<"$out" && [ "$st" = "$3/$4" ]; then echo "PASS $5"; else echo "FAIL $5: exit $rc, $st: $out"; fails=1; fi
}
PULL='{"key":"pull","msg":"not on chain yet","at":1}'
LOST='{"key":"pull_lost:0123abcd","msg":"look for that spend","at":1000}'
touch "$T/state/alerts.log"

health ''; expect 0 'no problems' 0 0 'no problem'
health "$PULL"; expect 1 'pull: not on chain yet' 0 0 'a pull without an answer, once'
expect 1 'pull: not on chain yet' 1 0 'twice: alert'
health "$PULL,$LOST"; expect 1 'pull_lost:0123abcd: look for that spend' 1 1 'a lost pull alerts at once, though the biller was failing already'
if grep -q 'allow-pull_lost-0123abcd-1000 DOWN.*look for that spend' "$T/state/alerts.log"; then echo 'PASS with its text'; else echo 'FAIL its text is not in the alert'; fails=1; fi
expect 1 'look for that spend' 1 1 'and once only'
health "$LOST"; expect 1 'look for that spend' 1 1 'alone it is still said'
health "$LOST,${LOST/1000/2000}"; expect 1 'look for that spend' 1 2 'a later one of the same allowance is another alert'
health "${LOST/0123abcd/4567cdef}"; expect 1 'look for that spend' 1 3 'and so is one of another allowance'
health ''; expect 0 'no problems' 1 3 'gone from health.json'
if grep -q 'allow-pull_lost[^ ]* RECOVERED' "$T/state/alerts.log"; then echo 'FAIL it calls a lost pull recovered'; fails=1; else echo 'PASS and no all-clear for a lost pull'; fi
health "${LOST/1000/3000}"; out="$(run)"; if [ $? = 1 ] && [ "$(downs 'allow-pull_lost-[^ ]*')" = 3 ]; then echo 'PASS by hand it is printed and alerts nothing'; else echo "FAIL by hand: $out"; fails=1; fi
if [ "$fails" = 0 ]; then echo ok; else echo FAILED; exit 1; fi
