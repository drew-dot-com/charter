#!/bin/bash
# A check of charter-exit-guard.sh on fakes: no anon, no Google, no alerts sent, nothing
# signalled. Needs bash, curl and python3; runs on Linux or macOS, beside charter-exit-guard.sh:
#   bash charter-exit-guard.test.sh
# Part 1 fakes the probe (EXIT_GUARD_PROBE, answers taken in order from a list), the reload
# (EXIT_GUARD_RELOAD) and charter-alert.sh, and walks: ok, a block a reload clears, blocks held
# by the rate limit until the third run alerts, an unknown run breaking the count (logged),
# alternating blocked/unknown never alerting, a clear that fails warning on stderr, recovery,
# a one-off block, no answer, a JSON 403,
# a reload that does not clear it, a reload that fails, and a run without --act.
# Part 2 runs the real probe (curl, no SOCKS) against a local server that answers like Google
# does: its HTML 403 page, then the JSON 400 for a bad key.
# Part 3 runs the real reload against a pid file naming a process that is not anon: refused,
# and the process is not signalled. Exits non-zero on the first wrong line.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
guard="$here/charter-exit-guard.sh"
T=$(mktemp -d); srv=""
trap '[ -n "$srv" ] && { kill "$srv"; wait "$srv"; } 2>/dev/null; rm -rf "$T"' EXIT
fails=0
want() { # want <output> <pattern> <label>
  if printf '%s\n' "$1" | grep -qE -- "$2"; then echo "  pass: $3"; else echo "  FAIL: $3 (no line matching: $2)"; fails=$((fails + 1)); fi
}
lacks() { # lacks <output> <pattern> <label>
  if printf '%s\n' "$1" | grep -qE -- "$2"; then echo "  FAIL: $3 (a line matches: $2)"; fails=$((fails + 1)); else echo "  pass: $3"; fi
}
count() { [ -f "$1" ] && wc -l < "$1" | tr -d ' ' || echo 0; }

# The fake probe prints the next answer from $T/answers; the fake reload and alert log their calls.
printf '#!/bin/sh\nhead -n 1 %s/answers\ntail -n +2 %s/answers > %s/answers.rest\nmv %s/answers.rest %s/answers\n' "$T" "$T" "$T" "$T" "$T" > "$T/probe"
printf '#!/bin/sh\necho reload >> %s/reloads\n' "$T" > "$T/reload"
printf '#!/bin/sh\necho "$@" >> %s/alerts\n' "$T" > "$T/alert"
printf '#!/bin/sh\necho "kill: no such process"\nexit 1\n' > "$T/reload-fails"
chmod +x "$T/probe" "$T/reload" "$T/alert" "$T/reload-fails"
J='400 application/json; charset=UTF-8'
H='403 text/html; charset=UTF-8'
answers() { printf '%s\n' "$@" > "$T/answers"; }
run() { # run [args]: the guard on the fakes, with no waits
  CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$T/state" CHARTER_ALERT="$T/alert" \
    EXIT_GUARD_PROBE="$T/probe" EXIT_GUARD_RELOAD="${RELOAD_CMD:-$T/reload}" \
    EXIT_GUARD_CONFIRM_SECONDS=0 EXIT_GUARD_SETTLE_SECONDS=0 bash "$guard" "$@"
}

echo "== part 1: ok"
answers "$J"; out=$(run --act); rc=$?; echo "$out"
[ "$rc" = 0 ] && echo "  pass: a healthy ok run exits 0" || { echo "  FAIL: a healthy ok run exited $rc"; fails=$((fails + 1)); }
want "$out" '^ok anon-exit Google answers through charter-anon: 400 application/json' "JSON 400 is ok"
want "$(cat "$T/alerts")" '^anon-exit ok ' "ok told to charter-alert"
[ "$(count "$T/reloads")" = 0 ] && echo "  pass: no reload" || { echo "  FAIL: reloaded on ok"; fails=$((fails + 1)); }

echo "== part 1: a block a reload clears"
answers "$H" "$H" "$J"; out=$(run --act); echo "$out"
want "$out" '^reloaded anon-exit: blocked \(403 text/html; charset=UTF-8\), reloaded charter-anon, now 400 application/json' "confirmed block, reload, cleared"
[ "$(count "$T/reloads")" = 1 ] && echo "  pass: one reload" || { echo "  FAIL: reloads $(count "$T/reloads")"; fails=$((fails + 1)); }
want "$(cat "$T/state/exit-guard.log")" 'blocked \(403 text/html; charset=UTF-8\), reloaded charter-anon, cleared' "the reload is logged"
[ -s "$T/state/exit-guard.reload.at" ] && echo "  pass: reload time kept" || { echo "  FAIL: no reload time"; fails=$((fails + 1)); }
lacks "$(cat "$T/alerts")" 'fail' "a cleared block sends no fail"

for n in 1 2; do
  echo "== part 1: blocked again, held by the rate limit, run $n"
  answers "$H" "$H"; out=$(run --act); echo "$out"
  want "$out" "^blocked anon-exit: Google's error page \(403 text/html; charset=UTF-8\), run $n; last reload 0 min ago, the next in 30 min" "held run $n"
  lacks "$(cat "$T/alerts")" 'fail' "no fail before the third run"
done
[ "$(count "$T/reloads")" = 1 ] && echo "  pass: still one reload" || { echo "  FAIL: reloads $(count "$T/reloads")"; fails=$((fails + 1)); }
echo "== part 1: blocked, run 3"
answers "$H" "$H"; out=$(run --act); echo "$out"
want "$out" '^fail anon-exit Google refuses charter-anon.s exits: .* in 3 runs in a row' "third run says fail"
want "$(cat "$T/alerts")" "^anon-exit fail Google refuses charter-anon's exits " "fail told to charter-alert"
echo "== part 1: an unknown run breaks the blocked count"
alerts_before=$(count "$T/alerts")
answers '000 -'; out=$(run --act); echo "$out"
[ "$(count "$T/alerts")" = "$alerts_before" ] && echo "  pass: unknown after the fail alert sends nothing; the alert stands" || { echo "  FAIL: unknown sent an alert"; fails=$((fails + 1)); }
want "$out" '^unknown anon-exit: 000 - from https://generativelanguage\.googleapis\.com/v1beta/models; not a Google block$' "unknown after three blocked runs"
[ -e "$T/state/exit-guard.runs" ] && { echo "  FAIL: runs left after unknown"; fails=$((fails + 1)); } || echo "  pass: unknown cleared the runs"
answers "$H" "$H"; out=$(run --act); echo "$out"
want "$out" "^blocked anon-exit: Google's error page \\(403 text/html; charset=UTF-8\\), run 1;" "the next block starts again at run 1, not run 4"
echo "== part 1: an unknown run without --act changes nothing"
answers '000 -'; out=$(run); echo "$out"
want "$out" '^unknown anon-exit: ' "unknown, said only"
[ "$(cat "$T/state/exit-guard.runs")" = 1 ] && echo "  pass: read-only unknown kept the count" || { echo "  FAIL: read-only unknown changed the count"; fails=$((fails + 1)); }
answers "$H" "$H"; out=$(run --act); echo "$out"
want "$out" "^blocked anon-exit: .* run 2;" "so the next block is run 2"
echo "== part 1: alternating blocked and unknown never reaches the alert"
alerts_before=$(count "$T/alerts")
for n in 1 2 3; do
  answers '000 -'; out=$(run --act); echo "$out"
  want "$out" '^unknown anon-exit: ' "alternating unknown $n"
  answers "$H" "$H"; out=$(run --act); echo "$out"
  want "$out" "^blocked anon-exit: .* run 1;" "alternating block $n starts again at run 1"
done
[ "$(count "$T/alerts")" = "$alerts_before" ] && echo "  pass: alternating blocked/unknown sent no alert" || { echo "  FAIL: alternating sent an alert"; fails=$((fails + 1)); }
want "$(cat "$T/state/exit-guard.log")" 'unknown \(000 -\), cleared the blocked run count' "the unknown reset is logged"
echo "== part 1: a zero-shaped runs file is no count, so unknown logs no reset"
printf ' 00 \n' > "$T/state/exit-guard.runs"
cleared_before=$(grep -c 'cleared the blocked run count' "$T/state/exit-guard.log" || true)
answers '000 -'; out=$(run --act); echo "$out"
want "$out" '^unknown anon-exit: ' "unknown with a zero-shaped runs file"
[ "$(grep -c 'cleared the blocked run count' "$T/state/exit-guard.log" || true)" = "$cleared_before" ] && echo "  pass: zero-shaped count logged no reset" || { echo "  FAIL: zero-shaped count logged a reset"; fails=$((fails + 1)); }
echo "== part 1: a clear that fails warns on stderr, keeping the verdict line on stdout"
rm -f "$T/state/exit-guard.runs"; mkdir "$T/state/exit-guard.runs"
answers '000 -'; out=$(run --act 2>"$T/stderr"); echo "$out"
want "$out" '^unknown anon-exit: 000 - from ' "the verdict is still the stdout line"
lacks "$out" 'could not clear' "the clear warning is not on stdout"
want "$(cat "$T/stderr")" 'could not clear .*exit-guard\.runs; the blocked count may survive' "the clear warning is on stderr"
want "$(cat "$T/state/exit-guard.log")" 'could not clear .*exit-guard\.runs; the blocked count may survive' "the clear failure is also in exit-guard.log"
want "$(cat "$T/alerts")" '^anon-exit fail exit-guard cannot clear the blocked count' "a failed clear on unknown sends a fail alert"
echo "== part 1: a failing clear on the ok path still sends the recovery, exits non-zero, and warns"
alerts_before=$(count "$T/alerts")
answers "$J"; out=$(run --act 2>"$T/stderr"); rc=$?; echo "$out"
[ "$rc" != 0 ] && echo "  pass: a failed clear exits non-zero" || { echo "  FAIL: a failed clear exited 0"; fails=$((fails + 1)); }
lacks "$out" 'sending the recovery anyway' "the clear-failed warning is not a second stdout verdict line"
want "$(cat "$T/stderr")" 'sending the recovery anyway' "the recovery warning is on stderr when the clear fails"
[ "$(count "$T/alerts")" = "$((alerts_before + 1))" ] && echo "  pass: ok alert sent after a failed clear" || { echo "  FAIL: no ok alert after a failed clear"; fails=$((fails + 1)); }
want "$(cat "$T/stderr")" 'could not clear .*exit-guard\.runs' "the ok-path clear warning is on stderr"
echo "== part 1: a failing clear on the reload-cleared path still sends the recovery, exits non-zero, and warns"
echo 0 > "$T/state/exit-guard.reload.at"
alerts_before=$(count "$T/alerts")
answers "$H" "$H" "$J"; out=$(run --act 2>"$T/stderr"); rc=$?; echo "$out"
[ "$rc" != 0 ] && echo "  pass: a failed clear after reload exits non-zero" || { echo "  FAIL: a failed clear after reload exited 0"; fails=$((fails + 1)); }
want "$out" '^reloaded anon-exit: blocked .* now 400 application/json' "the reload-cleared line is still said when the clear fails"
lacks "$out" 'sending the recovery anyway' "the reload clear-failed warning is not a second stdout verdict line"
want "$(cat "$T/stderr")" 'sending the recovery anyway' "the recovery warning is on stderr after the reload when the clear fails"
[ "$(count "$T/alerts")" = "$((alerts_before + 1))" ] && echo "  pass: ok alert sent after a failed reload clear" || { echo "  FAIL: no ok alert after a failed reload clear"; fails=$((fails + 1)); }
want "$(cat "$T/stderr")" 'could not clear .*exit-guard\.runs' "the reload-path clear warning is on stderr"
rmdir "$T/state/exit-guard.runs"
echo "== part 1: a runs file holding 0 is not a cleared count"
echo 0 > "$T/state/exit-guard.runs"
resets_before=$(grep -c 'cleared the blocked run count' "$T/state/exit-guard.log" || true)
answers '000 -'; out=$(run --act); echo "$out"
want "$out" '^unknown anon-exit: ' "unknown with a zero count"
[ "$(grep -c 'cleared the blocked run count' "$T/state/exit-guard.log" || true)" = "$resets_before" ] && echo "  pass: no reset logged for a zero count" || { echo "  FAIL: a zero count logged a reset"; fails=$((fails + 1)); }
echo 1 > "$T/state/exit-guard.runs"
echo "== part 1: Google answers again"
answers "$J"; out=$(run --act); rc=$?; echo "$out"
[ "$rc" = 0 ] && echo "  pass: a read-only ok run exits 0" || { echo "  FAIL: a read-only ok run exited $rc"; fails=$((fails + 1)); }
want "$out" '^ok anon-exit ' "ok again"
[ -e "$T/state/exit-guard.runs" ] && { echo "  FAIL: runs left"; fails=$((fails + 1)); } || echo "  pass: runs cleared"

echo "== part 1: a one-off block, then JSON on the same circuit"
answers "$H" "$J"; out=$(run --act); echo "$out"
want "$out" '^flake anon-exit: 403 text/html; charset=UTF-8, then 400 application/json; charset=UTF-8 on the same circuit; nothing done' "a one-off block is a flake"
want "$out" '^ok anon-exit ' "the flake ends ok"
echo "== part 1: an unknown run clears a corrupt count and logs the reset"
rm -f "$T/state/exit-guard.unknowns"
printf 'not-a-number\n' > "$T/state/exit-guard.runs"
: > "$T/state/exit-guard.log"
answers '000 -'; out=$(run --act)
want "$out" '^unknown anon-exit: ' "unknown with a corrupt count"
[ -e "$T/state/exit-guard.runs" ] && { echo "  FAIL: corrupt runs left after unknown"; fails=$((fails + 1)); } || echo "  pass: unknown cleared the corrupt runs"
want "$(cat "$T/state/exit-guard.log")" 'unknown \(000 -\), cleared the blocked run count' "the corrupt-count reset is logged"
printf -- '-0\n' > "$T/state/exit-guard.runs"
: > "$T/state/exit-guard.log"
answers '000 -'; out=$(run --act)
want "$out" '^unknown anon-exit: ' "unknown with a signed-zero count"
want "$(cat "$T/state/exit-guard.log")" 'unknown \(000 -\), cleared the blocked run count' "the signed-zero reset is logged like any corrupt count"
rm -f "$T/state/exit-guard.unknowns"
printf -- '-1\n' > "$T/state/exit-guard.runs"
: > "$T/state/exit-guard.log"
answers '000 -'; out=$(run --act)
want "$out" '^unknown anon-exit: ' "unknown with a negative count"
[ -e "$T/state/exit-guard.runs" ] && { echo "  FAIL: negative runs left after unknown"; fails=$((fails + 1)); } || echo "  pass: unknown cleared the negative runs"
want "$(cat "$T/state/exit-guard.log")" 'unknown \(000 -\), cleared the blocked run count' "the negative-count reset is logged"

echo "== part 1: no answer, unknown as the first run with no count kept"
rm -f "$T/state/exit-guard.unknowns"
rm -f "$T/state/exit-guard.runs"
answers '000 -'; out=$(run --act); echo "$out"
[ -e "$T/state/exit-guard.runs" ] && { echo "  FAIL: unknown first run left a count"; fails=$((fails + 1)); } || echo "  pass: unknown first run is a no-op"
want "$out" '^unknown anon-exit: 000 - from https://generativelanguage\.googleapis\.com/v1beta/models; not a Google block$' "no answer is unknown"
echo "== part 1: a JSON 403 (a key refused, not the exit)"
answers '403 application/json; charset=UTF-8'; out=$(run --act); echo "$out"
want "$out" '^ok anon-exit ' "JSON 403 is ok"
[ "$(count "$T/reloads")"  = 2 ] && echo "  pass: still two reloads" || { echo "  FAIL: reloads $(count "$T/reloads")"; fails=$((fails + 1)); }

echo "== part 1: the rate limit has passed, a reload that does not clear it"
echo 0 > "$T/state/exit-guard.reload.at"
answers "$H" "$H" '429 text/html'; out=$(run --act); echo "$out"
want "$out" "^blocked anon-exit: .* run 1; reloaded charter-anon, still 429 text/html$" "reload that does not clear"
[ "$(count "$T/reloads")"  = 3 ] && echo "  pass: third reload" || { echo "  FAIL: reloads $(count "$T/reloads")"; fails=$((fails + 1)); }
echo "== part 1: a reload that fails"
echo 0 > "$T/state/exit-guard.reload.at"
answers "$H" "$H"; out=$(RELOAD_CMD="$T/reload-fails" run --act); echo "$out"
want "$out" '^blocked anon-exit: .* run 2; reload failed: kill: no such process$' "failed reload said"
[ "$(cat "$T/state/exit-guard.reload.at")" = 0 ] && echo "  pass: a failed reload keeps no time" || { echo "  FAIL: reload time written"; fails=$((fails + 1)); }

echo "== part 1: without --act"
rm -rf "$T/state" "$T/alerts" "$T/reloads"
answers "$H" "$H"; out=$(run); echo "$out"
want "$out" "^blocked anon-exit: Google's error page \(403 text/html; charset=UTF-8\) through charter-anon; without --act nothing is done" "blocked, said only"
if [ -e "$T/reloads" ] || [ -e "$T/alerts" ] || [ -n "$(ls "$T/state" 2>/dev/null)" ]; then echo "  FAIL: changed something"; fails=$((fails + 1)); else echo "  pass: nothing changed"; fi

echo "== part 1: a blocked probe then an unknown confirm breaks the count, without claiming it before the clear"
echo 2 > "$T/state/exit-guard.runs"
answers "$H" '000 -'; out=$(run --act); echo "$out"
want "$out" '^flake anon-exit: .*treating it as unknown' "flake-unknown wording"
lacks "$out" 'nothing done' "flake-unknown does not claim nothing was done"
[ -e "$T/state/exit-guard.runs" ] && { echo "  FAIL: runs left after flake-unknown"; fails=$((fails + 1)); } || echo "  pass: flake-unknown cleared the runs"
echo "== part 1: a read-only flake-unknown claims no reset"
echo 2 > "$T/state/exit-guard.runs"
answers "$H" '000 -'; out=$(run); echo "$out"
want "$out" '^flake anon-exit: .*nothing done' "read-only flake-unknown wording"
lacks "$out" 'breaks the blocked count' "read-only flake-unknown claims no reset"
[ "$(cat "$T/state/exit-guard.runs")" = 2 ] && echo "  pass: read-only flake-unknown kept the runs" || { echo "  FAIL: read-only flake-unknown changed the runs"; fails=$((fails + 1)); }
echo "== part 1: a runs file holding 0 0 is corrupt, so unknown logs the reset"
printf '0 0\n' > "$T/state/exit-guard.runs"
resets_before=$(grep -c 'cleared the blocked run count' "$T/state/exit-guard.log" || true)
answers '000 -'; out=$(run --act); echo "$out"
[ "$(grep -c 'cleared the blocked run count' "$T/state/exit-guard.log" || true)" = "$((resets_before + 1))" ] && echo "  pass: 0 0 logged a reset" || { echo "  FAIL: 0 0 logged no reset"; fails=$((fails + 1)); }
echo "== part 1: a corrupt count first met by a blocked run is no count, not arithmetic"
date +%s > "$T/state/exit-guard.reload.at"
printf '1+2\n' > "$T/state/exit-guard.runs"
answers "$H" "$H"; out=$(run --act); echo "$out"
want "$out" '^blocked anon-exit: .* run 1;' "corrupt 1+2 starts again at run 1"
printf '08\n' > "$T/state/exit-guard.runs"
answers "$H" "$H"; out=$(run --act); echo "$out"
want "$out" '^blocked anon-exit: .* run 9;' "a leading-zero count is decimal, not octal"
printf '999999999999999999999999999999\n' > "$T/state/exit-guard.runs"
answers "$H" "$H"; out=$(run --act); echo "$out"
want "$out" '^blocked anon-exit: .* run 1000000 \(the kept count was capped' "a huge count is capped and the cap is said aloud, not restarted below the threshold"
echo "== part 1: an unknown streak alerts on its own"
rm -f "$T/state/exit-guard.runs" "$T/state/exit-guard.unknowns"
alerts_before=$(count "$T/alerts")
for n in 1 2; do answers '000 -'; out=$(run --act); echo "$out"; done
[ "$(count "$T/alerts")" = "$alerts_before" ] && echo "  pass: two unknowns send no alert" || { echo "  FAIL: unknown streak alerted early"; fails=$((fails + 1)); }
answers '000 -'; out=$(run --act); echo "$out"
want "$out" '^fail anon-exit exit-guard cannot reach Google: unknown .* in 3 runs in a row' "third unknown in a row says fail"
want "$(cat "$T/alerts")" '^anon-exit fail exit-guard cannot reach Google' "unknown streak fail told to charter-alert"
answers "$J"; out=$(run --act); echo "$out"
[ -e "$T/state/exit-guard.unknowns" ] && { echo "  FAIL: ok kept the unknown streak"; fails=$((fails + 1)); } || echo "  pass: ok cleared the unknown streak"
echo "== part 1: clearing never truncates through a symlinked runs file"
printf 'keep\n' > "$T/keep-target"
rm -f "$T/state/exit-guard.runs"; ln -s "$T/keep-target" "$T/state/exit-guard.runs"
chmod 555 "$T/state"
answers '000 -'; out=$(run --act 2>"$T/stderr"); rc=$?; echo "$out"
chmod 755 "$T/state"
[ "$(cat "$T/keep-target")" = keep ] && echo "  pass: the symlink target was not truncated" || { echo "  FAIL: clear truncated through the symlink"; fails=$((fails + 1)); }
if [ "$(id -u)" != 0 ]; then
  [ "$rc" != 0 ] && echo "  pass: the symlinked clear exits non-zero" || { echo "  FAIL: the symlinked clear exited 0"; fails=$((fails + 1)); }
  want "$(cat "$T/stderr")" 'could not clear .*exit-guard\.runs' "the symlinked clear warning is on stderr"
fi
rm -f "$T/state/exit-guard.runs"
echo "== part 1: a runs file holding -0 is corrupt, so unknown logs the reset"
printf -- '-0\n' > "$T/state/exit-guard.runs"
resets_before=$(grep -c 'cleared the blocked run count' "$T/state/exit-guard.log" || true)
answers '000 -'; out=$(run --act); echo "$out"
[ "$(grep -c 'cleared the blocked run count' "$T/state/exit-guard.log" || true)" = "$((resets_before + 1))" ] && echo "  pass: -0 logged a reset" || { echo "  FAIL: -0 logged no reset"; fails=$((fails + 1)); }
echo "== part 1: unknown while a fail alert stands, then three blocked runs alert again"
rm -f "$T/state/exit-guard.unknowns"
date +%s > "$T/state/exit-guard.reload.at"
echo 3 > "$T/state/exit-guard.runs"
alerts_before=$(count "$T/alerts")
answers '000 -'; out=$(run --act); echo "$out"
[ "$(count "$T/alerts")" = "$alerts_before" ] && echo "  pass: unknown sent nothing while the alert stands" || { echo "  FAIL: unknown sent an alert"; fails=$((fails + 1)); }
answers "$H" "$H"; out=$(run --act); echo "$out"
answers "$H" "$H"; out=$(run --act); echo "$out"
[ "$(count "$T/alerts")" = "$alerts_before" ] && echo "  pass: two blocked runs after unknown sent no alert" || { echo "  FAIL: alerted before the third blocked run"; fails=$((fails + 1)); }
answers "$H" "$H"; out=$(run --act); echo "$out"
want "$out" '^blocked anon-exit: .* run 3;' "the third blocked run after unknown"
[ "$(count "$T/alerts")" = "$((alerts_before + 1))" ] && echo "  pass: the third blocked run alerts again (dedupe is charter-alert's)" || { echo "  FAIL: no re-alert on the third blocked run"; fails=$((fails + 1)); }
echo "== part 2: the real probe (curl) against a local stand-in for Google"
cat > "$T/fake_google.py" <<'PY'
import sys, http.server
state = {"n": 0}
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        state["n"] += 1
        if state["n"] == 1:
            body, code, ctype = b"<html><title>Error 403 (Forbidden)!!1</title></html>", 403, "text/html; charset=UTF-8"
        else:
            body, code, ctype = b'{"error":{"code":400,"message":"API key not valid."}}', 400, "application/json; charset=UTF-8"
        self.send_response(code); self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass
s = http.server.HTTPServer(("127.0.0.1", 0), H)
print(s.server_port, flush=True)
s.serve_forever()
PY
python3 -I "$T/fake_google.py" > "$T/port" & srv=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$T/port" ] && break; sleep 0.2; done
port=$(cat "$T/port")
out=$(CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$T/state2" CHARTER_ALERT="$T/alert" EXIT_GUARD_SOCKS='' \
  EXIT_GUARD_URL="http://127.0.0.1:$port/v1beta/models" EXIT_GUARD_CONFIRM_SECONDS=0 bash "$guard"); echo "$out"
want "$out" '^flake anon-exit: 403 text/html; charset=UTF-8, then 400 application/json; charset=UTF-8 on the same circuit' "curl reads the HTML 403, then the JSON 400"
want "$out" '^ok anon-exit ' "and ends ok"

echo "== part 3: the real reload refuses a pid that is not anon"
sleep 60 & victim=$!
echo "$victim" > "$T/anon.pid"
out=$(CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$T/state3" CHARTER_ALERT="$T/alert" EXIT_GUARD_PROBE="$T/probe" \
  EXIT_GUARD_PIDFILE="$T/anon.pid" EXIT_GUARD_CONFIRM_SECONDS=0 EXIT_GUARD_SETTLE_SECONDS=0 \
  bash -c 'printf "%s\n%s\n" "403 text/html" "403 text/html" > '"$T"'/answers; bash '"$guard"' --act'); echo "$out"
want "$out" "^blocked anon-exit: .* run 1; reload failed: pid $victim from $T/anon\.pid is .*, not anon$" "refused a pid that is not anon"
if kill -0 "$victim" 2>/dev/null; then echo "  pass: the process was not signalled"; { kill "$victim"; wait "$victim"; } 2>/dev/null; else echo "  FAIL: the process is gone"; fails=$((fails + 1)); fi

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED: $fails"; exit 1; fi
