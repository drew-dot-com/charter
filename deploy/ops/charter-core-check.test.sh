#!/bin/bash
# Test for charter-core-check.sh against a scratch data folder; alerts are only logged.
#   bash deploy/ops/charter-core-check.test.sh      (needs jq)
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/data" "$T/state"
fails=0
run() { CHARTER_OPS_ENV=/nonexistent CHARTER_DOOR_DATA="$T/data" CHARTER_OPS_STATE="$T/state" "$here/charter-core-check.sh" --alert; }
# expect <exit> <text> <alert states of the keys core/core-held> <name> [<alert state of key core-shadow>]
expect() {
  out="$(run)"; rc=$?
  st="$(cat "$T/state/core.state" 2>/dev/null || echo none)/$(cat "$T/state/core-held.state" 2>/dev/null || echo none)"; sh="$(cat "$T/state/core-shadow.state" 2>/dev/null || echo none)"
  if [ "$rc" = "$1" ] && grep -q "$2" <<<"$out" && [ "$st" = "$3" ] && { [ -z "${5:-}" ] || [ "$sh" = "$5" ]; }; then echo "PASS $4"
  else echo "FAIL $4: exit $rc, core/core-held $st, core-shadow $sh: $out"; fails=1; fi
}
# downs <key> <count>: alerts sent so far for that key
downs() { [ "$(grep -c "^.* $1 DOWN" "$T/state/alerts.log")" = "$2" ] || { echo "FAIL $1 alerts sent: $(cat "$T/state/alerts.log")"; fails=1; }; }
ago() { echo $(( ($(date +%s) - $1) * 1000 )); }
put() { echo "$1" > "$T/data/core-state.json"; }
differ() { echo "{\"at\":$(ago "$1"),\"count\":$2,\"why\":\"$3\"}" > "$T/data/core-differs.json"; }

expect 0 'not in charge' ok/ok 'no file: not in charge' ok
put "{\"at\":$(ago 1),\"answeredAt\":$(ago 3),\"blocked\":0}"
expect 0 'answered' ok/ok 'in charge and answering'
put "{\"at\":$(ago 1),\"answeredAt\":$(ago 60),\"blocked\":0}"
expect 1 'no right answer for 6' ok/ok 'down: the first time says nothing'
expect 1 'no right answer for 6' fail/ok 'down: the second time alerts'
put "{\"at\":$(ago 1),\"answeredAt\":$(ago 1),\"blocked\":0}"
expect 0 'answered' ok/ok 'back: recovered'
put "{\"at\":$(ago 1),\"answeredAt\":$(ago 1),\"blocked\":2,\"blockedAt\":$(ago 2),\"why\":\"no answer for host ab\"}"
expect 1 'a payment was not signed (2 held back since the door started; the last: no answer for host ab)' ok/fail 'a payment not signed alerts at once'
put "{\"at\":$(ago 1),\"answeredAt\":$(ago 1),\"blocked\":2,\"blockedAt\":$(ago 700)}"
expect 0 'answered' ok/ok 'ten minutes later it is over'
put "{\"at\":$(ago 1),\"blocked\":0}"
expect 1 'since the door started' ok/ok 'never answered'
put "{\"at\":$(ago 90),\"answeredAt\":$(ago 90),\"blocked\":0}"
expect 1 'is the door up' fail/ok 'the door stopped writing'
put '{'
expect 1 'does not parse' fail/ok 'an unreadable file'
rm "$T/data/core-state.json"
expect 0 'not in charge' ok/ok 'taken out of charge: recovered'
# Kind 4 says what it held back: a deposit timeout, not a payment.
put "{\"at\":$(ago 1),\"answeredAt\":$(ago 1),\"blocked\":1,\"blockedAt\":$(ago 2),\"why\":\"no yes to booking a deposit timeout\",\"what\":\"a deposit timeout was not booked as the door's own wait\"}"
out="$(run)"; if grep -q "FAIL: a deposit timeout was not booked as the door's own wait (1 held back" <<<"$out" && ! grep -q 'payment was not signed' <<<"$out"; then echo "PASS kind 4 has its own headline"; else echo "FAIL kind 4 headline: $out"; fails=1; fi
rm "$T/data/core-state.json"; expect 0 'not in charge' ok/ok 'and recovers'
# Kind 8 too: a referral payout, not a payment to a host.
put "{\"at\":$(ago 1),\"answeredAt\":$(ago 1),\"blocked\":1,\"blockedAt\":$(ago 2),\"why\":\"charter-core gave no yes to pay 200000 to 0xaa\",\"what\":\"a referral payout was not sent\"}"
out="$(run)"; if grep -q "FAIL: a referral payout was not sent (1 held back since the door started; the last: charter-core gave no yes to pay 200000 to 0xaa)" <<<"$out" && ! grep -q 'payment was not signed' <<<"$out"; then echo "PASS kind 8 has its own headline"; else echo "FAIL kind 8 headline: $out"; fails=1; fi
rm "$T/data/core-state.json"; expect 0 'not in charge' ok/ok 'and recovers'
# Kind 9 too: the sweep.
put "{\"at\":$(ago 1),\"answeredAt\":$(ago 1),\"blocked\":1,\"blockedAt\":$(ago 2),\"why\":\"charter-core gave no yes to send 22000000 to 0xaa\",\"what\":\"the sweep was not sent\"}"
out="$(run)"; if grep -q "FAIL: the sweep was not sent (1 held back since the door started; the last: charter-core gave no yes to send 22000000 to 0xaa)" <<<"$out" && ! grep -q 'payment was not signed' <<<"$out"; then echo "PASS kind 9 has its own headline"; else echo "FAIL kind 9 headline: $out"; fails=1; fi
rm "$T/data/core-state.json"; expect 0 'not in charge' ok/ok 'and recovers'
downs core 2; downs core-held 4

# Shadow differences, of any kind, under their own key.
differ 2 1 'host ab: no many'
expect 1 'in shadow differs from the door (1 since the door started): host ab: no many' ok/ok 'a difference in shadow alerts at once, under core-shadow' fail
differ 700 1 'host ab: no many'
expect 0 'no difference in shadow' ok/ok 'ten minutes later it is over' ok
differ 2 2 'host cd: kind 3 (deposit) says no cap where the door says give 100000'
expect 1 'kind 3 (deposit) says no cap' ok/ok 'kinds 3 and 4 too' fail
downs core-shadow 2
# Already alerted in shadow, then something is held back in charge: that alerts too, at once, under core.
put "{\"at\":$(ago 1),\"answeredAt\":$(ago 1),\"blocked\":1,\"blockedAt\":$(ago 2),\"why\":\"no yes to a deposit of give 100000\"}"
expect 1 'a payment was not signed (1 held back since the door started; the last: no yes to a deposit' ok/fail 'a shadow alert does not mute a payment held back' fail
downs core-held 5
grep -q 'in shadow differs' <<<"$out" || { echo "FAIL both are said: $out"; fails=1; }
# And each recovers on its own.
differ 700 2 'host cd'
expect 1 'a payment was not signed' ok/fail 'shadow recovers while charge is still down' ok
put "{\"at\":$(ago 1),\"answeredAt\":$(ago 1),\"blocked\":1,\"blockedAt\":$(ago 700)}"
expect 0 'answered' ok/ok 'all well again' ok
downs core 2; downs core-held 5; downs core-shadow 2
# Something held back does not hide a program that stops answering afterwards: its own key, its own alert.
put "{\"at\":$(ago 1),\"answeredAt\":$(ago 1),\"blocked\":2,\"blockedAt\":$(ago 2),\"why\":\"no yes to a deposit of give 100000\"}"
expect 1 'a payment was not signed' ok/fail 'held back again' ok
put "{\"at\":$(ago 1),\"answeredAt\":$(ago 60),\"blocked\":3,\"blockedAt\":$(ago 2),\"why\":\"no answer for host ab\"}"
run >/dev/null
expect 1 'no right answer for 6' fail/fail 'then it stops answering: that alerts too' ok
downs core 3; downs core-held 6
put "{\"at\":$(ago 1),\"answeredAt\":$(ago 1),\"blocked\":3,\"blockedAt\":$(ago 100)}"
expect 1 'charter-core answered' ok/fail 'it answers again while the hold still stands' ok
rm "$T/data/core-state.json"; expect 0 'not in charge' ok/ok 'both recover' ok
# In shadow and not answering: the shadow key, in words that do not call it a difference.
echo "{\"at\":$(ago 2),\"count\":0,\"unanswered\":true,\"why\":\"kind 8 (referral) is not compared: charter-core did not start\"}" > "$T/data/core-differs.json"
expect 1 'charter-core in shadow gives the door no answer, so nothing is compared: kind 8 (referral) is not compared: charter-core did not start' ok/ok 'no answers in shadow alert under core-shadow' fail
rm "$T/data/core-differs.json"; expect 0 'no difference in shadow' ok/ok 'and recovers' ok

# The grant fund and the allowance biller: their own folder, their own keys, their own words. The door's keys are not touched.
for svc in fund:'the grant fund':'a grant payment was not made':CHARTER_CORE_GRANT allow:'the allowance biller':'an allowance pull was not made':'CHARTER_CORE_PULL or CHARTER_CORE_REFUND' host:'the host':'a paid tick was not credited':CHARTER_CORE_PAID; do
  IFS=: read -r name who what setting <<<"$svc"
  D="$T/$name"; mkdir -p "$D"
  svc_run() { CHARTER_OPS_ENV=/nonexistent CHARTER_CORE_KEY="$name-core" CHARTER_CORE_DATA="$D" CHARTER_DOOR_DATA="$T/data" CHARTER_OPS_STATE="$T/state" "$here/charter-core-check.sh" --alert; }
  st() { cat "$T/state/$1.state" 2>/dev/null || echo none; }
  before="$(st core) $(st core-shadow)"
  out="$(svc_run)"; rc=$?
  if [ "$rc" = 0 ] && grep -q 'not in charge' <<<"$out" && [ "$(st "$name-core")" = ok ] && [ "$(st "$name-core-held")" = ok ] && [ "$(st "$name-core-shadow")" = ok ]; then echo "PASS $name: no file, not in charge"; else echo "FAIL $name not in charge: $rc $out"; fails=1; fi
  echo "{\"at\":$(ago 1),\"answeredAt\":$(ago 1),\"blocked\":1,\"blockedAt\":$(ago 2),\"why\":\"no yes for grant ab\",\"what\":\"$what\"}" > "$D/core-state.json"
  out="$(svc_run)"; rc=$?
  if [ "$rc" = 1 ] && grep -q "FAIL: $what (1 held back since $who started; the last: no yes for grant ab). Undo: remove ${setting%% *}" <<<"$out" && [ "$(st "$name-core-held")" = fail ] && [ "$(st "$name-core")" = ok ]; then echo "PASS $name: held back alerts at once under $name-core-held"; else echo "FAIL $name held back: $rc $(st "$name-core-held") $out"; fails=1; fi
  echo "{\"at\":$(ago 2),\"count\":3,\"why\":\"grant ab: kind 5 (day_cap) says no cap where charter-fund says ok\"}" > "$D/core-differs.json"
  out="$(svc_run)"; rc=$?
  if [ "$rc" = 1 ] && grep -q "in shadow differs from $who (3 since $who started): grant ab: kind 5" <<<"$out" && [ "$(st "$name-core-shadow")" = fail ]; then echo "PASS $name: a difference alerts under $name-core-shadow"; else echo "FAIL $name differs: $rc $(st "$name-core-shadow") $out"; fails=1; fi
  echo "{\"at\":$(ago 90),\"answeredAt\":$(ago 90),\"blocked\":1,\"blockedAt\":$(ago 700)}" > "$D/core-state.json"
  svc_run >/dev/null; out="$(svc_run)"
  if grep -q "$who has not said how charter-core stands for 9[0-9] s: is $who up?" <<<"$out"; then echo "PASS $name: a process that stopped writing alerts"; else echo "FAIL $name stale: $out"; fails=1; fi
  echo "{\"at\":$(ago 9000),\"blocked\":0,\"notUsed\":\"charter-core cannot answer kind 10 on this machine\"}" > "$D/core-state.json"
  svc_run >/dev/null; out="$(svc_run)"; rc=$?
  if [ "$rc" = 1 ] && grep -q "FAIL: $setting is on but $who runs without charter-core, as with it off: charter-core cannot answer kind 10 on this machine" <<<"$out" && ! grep -q 'has not said' <<<"$out" && [ "$(st "$name-core")" = fail ]; then echo "PASS $name: on but not used is never an ok"; else echo "FAIL $name not used: $rc $(st "$name-core") $out"; fails=1; fi
  rm "$D/core-state.json" "$D/core-differs.json"
  out="$(svc_run)"; rc=$?
  if [ "$rc" = 0 ] && [ "$(st "$name-core")" = ok ] && [ "$(st "$name-core-held")" = ok ] && [ "$(st "$name-core-shadow")" = ok ] && [ "$(st core) $(st core-shadow)" = "$before" ]; then echo "PASS $name: recovers, and the door's keys are untouched"; else echo "FAIL $name recover: $rc $(st core) $(st core-shadow) $out"; fails=1; fi
done
out="$(CHARTER_OPS_ENV=/nonexistent CHARTER_CORE_KEY=nope CHARTER_OPS_STATE="$T/state" "$here/charter-core-check.sh" 2>&1)"; rc=$?
if [ "$rc" = 2 ] && grep -q 'CHARTER_CORE_KEY must be core, fund-core, allow-core or host-core' <<<"$out"; then echo "PASS an unknown key is refused"; else echo "FAIL unknown key: $rc $out"; fails=1; fi
if [ "$fails" = 0 ]; then echo ok; else echo FAILED; exit 1; fi
