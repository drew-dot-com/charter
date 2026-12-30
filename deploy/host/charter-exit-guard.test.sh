#!/bin/bash
# A check of charter-exit-guard.sh on fakes: no anon, no Google, no alerts sent, nothing
# signalled. Needs bash, curl and python3; runs on Linux or macOS, beside charter-exit-guard.sh:
#   bash charter-exit-guard.test.sh
# Part 1 fakes the probe (EXIT_GUARD_PROBE, answers taken in order from a list), the reload
# (EXIT_GUARD_RELOAD) and charter-alert.sh, and walks: ok, a block a reload clears, blocks held
# by the rate limit until the third run alerts, an unknown run breaking the count (logged),
# alternating blocked/unknown never alerting, unknowns in a row sending no alert of their own,
# a clear that fails warning on stderr without alerting, recovery,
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
want "$(cat "$T/state/exit-guard.log")" 'unknown \(000 -\), cleared the blocked run count \(was 1\)' "the unknown reset is logged with the count it cleared"
echo "== part 1: a clear that fails warns on stderr, keeping the verdict line on stdout"
rm -f "$T/state/exit-guard.runs"; mkdir "$T/state/exit-guard.runs"
alerts_before=$(count "$T/alerts")
answers '000 -'; out=$(run --act 2>"$T/stderr"); rc=$?; echo "$out"
[ "$rc" != 0 ] && echo "  pass: a failed clear on unknown exits non-zero" || { echo "  FAIL: a failed clear on unknown exited 0"; fails=$((fails + 1)); }
want "$out" '^unknown anon-exit: 000 - from ' "the verdict is still the stdout line"
lacks "$out" 'could not clear' "the clear warning is not on stdout"
want "$(cat "$T/stderr")" 'could not clear .*exit-guard\.runs; the blocked count may survive' "the clear warning is on stderr"
want "$(cat "$T/state/exit-guard.log")" 'could not clear .*exit-guard\.runs; the blocked count may survive' "the clear failure is also in exit-guard.log"
[ "$(count "$T/alerts")" = "$alerts_before" ] && echo "  pass: a failed clear on unknown sends no alert" || { echo "  FAIL: a failed clear on unknown sent an alert"; fails=$((fails + 1)); }
rmdir "$T/state/exit-guard.runs"
echo "== part 1: a reset that cannot be logged still clears, warns on stderr, exits 0"
echo 1 > "$T/state/exit-guard.runs"
mv "$T/state/exit-guard.log" "$T/exit-guard.log.bak"; mkdir "$T/state/exit-guard.log"
alerts_before=$(count "$T/alerts")
answers '000 -'; out=$(run --act 2>"$T/stderr"); rc=$?; echo "$out"
[ "$rc" = 0 ] && echo "  pass: an unloggable reset exits 0, the count was cleared" || { echo "  FAIL: an unloggable reset exited $rc"; fails=$((fails + 1)); }
want "$out" '^unknown anon-exit: 000 - from ' "the verdict is still the stdout line"
want "$(cat "$T/stderr")" 'could not be logged' "the missing reset line is warned on stderr"
[ -e "$T/state/exit-guard.runs" ] && { echo "  FAIL: runs left after unloggable reset"; fails=$((fails + 1)); } || echo "  pass: the count was cleared even though the reset could not be logged"
[ "$(count "$T/alerts")" = "$alerts_before" ] && echo "  pass: an unloggable reset sends no alert" || { echo "  FAIL: an unloggable reset sent an alert"; fails=$((fails + 1)); }
rmdir "$T/state/exit-guard.log"; mv "$T/exit-guard.log.bak" "$T/state/exit-guard.log"
echo "== part 1: an unreadable runs file is cleared with the reset logged"
echo 2 > "$T/state/exit-guard.runs"; chmod 000 "$T/state/exit-guard.runs"
resets_before=$(grep -c 'cleared .*blocked run count' "$T/state/exit-guard.log" || true)
answers '000 -'; out=$(run --act); echo "$out"
want "$out" '^unknown anon-exit: ' "unknown with an unreadable count"
[ -e "$T/state/exit-guard.runs" ] && { echo "  FAIL: unreadable runs left after unknown"; fails=$((fails + 1)); } || echo "  pass: unknown cleared the unreadable runs"
[ "$(grep -c 'cleared .*blocked run count' "$T/state/exit-guard.log" || true)" = "$((resets_before + 1))" ] && echo "  pass: clearing an unreadable count logs the reset" || { echo "  FAIL: clearing an unreadable count logged no reset"; fails=$((fails + 1)); }
want "$(cat "$T/state/exit-guard.log")" 'cleared an unreadable blocked run count file' "the unreadable reset names its cause"
echo "== part 1: a runs file holding 0 is not a cleared count"
echo 0 > "$T/state/exit-guard.runs"
resets_before=$(grep -c 'cleared .*blocked run count' "$T/state/exit-guard.log" || true)
answers '000 -'; out=$(run --act); echo "$out"
want "$out" '^unknown anon-exit: ' "unknown with a zero count"
[ "$(grep -c 'cleared .*blocked run count' "$T/state/exit-guard.log" || true)" = "$resets_before" ] && echo "  pass: no reset logged for a zero count" || { echo "  FAIL: a zero count logged a reset"; fails=$((fails + 1)); }
echo "== part 1: a corrupt runs file is cleared with the reset logged"
for junk in garbage 00 000 01; do
  echo "$junk" > "$T/state/exit-guard.runs"
  resets_before=$(grep -c 'cleared .*blocked run count' "$T/state/exit-guard.log" || true)
  answers '000 -'; out=$(run --act); echo "$out"
  want "$out" '^unknown anon-exit: ' "unknown with a corrupt count ($junk)"
  [ -e "$T/state/exit-guard.runs" ] && { echo "  FAIL: corrupt runs ($junk) left after unknown"; fails=$((fails + 1)); } || echo "  pass: unknown cleared the corrupt runs ($junk)"
  [ "$(grep -c 'cleared .*blocked run count' "$T/state/exit-guard.log" || true)" = "$((resets_before + 1))" ] && echo "  pass: clearing a corrupt count ($junk) logs the reset" || { echo "  FAIL: clearing a corrupt count ($junk) logged no reset"; fails=$((fails + 1)); }
  want "$(tail -n 1 "$T/state/exit-guard.log")" "cleared a corrupt blocked run count file \((junk|leading zero|empty)\)" "the corrupt reset names its cause ($junk)"
done
printf '0\nforged log line\n' > "$T/state/exit-guard.runs"
resets_before=$(grep -c 'cleared .*blocked run count' "$T/state/exit-guard.log" || true)
answers '000 -'; out=$(run --act); echo "$out"
want "$out" '^unknown anon-exit: ' "unknown with a forged count file"
[ "$(grep -c 'cleared .*blocked run count' "$T/state/exit-guard.log" || true)" = "$((resets_before + 1))" ] && echo "  pass: clearing a forged count logs one reset" || { echo "  FAIL: clearing a forged count logged no single reset"; fails=$((fails + 1)); }
want "$(tail -n 1 "$T/state/exit-guard.log")" 'cleared a corrupt blocked run count file \(junk\)' "the forged count is named junk, not echoed"
lacks "$(cat "$T/state/exit-guard.log")" 'forged log line' "the count file content never reaches the log"
echo "== part 1: an implausibly long count is corrupt and never echoed"
printf '1111111111111111111111111111111111111111\n' > "$T/state/exit-guard.runs"
resets_before=$(grep -c 'cleared .*blocked run count' "$T/state/exit-guard.log" || true)
answers '000 -'; out=$(run --act); echo "$out"
want "$out" '^unknown anon-exit: ' "unknown with an implausibly long count"
[ -e "$T/state/exit-guard.runs" ] && { echo "  FAIL: long-count runs left after unknown"; fails=$((fails + 1)); } || echo "  pass: unknown cleared the long-count runs"
want "$(tail -n 1 "$T/state/exit-guard.log")" 'cleared a corrupt blocked run count file \(implausibly long\)' "the long count is named corrupt, not echoed"
lacks "$(cat "$T/state/exit-guard.log")" '1111111111' "the long count never reaches the log"
echo "== part 1: a FIFO runs file does not hang the unknown run"
mkfifo "$T/state/exit-guard.runs"
answers '000 -'; out=$(run --act); echo "$out"
want "$out" '^unknown anon-exit: ' "unknown with a FIFO count file"
[ -e "$T/state/exit-guard.runs" ] && { echo "  FAIL: FIFO runs left after unknown"; fails=$((fails + 1)); } || echo "  pass: unknown cleared the FIFO runs"
want "$(tail -n 1 "$T/state/exit-guard.log")" 'cleared a corrupt blocked run count file \(not a regular file\)' "the FIFO count is named corrupt"
echo "== part 1: a blocked run restarts the streak from a corrupt count file"
for junk in 08 garbage 1111111111111111111111; do
  echo "$junk" > "$T/state/exit-guard.runs"
  alerts_before=$(count "$T/alerts")
  answers "$H" "$H"; out=$(run --act 2>"$T/stderr"); rc=$?; echo "$out"
  [ "$rc" = 0 ] && echo "  pass: blocked with a corrupt count ($junk) exits 0" || { echo "  FAIL: blocked with a corrupt count ($junk) exited $rc"; fails=$((fails + 1)); }
  want "$out" '^blocked anon-exit: .* run 1;' "blocked with a corrupt count ($junk) restarts at run 1"
  [ "$(cat "$T/state/exit-guard.runs")" = 1 ] && echo "  pass: the corrupt count ($junk) is replaced by run 1" || { echo "  FAIL: corrupt count ($junk) not replaced"; fails=$((fails + 1)); }
  want "$(tail -n 2 "$T/state/exit-guard.log")" 'corrupt blocked run count file' "the corrupt count ($junk) is named in the log"
  [ "$(count "$T/alerts")" = "$alerts_before" ] && echo "  pass: blocked with a corrupt count ($junk) sends no alert" || { echo "  FAIL: blocked with a corrupt count ($junk) alerted"; fails=$((fails + 1)); }
done
rm -f "$T/state/exit-guard.runs"; mkfifo "$T/state/exit-guard.runs"
answers "$H" "$H"; out=$(run --act); echo "$out"
want "$out" '^blocked anon-exit: .* run 1;' "blocked with a FIFO count file does not hang and restarts at run 1"
[ "$(cat "$T/state/exit-guard.runs")" = 1 ] && echo "  pass: the FIFO count is replaced by run 1" || { echo "  FAIL: FIFO count not replaced"; fails=$((fails + 1)); }
echo "== part 1: a blocked run replaces an unreadable count file instead of repeating run 1"
echo 2 > "$T/state/exit-guard.runs"; chmod 000 "$T/state/exit-guard.runs"
answers "$H" "$H"; out=$(run --act 2>"$T/stderr"); rc=$?; echo "$out"
[ "$rc" = 0 ] && echo "  pass: blocked with an unreadable count exits 0" || { echo "  FAIL: blocked with an unreadable count exited $rc"; fails=$((fails + 1)); }
want "$out" '^blocked anon-exit: .* run 1;' "blocked with an unreadable count restarts at run 1"
[ "$(cat "$T/state/exit-guard.runs" 2>/dev/null)" = 1 ] && echo "  pass: the unreadable count is replaced by a readable run 1" || { echo "  FAIL: unreadable count not replaced by a readable run 1"; fails=$((fails + 1)); }
answers "$H" "$H"; out=$(run --act); echo "$out"
want "$out" '^blocked anon-exit: .* run 2;' "the next block is run 2, so the streak can reach the alert"
echo 1 > "$T/state/exit-guard.runs"
echo "== part 1: a dangling symlink runs file is corrupt, never written through"
rm -f "$T/state/exit-guard.runs"; ln -s "$T/elsewhere-count" "$T/state/exit-guard.runs"
answers "$H" "$H"; out=$(run --act); echo "$out"
want "$out" '^blocked anon-exit: .* run 1;' "blocked with a dangling symlink count restarts at run 1"
[ -e "$T/elsewhere-count" ] && { echo "  FAIL: the symlink target was created"; fails=$((fails + 1)); } || echo "  pass: the symlink target was not created"
[ ! -L "$T/state/exit-guard.runs" ] && [ "$(cat "$T/state/exit-guard.runs")" = 1 ] && echo "  pass: the symlink count is replaced by a plain run 1 file" || { echo "  FAIL: symlink count not replaced"; fails=$((fails + 1)); }
rm -f "$T/state/exit-guard.runs"; ln -s "$T/elsewhere-count" "$T/state/exit-guard.runs"
answers '000 -'; out=$(run --act); echo "$out"
want "$out" '^unknown anon-exit: ' "unknown with a dangling symlink count"
[ -L "$T/state/exit-guard.runs" ] || [ -e "$T/state/exit-guard.runs" ] && { echo "  FAIL: dangling symlink runs left after unknown"; fails=$((fails + 1)); } || echo "  pass: unknown cleared the dangling symlink runs"
want "$(tail -n 1 "$T/state/exit-guard.log")" 'cleared a corrupt blocked run count file \(not a regular file\)' "the dangling symlink count is named corrupt"
echo 1 > "$T/state/exit-guard.runs"
echo "== part 1: Google answers again"
answers "$J"; out=$(run --act); rc=$?; echo "$out"
[ "$rc" = 0 ] && echo "  pass: an ok run exits 0" || { echo "  FAIL: an ok run exited $rc"; fails=$((fails + 1)); }
want "$out" '^ok anon-exit ' "ok again"
[ -e "$T/state/exit-guard.runs" ] && { echo "  FAIL: runs left"; fails=$((fails + 1)); } || echo "  pass: runs cleared"
echo "== part 1: an ok run whose clear fails warns and exits non-zero, sending no recovery"
mkdir "$T/state/exit-guard.runs"
alerts_before=$(count "$T/alerts")
answers "$J"; out=$(run --act 2>"$T/stderr"); rc=$?; echo "$out"
[ "$rc" != 0 ] && echo "  pass: a failed clear on ok exits non-zero" || { echo "  FAIL: a failed clear on ok exited 0"; fails=$((fails + 1)); }
lacks "$out" '^ok anon-exit ' "a failed clear on ok sends no recovery line"
want "$(cat "$T/stderr")" 'could not clear .*exit-guard\.runs; the blocked count may survive' "the ok clear warning is on stderr"
[ "$(count "$T/alerts")" = "$alerts_before" ] && echo "  pass: a failed clear on ok sends no alert" || { echo "  FAIL: a failed clear on ok sent an alert"; fails=$((fails + 1)); }
rmdir "$T/state/exit-guard.runs"

echo "== part 1: a one-off block, then JSON on the same circuit"
answers "$H" "$J"; out=$(run --act); echo "$out"
want "$out" '^flake anon-exit: 403 text/html; charset=UTF-8, then 400 application/json; charset=UTF-8 on the same circuit; treating it as ok' "a one-off block is a flake, treated as ok"
lacks "$out" 'nothing done' "flake-ok does not claim nothing was done"
want "$out" '^ok anon-exit ' "the flake ends ok"
echo "== part 1: no answer, unknown as the first run with no count kept"
rm -f "$T/state/exit-guard.runs"
resets_before=$(grep -c 'cleared .*blocked run count' "$T/state/exit-guard.log" || true)
answers '000 -'; out=$(run --act); echo "$out"
[ "$(grep -c 'cleared .*blocked run count' "$T/state/exit-guard.log" || true)" = "$resets_before" ] && echo "  pass: no reset logged for an absent count" || { echo "  FAIL: an absent count logged a reset"; fails=$((fails + 1)); }
[ -e "$T/state/exit-guard.runs" ] && { echo "  FAIL: unknown first run left a count"; fails=$((fails + 1)); } || echo "  pass: unknown first run is a no-op"
want "$out" '^unknown anon-exit: 000 - from https://generativelanguage\.googleapis\.com/v1beta/models; not a Google block$' "no answer is unknown"
echo "== part 1: a JSON 403 (a key refused, not the exit)"
answers '403 application/json; charset=UTF-8'; out=$(run --act); echo "$out"
want "$out" '^ok anon-exit ' "JSON 403 is ok"
[ "$(count "$T/reloads")" = 1 ] && echo "  pass: still one reload" || { echo "  FAIL: reloads $(count "$T/reloads")"; fails=$((fails + 1)); }

echo "== part 1: the rate limit has passed, a reload that does not clear it"
echo 0 > "$T/state/exit-guard.reload.at"
answers "$H" "$H" '429 text/html'; out=$(run --act); echo "$out"
want "$out" "^blocked anon-exit: .* run 1; reloaded charter-anon, still 429 text/html$" "reload that does not clear"
[ "$(count "$T/reloads")" = 2 ] && echo "  pass: second reload" || { echo "  FAIL: reloads $(count "$T/reloads")"; fails=$((fails + 1)); }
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
echo "== part 1: unknowns in a row send no alert of their own"
alerts_before=$(count "$T/alerts")
for n in 1 2 3; do
  answers '000 -'; out=$(run --act); echo "$out"
  want "$out" '^unknown anon-exit: ' "unknown in a row $n"
done
[ "$(count "$T/alerts")" = "$alerts_before" ] && echo "  pass: three unknowns in a row sent no alert" || { echo "  FAIL: unknowns in a row sent an alert"; fails=$((fails + 1)); }
[ -e "$T/state/exit-guard.unknowns" ] && { echo "  FAIL: an unknowns file was kept"; fails=$((fails + 1)); } || echo "  pass: no unknowns file is kept"
[ -e "$T/state/exit-guard.runs" ] && { echo "  FAIL: runs left after unknowns"; fails=$((fails + 1)); } || echo "  pass: unknowns left no blocked count"
echo "== part 1: unknown while a fail alert stands, then three blocked runs alert again"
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
echo "== part 1: unknown after a successful reload breaks the streak"
for after in '000 -' '502 TeXt/HtMl' '429 TeXt/HtMl'; do
  echo 2 > "$T/state/exit-guard.runs"
  echo 0 > "$T/state/exit-guard.reload.at"
  alerts_before=$(count "$T/alerts")
  answers "$H" "$H" "$after"; out=$(run --act); echo "$out"
  alert_delta=$(( $(count "$T/alerts") - alerts_before ))
  case "$after" in
    429*) want "$(cat "$T/state/exit-guard.runs")/$alert_delta" '^3/1$' "confirmed 429 after reload still alerts on run 3" ;;
    *) [ ! -e "$T/state/exit-guard.runs" ] && [ "$alert_delta" = 0 ] && echo "  pass: $after after reload breaks the streak" || { echo "  FAIL: $after after reload kept count=$(cat "$T/state/exit-guard.runs" 2>/dev/null), alerts added=$alert_delta"; fails=$((fails + 1)); } ;;
  esac
done
echo "== part 1: a failed clear after a reload-unknown warns and exits non-zero"
rm -f "$T/state/exit-guard.runs"; mkdir "$T/state/exit-guard.runs"
echo 0 > "$T/state/exit-guard.reload.at"
alerts_before=$(count "$T/alerts")
cleared_before=$(grep -c 'then unknown .* cleared the blocked run count' "$T/state/exit-guard.log" || true)
answers "$H" "$H" '000 -'; out=$(run --act 2>"$T/stderr"); rc=$?; echo "$out"
[ "$rc" != 0 ] && echo "  pass: a failed clear after reload-unknown exits non-zero" || { echo "  FAIL: a failed clear after reload-unknown exited 0"; fails=$((fails + 1)); }
want "$out" '^unknown anon-exit: 000 - after a reload; not a Google block$' "the reload-unknown verdict is still the stdout line"
want "$(cat "$T/stderr")" 'could not clear .*exit-guard\.runs; the blocked count may survive' "the reload-unknown clear warning is on stderr"
want "$(cat "$T/state/exit-guard.log")" 'could not clear .*exit-guard\.runs; the blocked count may survive' "the reload-unknown clear failure is in exit-guard.log"
[ "$(grep -c 'then unknown .* cleared the blocked run count' "$T/state/exit-guard.log" || true)" = "$cleared_before" ] && echo "  pass: no false cleared line after reload-unknown" || { echo "  FAIL: a false cleared line was logged after reload-unknown"; fails=$((fails + 1)); }
[ "$(count "$T/alerts")" = "$alerts_before" ] && echo "  pass: a failed clear after reload-unknown sends no alert" || { echo "  FAIL: a failed clear after reload-unknown sent an alert"; fails=$((fails + 1)); }
rmdir "$T/state/exit-guard.runs"
echo "== part 1: an unloggable reset after reload-unknown warns and exits 0"
echo 2 > "$T/state/exit-guard.runs"; echo 0 > "$T/state/exit-guard.reload.at"
mv "$T/state/exit-guard.log" "$T/exit-guard.log.bak"; mkdir "$T/state/exit-guard.log"
answers "$H" "$H" '000 -'; out=$(run --act 2>"$T/stderr"); rc=$?; echo "$out"
[ "$rc" = 0 ] && echo "  pass: an unloggable reset after reload-unknown exits 0" || { echo "  FAIL: an unloggable reset after reload-unknown exited $rc"; fails=$((fails + 1)); }
want "$(cat "$T/stderr")" 'could not be logged' "the missing reload-unknown reset line is warned on stderr"
[ ! -e "$T/state/exit-guard.runs" ] && echo "  pass: the count was cleared even though the reload-unknown reset could not be logged" || { echo "  FAIL: runs left after unloggable reload-unknown reset"; fails=$((fails + 1)); }
rmdir "$T/state/exit-guard.log"; mv "$T/exit-guard.log.bak" "$T/state/exit-guard.log"
echo "== part 1: a post-reload unknown records the prior count"
rm -f "$T/state/exit-guard.runs"; echo 0 > "$T/state/exit-guard.reload.at"
answers "$H" "$H" "$H"; run --act >/dev/null
answers "$H" "$H"; run --act >/dev/null
want "$(cat "$T/state/exit-guard.runs")" '^2$' "two confirmed blocked runs stored count 2"
echo "$(( $(date +%s) - 1800 ))" > "$T/state/exit-guard.reload.at"
answers "$H" "$H" '000 -'; out=$(run --act); echo "$out"
[ ! -e "$T/state/exit-guard.runs" ] && echo "  pass: post-reload unknown removed count 2" || { echo "  FAIL: post-reload unknown did not clear count"; fails=$((fails + 1)); }
want "$(tail -n 1 "$T/state/exit-guard.log")" 'cleared the blocked run count \(was 2\)' "post-reload unknown logs the stored count it cleared, not the unpersisted current run"
echo "== part 1: a post-reload unknown with no stored count does not claim it cleared one"
rm -f "$T/state/exit-guard.runs"; echo 0 > "$T/state/exit-guard.reload.at"
answers "$H" "$H" '000 -'; out=$(run --act); echo "$out"
want "$(tail -n 1 "$T/state/exit-guard.log")" 'then unknown \(000 -\), no blocked run count to clear$' "post-reload unknown with prev 0 logs no count to clear"
lacks "$(tail -n 1 "$T/state/exit-guard.log")" 'cleared the blocked run count \(was 0\)' "and does not claim it cleared a count of 0"
echo "== part 1: a failed clear after a reload-ok warns and exits non-zero"
rm -f "$T/state/exit-guard.runs"; mkdir "$T/state/exit-guard.runs"
echo 0 > "$T/state/exit-guard.reload.at"
alerts_before=$(count "$T/alerts")
clearfail_before=$(grep -c 'could not clear .*exit-guard\.runs' "$T/state/exit-guard.log" || true)
answers "$H" "$H" "$J"; out=$(run --act 2>"$T/stderr"); rc=$?; echo "$out"
[ "$rc" != 0 ] && echo "  pass: a failed clear after reload-ok exits non-zero" || { echo "  FAIL: a failed clear after reload-ok exited 0"; fails=$((fails + 1)); }
want "$out" '^reloaded anon-exit: blocked .* now 400 application/json' "the reload-ok verdict is still the stdout line"
want "$(cat "$T/stderr")" 'could not clear .*exit-guard\.runs; the blocked count may survive' "the reload-ok clear warning is on stderr"
[ "$(grep -c 'could not clear .*exit-guard\.runs' "$T/state/exit-guard.log" || true)" = "$((clearfail_before + 1))" ] && echo "  pass: the reload-ok clear failure is in exit-guard.log" || { echo "  FAIL: the reload-ok clear failure is not in exit-guard.log"; fails=$((fails + 1)); }
[ "$(count "$T/alerts")" = "$alerts_before" ] && echo "  pass: a failed clear after reload-ok sends no alert" || { echo "  FAIL: a failed clear after reload-ok sent an alert"; fails=$((fails + 1)); }
rmdir "$T/state/exit-guard.runs"
echo "== part 1: a corrupt reload stamp counts as no reload yet"
for junk in 08 junk 9999999999; do
  echo "$junk" > "$T/state/exit-guard.reload.at"
  answers "$H" "$H" "$J"; out=$(run --act); echo "$out"
  want "$out" '^reloaded anon-exit: blocked .* now 400 application/json' "a corrupt reload stamp ($junk) does not hold the reload"
  case "$(cat "$T/state/exit-guard.reload.at")" in ''|*[!0-9]*|0?*) echo "  FAIL: reload stamp ($junk) not replaced by an epoch"; fails=$((fails + 1)) ;; *) echo "  pass: reload stamp ($junk) replaced by an epoch" ;; esac
done
rm -f "$T/state/exit-guard.reload.at"; mkfifo "$T/state/exit-guard.reload.at"
answers "$H" "$H" "$J"; out=$(run --act); echo "$out"
want "$out" '^reloaded anon-exit: blocked .* now 400 application/json' "a FIFO reload stamp does not hang or hold the reload"
[ -f "$T/state/exit-guard.reload.at" ] && echo "  pass: the FIFO reload stamp is replaced by a regular file" || { echo "  FAIL: reload stamp is not a regular file after the FIFO case"; fails=$((fails + 1)); }
echo junk > "$T/state/exit-guard.reload.at"; chmod 000 "$T/state/exit-guard.reload.at"
answers "$H" "$H" "$J"; out=$(run --act); echo "$out"
want "$out" '^reloaded anon-exit: blocked .* now 400 application/json' "an unreadable reload stamp does not hold the reload"
case "$(cat "$T/state/exit-guard.reload.at" 2>/dev/null)" in ''|*[!0-9]*|0?*) echo "  FAIL: unreadable reload stamp not replaced by an epoch"; fails=$((fails + 1)) ;; *) echo "  pass: unreadable reload stamp replaced by an epoch" ;; esac
answers "$H" "$H"; out=$(run --act); echo "$out"
want "$out" "^blocked anon-exit: Google's error page .* run 1; last reload 0 min ago" "the replaced stamp holds the next reload (throttle restored)"
echo "== part 1: overlapping --act runs serialise on the state lock"
if command -v flock >/dev/null 2>&1; then
  echo 2 > "$T/state/exit-guard.runs"
  flock "$T/state/exit-guard.lock" sleep 2 & holder=$!
  sleep 0.3
  answers "000 -"; run --act > "$T/locked.out" 2>&1 & waiter=$!
  sleep 1
  [ "$(cat "$T/state/exit-guard.runs")" = 2 ] && echo "  pass: a locked-out --act run has not cleared the count yet" || { echo "  FAIL: count cleared while the lock was held"; fails=$((fails + 1)); }
  wait "$holder"; wait "$waiter"; out=$(cat "$T/locked.out"); echo "$out"
  want "$out" '^unknown anon-exit: 000 -' "the waiting run proceeds once the lock frees"
  [ ! -e "$T/state/exit-guard.runs" ] && echo "  pass: and then clears the count" || { echo "  FAIL: count not cleared after the lock freed"; fails=$((fails + 1)); }
else
  echo "  pass: flock absent, lock case skipped"
fi
echo "== part 1: a FIFO or symlink lock file is removed, never opened"
if command -v flock >/dev/null 2>&1; then
  rm -f "$T/state/exit-guard.lock"; mkfifo "$T/state/exit-guard.lock"
  answers "000 -"; out=$(run --act); echo "$out"
  want "$out" '^unknown anon-exit: 000 -' "a FIFO lock file does not hang the run"
  [ -f "$T/state/exit-guard.lock" ] && [ ! -L "$T/state/exit-guard.lock" ] && echo "  pass: the FIFO lock is replaced by a regular file" || { echo "  FAIL: lock is not a regular file after the FIFO case"; fails=$((fails + 1)); }
  echo keep > "$T/lock-target"; rm -f "$T/state/exit-guard.lock"; ln -s "$T/lock-target" "$T/state/exit-guard.lock"
  answers "000 -"; out=$(run --act); echo "$out"
  want "$out" '^unknown anon-exit: 000 -' "a symlink lock file is not followed"
  [ "$(cat "$T/lock-target")" = keep ] && [ -f "$T/state/exit-guard.lock" ] && [ ! -L "$T/state/exit-guard.lock" ] && echo "  pass: the symlink target is untouched and the lock is a regular file" || { echo "  FAIL: symlink lock target touched or lock not regular"; fails=$((fails + 1)); }
  echo "== part 1: the lock wait is bounded"
  echo 2 > "$T/state/exit-guard.runs"
  flock "$T/state/exit-guard.lock" sleep 3 & holder=$!
  sleep 0.3
  answers "000 -"
  out=$(CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$T/state" CHARTER_ALERT="$T/alert" EXIT_GUARD_PROBE="$T/probe" EXIT_GUARD_LOCK_WAIT_SECONDS=1 bash "$guard" --act 2>"$T/stderr"); rc=$?; echo "$out"
  [ "$rc" != 0 ] && echo "  pass: a lock held past the wait exits non-zero" || { echo "  FAIL: lock timeout exited 0"; fails=$((fails + 1)); }
  want "$(cat "$T/stderr")" 'could not take .*exit-guard\.lock within 1s' "the lock timeout warns on stderr"
  [ "$(cat "$T/state/exit-guard.runs")" = 2 ] && echo "  pass: the timed-out run changed no state" || { echo "  FAIL: timed-out run touched the count"; fails=$((fails + 1)); }
  wait "$holder"
  echo "== part 1: children do not inherit the lock fd"
  printf '#!/bin/sh\nsleep 3 & echo $! > %s/bg.pid\necho "400 application/json"\n' "$T" > "$T/probe-bg"; chmod +x "$T/probe-bg"
  out=$(CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$T/state" CHARTER_ALERT="$T/alert" EXIT_GUARD_PROBE="$T/probe-bg" bash "$guard" --act); echo "$out"
  want "$out" '^ok anon-exit ' "the backgrounding probe run completes"
  if flock -n "$T/state/exit-guard.lock" true; then echo "  pass: a backgrounded probe child does not hold the lock"; else echo "  FAIL: backgrounded probe child holds the lock"; fails=$((fails + 1)); fi
  kill "$(cat "$T/bg.pid")" 2>/dev/null
else
  echo "  pass: flock absent, lock guard cases skipped"
fi
echo "== part 1: a non-regular reload stamp that cannot be removed warns"
rm -f "$T/state/exit-guard.reload.at"; mkdir "$T/state/exit-guard.reload.at"
answers "$H" "$H"; out=$(run --act 2>"$T/stderr"); echo "$out"
want "$out" "^blocked anon-exit: Google's error page .* last reload 0 min ago" "the unremovable stamp still holds the reload"
want "$(cat "$T/stderr")" 'could not remove the non-regular .*exit-guard\.reload\.at; reloads stay held' "the held reload warns on stderr"
want "$(cat "$T/state/exit-guard.log")" 'could not remove the non-regular exit-guard\.reload\.at; reloads stay held' "the held reload is in exit-guard.log"
rmdir "$T/state/exit-guard.reload.at"; echo 0 > "$T/state/exit-guard.reload.at"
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
