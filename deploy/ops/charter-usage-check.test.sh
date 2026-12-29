#!/bin/bash
# A usage alert whose send fails is retried next run, not marked seen (#4240).
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/state" "$tmp/data"
cat > "$tmp/data/door-ledger.json" <<'JSON'
[{"leaseId":"lease1","payer":"0x1111111111111111111111111111111111111111","paidHours":1,"createdAt":1}]
JSON
echo '{"leases":[],"renewed":[],"pitches":[],"decided":[],"residents":[],"claims":[]}' > "$tmp/state/usage-seen.json"
export CHARTER_OPS_STATE="$tmp/state" CHARTER_DOOR_DATA="$tmp/data" CHARTER_OPS_ENV=/nonexistent
# Unreachable ntfy: the send fails, the run exits non-zero, seen is unchanged,
# and the next run attempts the same event again.
export NTFY_URL="http://127.0.0.1:9/topic"
if "$here/charter-usage-check.sh" --alert >"$tmp/run1.log" 2>&1; then echo "FAIL: run1 exited 0"; exit 1; fi
grep -q 'lease1' "$tmp/state/usage-seen.json" && { echo "FAIL: failed event marked seen"; exit 1; }
if "$here/charter-usage-check.sh" --alert >"$tmp/run2.log" 2>&1; then echo "FAIL: run2 exited 0"; exit 1; fi
grep -qi 'send FAILED' "$tmp/state/alerts.log" || { echo "FAIL: no failed send logged"; exit 1; }
# Log-only mode (no channel configured): recorded once, not repeated.
unset NTFY_URL
"$here/charter-usage-check.sh" --alert >"$tmp/run3.log" 2>&1 || { echo "FAIL: log-only run exited non-zero"; cat "$tmp/run3.log"; exit 1; }
grep -q 'lease1' "$tmp/state/usage-seen.json" || { echo "FAIL: log-only event not recorded"; exit 1; }
"$here/charter-usage-check.sh" --alert 2>&1 | grep -q 'nothing new' || { echo "FAIL: event repeated after log-only record"; exit 1; }
echo "ok: failed usage alert is retried, log-only is recorded once"
