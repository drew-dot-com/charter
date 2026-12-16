#!/bin/bash
# Test for charter-host-channel.sh against a stub edge on 127.0.0.1: mistyped
# knobs must fall back to their defaults, not pass a spent channel (or divide
# by zero computing the days left).
#   bash deploy/ops/charter-host-channel.test.sh   (needs bash 4+, curl, jq, python3)
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"; kill "$srv" 2>/dev/null' EXIT
fails=0
echo dummy-token > "$T/token"

# Stub edge: /channels is whatever $T/rows holds.
cat > "$T/edge.py" <<'PY'
import http.server, os, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = open(os.environ["ROWS"], "rb").read()
        self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a): pass
http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PY
port=$(( (RANDOM % 20000) + 20000 ))
ROWS="$T/rows" python3 "$T/edge.py" "$port" & srv=$!
for _ in $(seq 1 50); do curl -fsS -m 2 "http://127.0.0.1:$port/channels" >/dev/null 2>&1 && break; sleep 0.1; done
run() { CHARTER_OPS_ENV=/nonexistent EDGE_CONNECTOR_URL="http://127.0.0.1:$port" EDGE_BEARER_TOKEN_FILE="$T/token" HOST_CHANNEL_ID=chan123456 "$here/charter-host-channel.sh"; }

# 1. Headroom 10, minimum mistyped: the default 300000 still fails it.
echo '[{"id":"chan123456","collateral":10,"watermark":0,"landed":0,"status":"open"}]' > "$T/rows"
out=$(HOST_HEADROOM_MIN=abc run); rc=$?
[ "$rc" = 1 ] && echo "PASS exit 1 on spent channel with mistyped minimum" || { echo "FAIL exit $rc on spent channel with mistyped minimum"; echo "$out"; fails=1; }

# 2. Healthy headroom, zero write cost: the default divisor still reports days.
echo '[{"id":"chan123456","collateral":720000,"watermark":0,"landed":0,"status":"open"}]' > "$T/rows"
out=$(HOST_WRITE_COST=0 run); rc=$?
[ "$rc" = 0 ] && echo "PASS exit 0 with HOST_WRITE_COST=0" || { echo "FAIL exit $rc with HOST_WRITE_COST=0"; echo "$out"; fails=1; }
grep -q 'about 10 days' <<<"$out" && echo "PASS days computed on the default write cost" || { echo "FAIL days not computed on the default"; echo "$out"; fails=1; }

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED"; exit 1; fi
