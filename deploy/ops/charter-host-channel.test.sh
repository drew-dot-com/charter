#!/bin/bash
# Test for charter-host-channel.sh against a canned edge connector: a healthy
# row, a missing row and a low row still get their verdicts, and a 200 answer
# that is not a channel list of whole micro amounts is a failed read — FAIL,
# exit 1, alert state untouched — never a closed channel.
#   bash deploy/ops/charter-host-channel.test.sh   (needs bash 4+, python3, jq, curl)
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"
mkdir -p "$T/state"
echo tok > "$T/token"
echo '[]' > "$T/body"
PORT=22941
python3 - "$T/body" "$PORT" <<'PY' &
import http.server, sys
bodyfile, port = sys.argv[1], int(sys.argv[2])
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        b = open(bodyfile, 'rb').read()
        self.send_response(200)
        self.send_header('Content-Length', str(len(b)))
        self.end_headers()
        self.wfile.write(b)
    def log_message(self, *a):
        pass
http.server.HTTPServer(('127.0.0.1', port), H).serve_forever()
PY
SRV=$!
trap 'kill $SRV 2>/dev/null; wait $SRV 2>/dev/null; rm -rf "$T"' EXIT
sleep 1
fails=0
run() {
  env -u TELEGRAM_BOT_TOKEN_FILE -u TELEGRAM_CHAT_ID -u NTFY_URL \
    CHARTER_OPS_ENV=/nonexistent EDGE_CONNECTOR_URL="http://127.0.0.1:$PORT" \
    EDGE_BEARER_TOKEN_FILE="$T/token" HOST_CHANNEL_ID=chan1234 \
    CHARTER_OPS_STATE="$T/state" "$here/charter-host-channel.sh" "$@"
}
expect() { if grep -q "$1" <<<"$2"; then echo "PASS $1"; else echo "FAIL missing: $1"; echo "$2"; fails=1; fi; }
expect_absent() { if grep -q "$1" <<<"$2"; then echo "FAIL unexpected: $1"; echo "$2"; fails=1; else echo "PASS absent: $1"; fi; }
state() { cat "$T/state/hostchannel.state" 2>/dev/null || echo none; }

# 1. Healthy row: headroom is collateral minus unlanded vouchers, exit 0.
echo '[{"id":"chan1234","collateral":1000000,"watermark":100000,"landed":50000,"status":"open"}]' > "$T/body"
out=$(run --alert); rc=$?
[ "$rc" = 0 ] && echo "PASS exit 0 on healthy channel" || { echo "FAIL exit $rc on healthy channel"; echo "$out"; fails=1; }
expect '^ok: host channel chan1234 headroom 950000 micro-USDC' "$out"
[ "$(state)" = ok ] && echo "PASS alert state ok on healthy channel" || { echo "FAIL alert state $(state) on healthy channel"; fails=1; }

# 2. Malformed answers are a failed read: exit 1, no closed/low verdict, and
# the ok alert state from case 1 is left exactly as it was.
for bad in \
  '{"error":"nope"}' \
  'not json{{{' \
  '' \
  '[{"id":"chan1234","collateral":1000000.5,"watermark":0,"landed":0,"status":"open"}]' \
  '[{"id":"chan1234","collateral":"lots","watermark":0,"landed":0,"status":"open"}]' \
  '[{"id":"chan1234","collateral":-1,"watermark":0,"landed":0,"status":"open"}]' \
  '[{"id":"chan1234","collateral":1000000,"watermark":0,"status":"open"}]' \
  '[{"id":1234,"collateral":1000000,"watermark":0,"landed":0,"status":"open"}]' \
  '[{"id":"chan1234","collateral":10000000000000000,"watermark":0,"landed":0,"status":"open"}]' \
  '[{"id":"other","collateral":"lots","watermark":0,"landed":0,"status":"open"},{"id":"chan1234","collateral":1000000,"watermark":0,"landed":0,"status":"open"}]'
do
  printf '%s' "$bad" > "$T/body"
  out=$(run --alert); rc=$?
  [ "$rc" = 1 ] && echo "PASS exit 1 on malformed answer: ${bad:-<empty>}" || { echo "FAIL exit $rc on malformed answer: ${bad:-<empty>}"; echo "$out"; fails=1; }
  expect '^FAIL: .*not a channel list of whole micro amounts' "$out"
  expect_absent 'closed or rotated' "$out"
  [ "$(state)" = ok ] && echo "PASS malformed answer leaves alert state untouched" || { echo "FAIL malformed answer changed alert state to $(state)"; fails=1; }
done

# 3. Our row missing from a well-formed list is still the closed verdict.
echo '[{"id":"other","collateral":1000000,"watermark":0,"landed":0,"status":"open"}]' > "$T/body"
out=$(run --alert); rc=$?
[ "$rc" = 1 ] && echo "PASS exit 1 on missing channel" || { echo "FAIL exit $rc on missing channel"; echo "$out"; fails=1; }
expect 'is not in the edge' "$out"
[ "$(state)" = fail ] && echo "PASS missing channel alerts fail" || { echo "FAIL missing channel alert state $(state)"; fails=1; }

# 4. A well-formed low row still fails as low, and a closed status still fails.
echo '[{"id":"chan1234","collateral":100000,"watermark":90000,"landed":0,"status":"open"}]' > "$T/body"
out=$(run); rc=$?
[ "$rc" = 1 ] && echo "PASS exit 1 on low channel" || { echo "FAIL exit $rc on low channel"; echo "$out"; fails=1; }
expect '^FAIL: host channel chan1234 headroom 10000 micro-USDC.*under 300000' "$out"
echo '[{"id":"chan1234","collateral":1000000,"watermark":0,"landed":0,"status":"closed"}]' > "$T/body"
out=$(run); rc=$?
[ "$rc" = 1 ] && echo "PASS exit 1 on closed-status channel" || { echo "FAIL exit $rc on closed-status channel"; echo "$out"; fails=1; }
expect '^FAIL: host channel chan1234 headroom 1000000 micro-USDC' "$out"

# 5. Healthy again recovers (control).
echo '[{"id":"chan1234","collateral":1000000,"watermark":0,"landed":0,"status":"open"}]' > "$T/body"
out=$(run --alert); rc=$?
[ "$rc" = 0 ] && echo "PASS exit 0 on healthy channel again" || { echo "FAIL exit $rc on healthy channel again"; echo "$out"; fails=1; }
[ "$(state)" = ok ] && echo "PASS alert state recovers to ok" || { echo "FAIL alert state did not recover, is $(state)"; fails=1; }

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED"; exit 1; fi
