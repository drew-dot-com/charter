#!/bin/bash
# A check of charter-usage-check.sh's seen state on scratch dirs: the alert
# sender beside the script is a stub whose exit code the test controls, so a
# failed delivery can be told from a delivered one. Run it beside
# charter-usage-check.sh: bash charter-usage-check.test.sh
set -u
here="$(cd "$(dirname "$0")" && pwd)"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0
mkdir -p "$T/bin" "$T/data" "$T/state"
cp "$here/charter-usage-check.sh" "$T/bin/"
cat > "$T/bin/charter-alert.sh" <<'STUB'
#!/bin/bash
echo "$*" >> "$STUB_LOG"
exit "${STUB_FAIL:-0}"
STUB
chmod +x "$T/bin/charter-alert.sh"
cat > "$T/data/door-ledger.json" <<'JSON'
[{"leaseId":"lease-aaaa1111","payer":"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","createdAt":1000,"ticksPaidByRenter":1,"offer":{"id":"h1:o1"}}]
JSON
u() { STUB_LOG="$T/stub.log" CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$T/state" CHARTER_DOOR_DATA="$T/data" bash "$T/bin/charter-usage-check.sh" "$@"; }
seen_has() { grep -q 'lease-aaaa1111' "$T/state/usage-seen.json" 2>/dev/null; }
check() { # check <label> <want: 0|1> <got: 0|1>
  if [ "$2" = "$3" ]; then echo "  pass: $1"; else echo "  FAIL: $1 (want $2, got $3)"; fails=$((fails + 1)); fi
}

# A first run records the baseline and sends nothing.
u --alert >/dev/null; check "first run exits 0" 0 $?
seen_has; check "first run records what is already there" 0 $?
[ -s "$T/stub.log" ]; check "first run sends nothing" 1 $?

# A new outside lease whose alert fails: exit 1, and the lease stays unseen
# so the next run retries it instead of losing the first-renter alert.
cat > "$T/data/door-ledger.json" <<'JSON'
[{"leaseId":"lease-aaaa1111","payer":"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","createdAt":1000,"ticksPaidByRenter":1,"offer":{"id":"h1:o1"}},
 {"leaseId":"lease-bbbb2222","payer":"0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","createdAt":2000,"ticksPaidByRenter":1,"offer":{"id":"h1:o1"}}]
JSON
STUB_FAIL=1 u --alert >/dev/null 2>&1; check "a failed delivery exits 1" 1 $?
grep -q 'lease-bbbb2222' "$T/state/usage-seen.json"; check "a failed delivery leaves the event unseen" 1 $?
[ -f "$T/state/usage-seen.json.tmp" ]; check "a failed delivery leaves no candidate state behind" 1 $?

# The retry delivers, and only then is the event marked seen.
u --alert >/dev/null; check "the retry exits 0" 0 $?
grep -q 'lease-bbbb2222' "$T/state/usage-seen.json"; check "the delivered event is marked seen" 0 $?
[ "$(grep -c 'usage event' "$T/stub.log")" = 2 ] && echo "  pass: the event was attempted twice, delivered once" || { echo "  FAIL: stub saw $(grep -c 'usage event' "$T/stub.log") attempts"; fails=$((fails + 1)); }

# Nothing new: no send, exit 0, state untouched.
before=$(cat "$T/state/usage-seen.json")
u --alert >/dev/null; check "nothing new exits 0" 0 $?
[ "$before" = "$(cat "$T/state/usage-seen.json")" ]; check "nothing new leaves the state untouched" 0 $?
[ "$(grep -c 'usage event' "$T/stub.log")" = 2 ] && echo "  pass: nothing new sends nothing" || { echo "  FAIL: a repeat event was sent"; fails=$((fails + 1)); }

# Without --alert it prints and changes no state, even for a new event.
cat > "$T/data/door-ledger.json" <<'JSON'
[{"leaseId":"lease-cccc3333","payer":"0xcccccccccccccccccccccccccccccccccccccccc","createdAt":3000,"ticksPaidByRenter":1,"offer":{"id":"h1:o1"}}]
JSON
out=$(u); check "a dry run exits 0" 0 $?
case "$out" in *'outside wallet'*) echo "  pass: a dry run prints what it would send" ;; *) echo "  FAIL: a dry run printed no event"; fails=$((fails + 1)) ;; esac
grep -q 'lease-cccc3333' "$T/state/usage-seen.json"; check "a dry run marks nothing seen" 1 $?

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED: $fails"; exit 1; fi
