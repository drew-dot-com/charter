#!/bin/bash
# Test for charter-host-channel.sh against a scratch edge answering from a file:
# a 200 answer that is not a JSON array of rows with whole micro amounts is a
# failed read (FAIL, exit 1, alert state untouched), not a closed channel.
#   bash deploy/ops/charter-host-channel.test.sh      (needs bash 4+, jq, curl, python3)
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'kill "$srv" 2>/dev/null; rm -rf "$T"' EXIT
mkdir -p "$T/state"
echo test-token > "$T/token"
fails=0

python3 - "$T" <<'PY' &
import http.server, sys
t = sys.argv[1]
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = open(t + "/body", "rb").read()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a): pass
s = http.server.HTTPServer(("127.0.0.1", 0), H)
open(t + "/port", "w").write(str(s.server_address[1]))
s.serve_forever()
PY
srv=$!
for _ in $(seq 1 50); do [ -s "$T/port" ] && break; sleep 0.1; done
port="$(cat "$T/port")"

run() { CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$T/state" EDGE_CONNECTOR_URL="http://127.0.0.1:$port" EDGE_BEARER_TOKEN_FILE="$T/token" HOST_CHANNEL_ID=chan1234 "$here/charter-host-channel.sh" "$@"; }
check() { # name want_rc body
  printf '%s' "$3" > "$T/body"
  echo ok > "$T/state/hostchannel.state"
  out=$(run --alert 2>&1); rc=$?
  if [ "$rc" = "$2" ]; then echo "PASS $1 exit $rc"; else echo "FAIL $1 exit $rc want $2"; echo "$out"; fails=1; fi
}
expect() { if grep -q "$1" <<<"$out"; then echo "PASS $1"; else echo "FAIL missing: $1"; echo "$out"; fails=1; fi; }
expect_absent() { if grep -q "$1" <<<"$out"; then echo "FAIL unexpected: $1"; echo "$out"; fails=1; else echo "PASS absent: $1"; fi; }
state_is() { if [ "$(cat "$T/state/hostchannel.state")" = "$1" ]; then echo "PASS alert state $1"; else echo "FAIL alert state $(cat "$T/state/hostchannel.state") want $1"; fails=1; fi; }

# 1. Valid row, ample headroom: ok.
check "valid ample" 0 '[{"id":"chan1234","collateral":2000000,"watermark":1000,"landed":0,"status":"open"}]'
expect '^ok: host channel'
state_is ok

# 2. Malformed answers: failed read, no closed-channel alert, state untouched.
for body in \
  'not json' \
  '{"id":"chan1234","collateral":2000000,"watermark":0,"landed":0,"status":"open"}' \
  '[{"id":"chan1234","status":"open"}]' \
  '[{"id":"chan1234","collateral":2000000.5,"watermark":0,"landed":0,"status":"open"}]' \
  '[{"id":"chan1234","collateral":"2000000","watermark":0,"landed":0,"status":"open"}]' \
  '[{"id":"chan1234","collateral":-5,"watermark":0,"landed":0,"status":"open"}]' \
  '[{"id":"chan1234","collateral":2000000000000000,"watermark":0,"landed":0,"status":"open"}]' \
  '[{"id":7,"collateral":2000000,"watermark":0,"landed":0,"status":"open"}]' \
  '["chan1234"]' \
  'null' \
  ''; do
  check "malformed $body" 1 "$body"
  expect '^FAIL:.*malformed'
  expect_absent 'closed or rotated'
  state_is ok
done

# 3. Valid array without our row: still the closed/rotated alert.
check "missing row" 1 '[{"id":"other","collateral":2000000,"watermark":0,"landed":0,"status":"open"}]'
expect 'closed or rotated'
state_is fail

# 4. Valid row, low headroom: still fails as low.
check "low headroom" 1 '[{"id":"chan1234","collateral":1000,"watermark":900,"landed":0,"status":"open"}]'
expect '^FAIL: host channel'
state_is fail

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED"; exit 1; fi
