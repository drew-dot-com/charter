#!/bin/bash
# A check of charter-usage-check.sh's seen state on scratch state/data dirs: an event is
# marked seen only once its alert has actually been delivered. A failing channel leaves
# the state untouched and exits nonzero, so the next run retries the same event; the
# retry that lands commits it. Run it beside charter-usage-check.sh:
#   bash charter-usage-check.test.sh
set -u
here="$(cd "$(dirname "$0")" && pwd)"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/state" "$T/data"
fails=0
check() { # check <label> <got> <want>
  if [ "$2" = "$3" ]; then echo "  pass: $1"; else echo "  FAIL: $1 (got $2, want $3)"; fails=$((fails + 1)); fi
}
lease() { # lease <id> <createdAt>
  printf '{"leaseId":"%s","payer":"0x1111111111111111111111111111111111111111","createdAt":%s,"ticksPaidByRenter":1,"offer":{"id":"h1:o1"}}' "$1" "$2"
}
seen_leases() { python3 -c 'import json,sys; print(",".join(json.load(open(sys.argv[1]))["leases"]))' "$T/state/usage-seen.json" 2>/dev/null || echo missing; }
run() { # run [--alert]; channel settings come from the caller's environment
  CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$T/state" CHARTER_DOOR_DATA="$T/data" \
    FIRST_PARTY_PAYERS="0xfund" bash "$here/charter-usage-check.sh" "$@"
}

# A fake ntfy endpoint on localhost: 500 while the request count is at or below the
# number in $T/ntfy.fail_n (rewritable between calls), 200 after, as in
# charter-alert.test.sh. The scripts' own curl is used, so this is the real send path.
echo 0 > "$T/ntfy.count"; echo 0 > "$T/ntfy.fail_n"
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
NTFY_COUNT="$T/ntfy.count" NTFY_FAIL_N="$T/ntfy.fail_n" python3 - "$port" <<'PY' &
import http.server, os, sys
count_file = os.environ["NTFY_COUNT"]; fail_file = os.environ["NTFY_FAIL_N"]
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(open(count_file).read().strip() or 0) + 1
        open(count_file, "w").write(str(n))
        fail_n = int(open(fail_file).read().strip() or 0)
        self.send_response(500 if n <= fail_n else 200)
        self.end_headers()
        self.wfile.write(b"ok")
    def log_message(self, *a): pass
http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PY
NTFY_PID=$!
trap 'kill $NTFY_PID 2>/dev/null; rm -rf "$T"' EXIT
url="http://127.0.0.1:$port/topic"
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do (exec 3<>/dev/tcp/127.0.0.1/$port) 2>/dev/null && break || sleep 0.25; done

# First run records what is already there and sends nothing, even with --alert.
printf '[%s]' "$(lease lease-one 1000)" > "$T/data/door-ledger.json"
NTFY_URL="$url" run --alert; check "first run exits 0" "$?" 0
check "first run commits the seen set" "$(seen_leases)" "lease-one"
check "first run sends nothing" "$(cat "$T/ntfy.count")" 0

# A dry run reports the new lease and changes no state.
printf '[%s,%s]' "$(lease lease-one 1000)" "$(lease lease-two 2000)" > "$T/data/door-ledger.json"
out=$(run); check "dry run exits 0" "$?" 0
case "$out" in *"outside wallet opened"*) echo "  pass: dry run reports the new lease" ;; *) echo "  FAIL: dry run output: $out"; fails=$((fails + 1)) ;; esac
check "dry run leaves the seen set alone" "$(seen_leases)" "lease-one"

# The alert channel is down: the run fails and the event stays unseen.
echo 1 > "$T/ntfy.fail_n"
NTFY_URL="$url" run --alert; check "failed delivery exits nonzero" "$([ "$?" != 0 ] && echo nonzero)" nonzero
check "failed delivery leaves the event unseen" "$(seen_leases)" "lease-one"

# The channel recovers: the same event is delivered and only then marked seen.
NTFY_URL="$url" run --alert; check "retry exits 0" "$?" 0
check "retry commits the event as seen" "$(seen_leases)" "lease-one,lease-two"
check "exactly one delivery landed" "$(grep -c 'sent ntfy' "$T/state/alerts.log")" 1

# Nothing new left: no further send, state unchanged.
NTFY_URL="$url" run --alert; check "quiet run exits 0" "$?" 0
check "quiet run sends nothing more" "$(grep -c 'sent ntfy' "$T/state/alerts.log")" 1
check "quiet run keeps the seen set" "$(seen_leases)" "lease-one,lease-two"

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED: $fails"; exit 1; fi
