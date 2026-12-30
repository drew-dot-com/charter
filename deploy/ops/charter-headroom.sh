#!/bin/bash
# charter-headroom: how much has the door spent today that no renter paid for?
#
#   charter-headroom.sh [--alert]
#
# Reads door-ledger.json.unpaid ({day, micro}: today's door-paid spend — opens,
# free reads, losses) from the door's data directory on the box (CHARTER_DOOR_DATA,
# default /root/charter-door/data).
#
# The headroom half this script used to run is gone: it read channels.peers.json
# and channels.json (depositTotal, signedCeiling), which the door stopped writing
# when the open-hosts change retired the Solana channel — so it failed on every
# run, or reported a frozen number from TOON-era leftovers. The name is kept so
# the hand-run path and the ops timer keep working; the check itself is now the
# unpaid half only.
#
# Fails when unpaid >= UNPAID_MAX (default 400000, of the door's fixed 500000
# daily cap). With --alert it goes through charter-alert.sh under the unpaid key.
set -uo pipefail
export PATH="/usr/local/bin:/usr/bin:/bin"
ENV_FILE="${CHARTER_OPS_ENV:-/etc/charter-ops/env}"
# The env file fills in what the environment did not set, so a variable given on the
# command line (CHARTER_DOOR_URL=... for a test) wins over the file.
if [ -r "$ENV_FILE" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    k="${line%%=*}"; v="${line#*=}"
    [ -z "${!k+x}" ] && export "$k=$v"
  done < "$ENV_FILE"
fi
DATA="${CHARTER_DOOR_DATA:-/root/charter-door/data}"
UNPAID_MAX="${UNPAID_MAX:-400000}"
alert=0; [ "${1:-}" = "--alert" ] && alert=1
here="$(cd "$(dirname "$0")" && pwd)"
rc=0

today=$(date -u +%Y-%m-%d)
unpaid=0
unpaid_file="$DATA/door-ledger.json.unpaid"
if [ -e "$unpaid_file" ]; then
  # An existing file that does not parse is a failed read, not zero spend: the
  # unpaid figure is unknown and could already be past the cap. The door writes
  # micro as a digit string (ledger.ts writeUnpaid); a JSON integer is accepted
  # too. A well-formed file for another day still counts as 0 for today.
  if ! unpaid=$(jq -er --arg d "$today" '
    if type != "object" then error
    elif (.day | type) != "string" or (.day | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}$") | not) then error
    elif (.micro | type) == "string" and (.micro | test("^[0-9]+$")) then
      if .day == $d then .micro else "0" end
    elif (.micro | type) == "number" and .micro >= 0 and .micro == (.micro | floor) then
      if .day == $d then (.micro | floor | tostring) else "0" end
    else error end' "$unpaid_file" 2>/dev/null); then
    echo "FAIL: unpaid door spend file $unpaid_file does not parse as {day: YYYY-MM-DD, micro: non-negative integer}; today's unpaid spend is unknown"
    [ "$alert" = 1 ] && "$here/charter-alert.sh" unpaid fail "Charter door daily spend high" "The unpaid-spend file $unpaid_file does not parse, so today's unpaid door spend is unknown and could already be past the cap. Check the ledger file on the door host."
    exit 1
  fi
fi
unpaid_msg="unpaid door spend today $unpaid micro-USDC of the 500000 cap"
if [ "$unpaid" -ge "$UNPAID_MAX" ]; then
  echo "FAIL: $unpaid_msg, past $UNPAID_MAX: the door answers 503 capacity at 500000 until 00:00 UTC"; rc=1
  [ "$alert" = 1 ] && "$here/charter-alert.sh" unpaid fail "Charter door daily spend high" "$unpaid_msg, past $UNPAID_MAX. At 500000 the door refuses opens and ticks (503 capacity) until 00:00 UTC. Check the ledger for a renter running up free reads or losses."
else
  echo "ok: $unpaid_msg"
  [ "$alert" = 1 ] && "$here/charter-alert.sh" unpaid ok "Charter door daily spend high" "$unpaid_msg"
fi
exit $rc
