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
unpaid_bad=""
# A file that is there but does not parse as {day, micro} fails the check, as in
# charter-allow-check.sh / charter-fund-check.sh: falling back to 0 (or letting a
# non-integer micro error out of the -ge test below into the ok branch) would
# report a corrupt spend record as no spend at all.
if [ -r "$DATA/door-ledger.json.unpaid" ]; then
  unpaid=$(jq -r --arg d "$today" 'if type != "object" or (.day | type) != "string" then error("shape") elif .day == $d then (if (.micro | type) == "number" then .micro else error("micro") end) else 0 end' "$DATA/door-ledger.json.unpaid" 2>/dev/null) || unpaid_bad="does not parse"
elif [ -e "$DATA/door-ledger.json.unpaid" ]; then
  unpaid_bad="does not parse"
fi
if [ -z "$unpaid_bad" ] && ! [[ "$unpaid" =~ ^[0-9]+$ ]]; then unpaid_bad="does not parse"; fi
if ! [[ "$UNPAID_MAX" =~ ^[0-9]{1,18}$ ]]; then unpaid_bad="UNPAID_MAX is not a whole number of micro-USDC"; fi
unpaid_msg="unpaid door spend today $unpaid micro-USDC of the 500000 cap"
if [ -n "$unpaid_bad" ]; then
  if [ "$unpaid_bad" = "does not parse" ]; then unpaid_bad="$DATA/door-ledger.json.unpaid does not parse as {day, micro}"; fi
  echo "FAIL: $unpaid_bad, so today's unpaid door spend is unknown"; rc=1
  [ "$alert" = 1 ] && "$here/charter-alert.sh" unpaid fail "Charter door daily spend high" "$unpaid_bad, so today's unpaid door spend is unknown. Check the door's data directory."
elif [ "${#unpaid}" -gt 18 ] || [ "$unpaid" -ge "$UNPAID_MAX" ]; then
  echo "FAIL: $unpaid_msg, past $UNPAID_MAX: the door answers 503 capacity at 500000 until 00:00 UTC"; rc=1
  [ "$alert" = 1 ] && "$here/charter-alert.sh" unpaid fail "Charter door daily spend high" "$unpaid_msg, past $UNPAID_MAX. At 500000 the door refuses opens and ticks (503 capacity) until 00:00 UTC. Check the ledger for a renter running up free reads or losses."
else
  echo "ok: $unpaid_msg"
  [ "$alert" = 1 ] && "$here/charter-alert.sh" unpaid ok "Charter door daily spend high" "$unpaid_msg"
fi
exit $rc
