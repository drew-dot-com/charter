#!/bin/bash
# A check of charter-usage-check.sh's seen-state commit ordering on scratch state/data
# dirs: an event is marked seen only after its alert is delivered, so a failed send is
# retried on the next run instead of being lost. A fake ntfy endpoint on localhost
# answers 500 while the request count is at or below the number in $T/ntfy.fail_n
# (rewritable between calls), 200 after; the scripts' own curl exercises the real
# send path. Run it beside charter-usage-check.sh and charter-alert.sh:
# bash charter-usage-check.test.sh
set -u
here="$(cd "$(dirname "$0")" && pwd)"
T=$(mktemp -d); trap 'kill ${NTFY_PID:-} 2>/dev/null; rm -rf "$T"' EXIT
mkdir -p "$T/state" "$T/data"
fails=0
check() { # check <label> <got> <want>
  if [ "$2" = "$3" ]; then echo "  pass: $1"; else echo "  FAIL: $1 (got $2, want $3)"; fails=$((fails + 1)); fi
}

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
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do (exec 3<>/dev/tcp/127.0.0.1/$port) 2>/dev/null && break || sleep 0.25; done
url="http://127.0.0.1:$port/topic"

run_usage() { CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$T/state" CHARTER_DOOR_DATA="$T/data" NTFY_URL="$url" bash "$here/charter-usage-check.sh" --alert >/dev/null 2>&1; echo $?; }
seen_has() { python3 -c "import json; d=json.load(open('$T/state/usage-seen.json')); print('yes' if '$1' in d.get('leases',[]) else 'no')" 2>/dev/null || echo missing; }

# First run records what is already there and sends nothing; the recording-only
# candidate still commits, or the first run would repeat forever.
echo '[]' > "$T/data/door-ledger.json"
check "first run exits 0" "$(run_usage)" 0
check "first run commits the seen state" "$([ -f "$T/state/usage-seen.json" ] && echo yes || echo no)" yes
check "first run sends nothing" "$(cat "$T/ntfy.count")" 0

# A new outside lease while the channel is down: not marked seen, nonzero exit.
cat > "$T/data/door-ledger.json" <<'JSON'
[{"leaseId":"lease-aaaa1111","payer":"0xoutside1","createdAt":1000,"ticksPaidByRenter":1,"offer":{"id":"home-1"}}]
JSON
echo 99 > "$T/ntfy.fail_n"
check "failed delivery exits nonzero" "$(run_usage)" 1
check "failed delivery does not mark the event seen" "$(seen_has lease-aaaa1111)" no

# The channel recovers: the same event is retried, delivered, then marked seen.
echo 0 > "$T/ntfy.fail_n"
before=$(cat "$T/ntfy.count")
check "retry exits 0" "$(run_usage)" 0
check "retry delivers the event" "$([ "$(cat "$T/ntfy.count")" -gt "$before" ] && echo yes || echo no)" yes
check "seen is marked after delivery" "$(seen_has lease-aaaa1111)" yes

# Nothing new: exit 0, no send.
before=$(cat "$T/ntfy.count")
check "nothing-new run exits 0" "$(run_usage)" 0
check "nothing-new run sends nothing" "$(cat "$T/ntfy.count")" "$before"

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED: $fails"; exit 1; fi
