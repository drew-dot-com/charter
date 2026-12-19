#!/bin/bash
# Test for charter-host-channel.sh against a local stand-in for the edge connector:
# a healthy row, a missing row, a low row, and answers that are not a channel list at
# all. A malformed answer is a failed read (FAIL, exit 1, alert state untouched), never
# a closed channel.
#   bash deploy/ops/charter-host-channel.test.sh      (needs bash 4+, jq, curl, python3)
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; srv=""
trap '[ -n "$srv" ] && { kill "$srv"; wait "$srv"; } 2>/dev/null; rm -rf "$T"' EXIT
mkdir -p "$T/state"
echo test-token > "$T/token"
fails=0

# The stand-in serves whatever body is in $T/body, as a 200.
cat > "$T/edge.py" <<'PY'
import http.server, pathlib, sys
body_file = pathlib.Path(sys.argv[1])
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = body_file.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a): pass
s = http.server.HTTPServer(("127.0.0.1", 0), H)
print(s.server_port, flush=True)
s.serve_forever()
PY
python3 -I "$T/edge.py" "$T/body" > "$T/port" & srv=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$T/port" ] && break; sleep 0.2; done
port=$(cat "$T/port")

run() {
  CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$T/state" \
    EDGE_CONNECTOR_URL="http://127.0.0.1:$port" EDGE_BEARER_TOKEN_FILE="$T/token" \
    HOST_CHANNEL_ID=chan1234 "$here/charter-host-channel.sh" "$@"
}
check() { # check <label> <want rc> <want pattern> <output> <rc>
  if [ "$5" = "$2" ] && grep -q "$3" <<<"$4"; then echo "PASS $1"
  else echo "FAIL $1 (rc $5, want $2 and /$3/)"; echo "$4"; fails=1; fi
}
state() { cat "$T/state/hostchannel.state" 2>/dev/null || echo none; }

# 1. A healthy open row with headroom to spare: ok.
echo '[{"id":"chan1234","collateral":1000000,"watermark":100000,"landed":100000,"status":"open"}]' > "$T/body"
out=$(run --alert); rc=$?
check "a healthy channel is ok" 0 '^ok: host channel chan1234 headroom 1000000' "$out" "$rc"
[ "$(state)" = ok ] && echo "PASS alert state ok" || { echo "FAIL alert state not ok"; fails=1; }

# 2. Answers that are not a channel list: a failed read each time, and the ok
# alert state from step 1 is left exactly as it was.
for bad in '{"error":"nope"}' '"channels"' '[{"id":"chan1234","collateral":1.5,"watermark":0,"landed":0,"status":"open"}]' \
           '[{"id":"chan1234","collateral":"1000000","watermark":0,"landed":0,"status":"open"}]' \
           '[{"id":"chan1234","watermark":0,"landed":0,"status":"open"}]' \
           '[{"collateral":1000000,"watermark":0,"landed":0,"status":"open"}]' \
           '[{"id":"chan1234","collateral":-5,"watermark":0,"landed":0,"status":"open"}]' 'not json'; do
  echo "$bad" > "$T/body"
  out=$(run --alert); rc=$?
  check "a malformed answer is a failed read: $bad" 1 'the answer is not a channel list' "$out" "$rc"
  [ "$(state)" = ok ] && echo "PASS alert state untouched: $bad" || { echo "FAIL alert state changed on a malformed answer: $bad"; fails=1; }
done

# 3. A well-formed list without our row: closed or rotated, as before.
echo '[{"id":"other999","collateral":1000000,"watermark":0,"landed":0,"status":"open"}]' > "$T/body"
out=$(run --alert); rc=$?
check "a missing row still fails as closed" 1 'is not in the edge' "$out" "$rc"
[ "$(state)" = fail ] && echo "PASS alert state fail on a missing row" || { echo "FAIL alert state not fail on a missing row"; fails=1; }

# 4. A low row still fails the old way; an empty list is a missing row, not malformed.
echo '[{"id":"chan1234","collateral":100000,"watermark":90000,"landed":0,"status":"open"}]' > "$T/body"
out=$(run); rc=$?
check "a low channel fails" 1 '^FAIL: host channel chan1234 headroom 10000' "$out" "$rc"
echo '[]' > "$T/body"
out=$(run); rc=$?
check "an empty list is a missing row" 1 'is not in the edge' "$out" "$rc"

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED"; exit 1; fi
