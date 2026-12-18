#!/bin/bash
# Test for charter-canary.sh against a scratch door on 127.0.0.1: an offers
# answer whose expiresAt is missing or not a number is a FAIL (and an alert),
# not a crash with neither.
#   bash deploy/ops/charter-canary.test.sh   (needs bash 4+, jq, curl, python3)
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"; kill "$server" 2>/dev/null' EXIT
mkdir -p "$T/state"
fails=0
check() { if [ "$2" = 0 ]; then echo "PASS $1"; else echo "FAIL $1"; fails=1; fi; }

# The scratch door: /v1/door and /v1/hosts answer, /v1/offers serves $T/offers.json.
cat > "$T/door.py" <<'PY'
import http.server, os, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/v1/offers":
            body = open(os.path.join(sys.argv[1], "offers.json"), "rb").read()
        elif self.path == "/v1/hosts":
            body = b"[]"
        else:
            body = b"{}"
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a):
        pass
srv = http.server.HTTPServer(("127.0.0.1", 0), H)
open(os.path.join(sys.argv[1], "port"), "w").write(str(srv.server_address[1]))
srv.serve_forever()
PY
python3 "$T/door.py" "$T" & server=$!
for _ in $(seq 1 50); do [ -f "$T/port" ] && break; sleep 0.1; done
DOOR="http://127.0.0.1:$(cat "$T/port")"
run() {
  CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$T/state" CHARTER_DOOR_URL="$DOOR" \
    "$here/charter-canary.sh" "$@"
}

# 1. An offer with no expiresAt: FAIL, exit 1, no crash.
echo '[{"offerId":"a"}]' > "$T/offers.json"
out=$(run 2>&1); rc=$?
[ "$rc" = 1 ]; check "missing expiresAt exits 1" $?
case "$out" in *"FAIL:"*"numeric expiresAt"*) rc=0 ;; *) rc=1 ;; esac
check "missing expiresAt is a FAIL line ($out)" $rc

# 2. A string expiresAt, with --alert: FAIL and the alert is recorded.
echo '[{"offerId":"a","expiresAt":"soon"}]' > "$T/offers.json"
out=$(run --alert 2>&1); rc=$?
[ "$rc" = 1 ]; check "string expiresAt exits 1" $?
grep -q 'DOWN' "$T/state/alerts.log" 2>/dev/null; check "string expiresAt alerts" $?

# 3. A sound offer expiring in an hour: ok.
exp=$(( ($(date +%s) + 3600) * 1000 ))
printf '[{"offerId":"a","expiresAt":%s}]\n' "$exp" > "$T/offers.json"
out=$(run 2>&1); rc=$?
[ "$rc" = 0 ]; check "sound offer exits 0" $?
case "$out" in "door ok:"*) rc=0 ;; *) rc=1 ;; esac
check "sound offer reports ok ($out)" $rc

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED"; exit 1; fi
