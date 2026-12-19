#!/bin/bash
# Test for charter-host-channel.sh against a fake edge (python3 http server on
# localhost serving a canned /channels body): a 200 whose body is not a list of
# rows with whole micro amounts is a failed read — FAIL, exit 1, alert state
# untouched — not a closed channel. A well-formed list without our row still
# alerts as closed/rotated.
#   bash deploy/ops/charter-host-channel.test.sh      (needs bash 4+, jq, curl, python3)
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"; kill ${SRV:-} 2>/dev/null' EXIT
mkdir -p "$T/state"
echo tok > "$T/token"
echo '[]' > "$T/edge-body"
python3 - "$T" <<'PY' &
import http.server, sys, pathlib
T = pathlib.Path(sys.argv[1])
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = (T / "edge-body").read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a):
        pass
s = http.server.HTTPServer(("127.0.0.1", 0), H)
(T / "edge-port").write_text(str(s.server_address[1]))
s.serve_forever()
PY
SRV=$!
for i in $(seq 1 50); do [ -s "$T/edge-port" ] && break; sleep 0.1; done
port="$(cat "$T/edge-port")"
fails=0
run() { CHARTER_OPS_ENV=/nonexistent EDGE_CONNECTOR_URL="http://127.0.0.1:$port" EDGE_BEARER_TOKEN_FILE="$T/token" HOST_CHANNEL_ID=chan1234 CHARTER_OPS_STATE="$T/state" "$here/charter-host-channel.sh" "$@"; }
expect() { if grep -q "$1" <<<"$2"; then echo "PASS $1"; else echo "FAIL missing: $1"; echo "$2"; fails=1; fi; }
expect_absent() { if grep -q "$1" <<<"$2"; then echo "FAIL unexpected: $1"; echo "$2"; fails=1; else echo "PASS absent: $1"; fi; }

# 1. Malformed bodies: failed read, exit 1, no alert state written.
for bad in '{"error":"nope"}' 'not json' '[{"id":"chan1234","collateral":1000000.5,"watermark":0,"landed":0,"status":"open"}]' '[{"id":"chan1234","collateral":"1000000","watermark":0,"landed":0,"status":"open"}]' '[{"id":7,"collateral":1000000,"watermark":0,"landed":0,"status":"open"}]'; do
  echo "$bad" > "$T/edge-body"
  out=$(run --alert); rc=$?
  [ "$rc" = 1 ] && echo "PASS exit 1 on malformed body $bad" || { echo "FAIL exit $rc on malformed body $bad"; echo "$out"; fails=1; }
  expect '^FAIL: GET .* not a list of channel rows' "$out"
  expect_absent 'not in the edge' "$out"
  [ ! -e "$T/state/hostchannel.state" ] && echo "PASS alert state untouched on malformed body" || { echo "FAIL alert state written on malformed body"; fails=1; }
done

# 2. Well-formed list without our row: closed/rotated, alerts.
echo '[{"id":"other","collateral":1000000,"watermark":0,"landed":0,"status":"open"}]' > "$T/edge-body"
out=$(run --alert); rc=$?
[ "$rc" = 1 ] && echo "PASS exit 1 on missing row" || { echo "FAIL exit $rc on missing row"; echo "$out"; fails=1; }
expect 'not in the edge' "$out"
[ "$(cat "$T/state/hostchannel.state" 2>/dev/null)" = fail ] && echo "PASS hostchannel alert state is fail" || { echo "FAIL hostchannel alert state not fail"; fails=1; }

# 3. Healthy row: ok, state recovers. Low headroom: FAIL.
echo '[{"id":"chan1234","collateral":1000000,"watermark":100000,"landed":0,"status":"open"}]' > "$T/edge-body"
out=$(run --alert); rc=$?
[ "$rc" = 0 ] && echo "PASS exit 0 on healthy channel" || { echo "FAIL exit $rc on healthy channel"; echo "$out"; fails=1; }
expect '^ok:' "$out"
[ "$(cat "$T/state/hostchannel.state" 2>/dev/null)" = ok ] && echo "PASS hostchannel alert state recovers to ok" || { echo "FAIL hostchannel alert state not ok"; fails=1; }
echo '[{"id":"chan1234","collateral":100000,"watermark":90000,"landed":0,"status":"open"}]' > "$T/edge-body"
out=$(run); rc=$?
[ "$rc" = 1 ] && echo "PASS exit 1 on low headroom" || { echo "FAIL exit $rc on low headroom"; echo "$out"; fails=1; }

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED"; exit 1; fi
