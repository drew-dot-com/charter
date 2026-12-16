#!/bin/bash
# Test for charter-canary.sh against a stub door on 127.0.0.1: a mistyped
# OFFER_MIN_MINUTES must fall back to 5 (not pass an offer about to expire),
# and an offers list with no readable expiresAt must fail, not read as ok.
#   bash deploy/ops/charter-canary.test.sh      (needs bash 4+, curl, jq, python3)
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"; kill "$srv" 2>/dev/null' EXIT
fails=0

# Stub door: /v1/door is {}, /v1/offers is whatever $T/offers holds.
cat > "$T/door.py" <<'PY'
import http.server, os, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = b"{}" if self.path == "/v1/door" else open(os.environ["OFFERS"], "rb").read()
        self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a): pass
http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PY
port=$(( (RANDOM % 20000) + 20000 ))
OFFERS="$T/offers" python3 "$T/door.py" "$port" & srv=$!
for _ in $(seq 1 50); do curl -fsS -m 2 "http://127.0.0.1:$port/v1/door" >/dev/null 2>&1 && break; sleep 0.1; done
run() { CHARTER_OPS_ENV=/nonexistent CHARTER_DOOR_URL="http://127.0.0.1:$port" "$here/charter-canary.sh"; }

# 1. Offer expiring in a minute, knob mistyped: the default 5 still fails it.
echo "[{\"expiresAt\": $(( $(date +%s) * 1000 + 60000 ))}]" > "$T/offers"
out=$(OFFER_MIN_MINUTES=abc run); rc=$?
[ "$rc" = 1 ] && echo "PASS exit 1 on expiring offer with mistyped knob" || { echo "FAIL exit $rc on expiring offer with mistyped knob"; echo "$out"; fails=1; }

# 2. Same offer, knob 0: a plain count is honoured and the canary passes.
out=$(OFFER_MIN_MINUTES=0 run); rc=$?
[ "$rc" = 0 ] && echo "PASS exit 0 with OFFER_MIN_MINUTES=0" || { echo "FAIL exit $rc with OFFER_MIN_MINUTES=0"; echo "$out"; fails=1; }

# 3. No readable expiresAt (a string): fail, not ok with a blank expiry.
echo '[{"expiresAt": "soon"}]' > "$T/offers"
out=$(run); rc=$?
[ "$rc" = 1 ] && echo "PASS exit 1 on unreadable expiresAt" || { echo "FAIL exit $rc on unreadable expiresAt"; echo "$out"; fails=1; }
grep -q 'no readable expiresAt' <<<"$out" && echo "PASS failure names expiresAt" || { echo "FAIL failure does not name expiresAt"; echo "$out"; fails=1; }

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED"; exit 1; fi
