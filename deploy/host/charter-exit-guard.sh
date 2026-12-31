#!/bin/bash
# charter-exit-guard: is Google refusing charter-anon's exit, and if so, a new circuit.
#
#   charter-exit-guard.sh [--act]
#
# Runs on the host as the host user (hel1: charter), beside charter-anon. Each run asks
# https://generativelanguage.googleapis.com/v1beta/models with a bogus x-goog-api-key through
# charter-anon's loopback SOCKS port (127.0.0.1:9152), the way a home's Gemini call goes out:
#
#   JSON back (400 "API key not valid", whatever the code)      -> ok: Google answers this exit
#   Google's HTML error page (403 "Error 403 (Forbidden)!!1",
#   or a 429 "unusual traffic" page)                             -> blocked: Google refuses the exit
#   anything else (no answer, a SOCKS error, a timeout)          -> unknown: said, and with
#                                                                    --act it breaks the blocked
#                                                                    run count (see below)
#
# Why: on 2026-12-03 every Gemini call from a hel1 home got Google's HTML 403 page, even with a
# bogus key, because the exit was 212.232.18.219. Hermes reported it as a rejected sign-in. A
# reload of charter-anon (SIGHUP, which retires every circuit already used) fixed it at once: the
# same bogus key then got a normal JSON 400.
#
# The probe uses one fixed SOCKS username, so anon keeps it on one circuit until that circuit is
# 10 minutes old (MaxCircuitDirtiness), the way a home's circuit lives. It is its own isolation
# group (its own listener and username), so it never rides a home's circuit: it is a stand-in home
# drawing from the same exits, not a view of any one home. A block it sees is either a blocked
# share of the exits or its own unlucky exit; a reload costs little either way.
#
# Blocked, the run asks once more on the same circuit (EXIT_GUARD_CONFIRM_SECONDS later, default 3)
# so one odd answer does nothing. Confirmed, and with --act, it reloads charter-anon, at most once
# every EXIT_GUARD_RELOAD_MINUTES (default 30), then asks again after EXIT_GUARD_SETTLE_SECONDS
# (default 10). The reload is the same signal charter-host sends when it adds or removes a home:
# SIGHUP to the pid in anon's PidFile, after checking that pid is anon, as the host user that owns
# it, so it needs no sudo. Why not ExcludeExitNodes: anon names exits by fingerprint or listed
# address, and the address Google sees is not the one listed (212.232.18.219 is no relay's address
# in hel1's consensus), so there is nothing to exclude; with ControlPort 0 there is no way to ask
# which relay a circuit used. Why not a stream isolation option: isolation decides which streams
# share a circuit, not which exit it takes. A reload does not move a stream already open: a client
# holding one connection open keeps its exit until it reconnects.
#
# With --act it also tells charter-alert.sh, under the key anon-exit: nothing while reloads clear
# it (each reload is one line in exit-guard.log), one "fail" when the exit has been blocked
# EXIT_GUARD_ALERT_RUNS runs in a row (default 3, so about 15 minutes at the timer's 5), one "ok"
# when Google answers again. An unknown --act run clears the blocked count: the blocked runs
# either side of it were not observed in a row, so they must not add up to the alert, and a
# reset that clears a count (or a corrupt runs file) is one line in exit-guard.log naming
# what it cleared -- the count and its value, a corrupt file (junk, a leading-zero
# count like 00 or 01, or empty; named by kind, its content never echoed into the
# log), or an
# unreadable file -- so alternating blocked/unknown runs are visible in the log as resets.
# It sends no alert of its own,
# however many unknowns come in a row, and blocked runs alternating with unknowns never reach
# the alert either: both are what "in a row" means here, so silence is not proof the exit path
# is healthy. If the fail alert has already fired, an unknown run leaves it standing; only an
# ok run recovers it. If that reset line cannot be written, the count is still cleared and
# the run warns on stderr (the journal keeps the trace) and exits 0: the state is right,
# only its log line is missing, unlike a clear that fails, which warns and exits non-zero
# because the count may survive. Without --act it probes, prints one line and changes
# nothing. An --act run holds an flock on exit-guard.lock in the state dir for its whole
# run (probe, confirm sleep and state writes alike), so overlapping --act runs serialise
# instead of racing the count: one cannot clear a count another just wrote, nor write
# back a stale count over a reset. The lock file gets the same non-regular guard as the
# count and stamp files: a FIFO or symlink at exit-guard.lock is removed, never opened
# (opening a FIFO would hang before flock, a symlink would lock some other file), the
# wait for the lock is bounded (EXIT_GUARD_LOCK_WAIT_SECONDS, default 180; a run that
# cannot get it warns and exits non-zero rather than racing the count or waiting
# forever), and the lock fd is closed in the probe, reload and alert children, so a
# backgrounded grandchild cannot hold the lock after this run exits. Where flock is
# absent the run proceeds unlocked.
#
# Config: $CHARTER_OPS_ENV (default ~/.config/charter/ops.env), the keys charter-alert.sh reads,
# plus EXIT_GUARD_SOCKS (default 127.0.0.1:9152; empty asks directly, for tests), EXIT_GUARD_URL,
# EXIT_GUARD_PIDFILE (default ~/.local/share/charter/anon/anon.pid), EXIT_GUARD_RELOAD_MINUTES,
# EXIT_GUARD_ALERT_RUNS, EXIT_GUARD_CONFIRM_SECONDS, EXIT_GUARD_SETTLE_SECONDS, EXIT_GUARD_LOCK_WAIT_SECONDS, and for tests
# EXIT_GUARD_PROBE (a command that prints "<http code> <content type>") and EXIT_GUARD_RELOAD (a
# command run in place of the signal). State: $CHARTER_OPS_STATE (default
# ~/.local/state/charter-ops): exit-guard.reload.at, exit-guard.runs, exit-guard.log.
# Install: deploy/host/charter-exit-guard.timer.
set -uo pipefail
export PATH="/usr/local/bin:/usr/bin:/bin"
here="$(cd "$(dirname "$0")" && pwd)"
export CHARTER_OPS_ENV="${CHARTER_OPS_ENV:-$HOME/.config/charter/ops.env}"
export CHARTER_OPS_STATE="${CHARTER_OPS_STATE:-$HOME/.local/state/charter-ops}"
# The env file fills in what the environment did not set, so a variable given on the
# command line wins over the file.
if [ -r "$CHARTER_OPS_ENV" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    k="${line%%=*}"; v="${line#*=}"
    [ -z "${!k+x}" ] && export "$k=$v"
  done < "$CHARTER_OPS_ENV"
fi
SOCKS="${EXIT_GUARD_SOCKS-127.0.0.1:9152}"
URL="${EXIT_GUARD_URL:-https://generativelanguage.googleapis.com/v1beta/models}"
PIDFILE="${EXIT_GUARD_PIDFILE:-$HOME/.local/share/charter/anon/anon.pid}"
RELOAD_MINUTES="${EXIT_GUARD_RELOAD_MINUTES:-30}"
ALERT_RUNS="${EXIT_GUARD_ALERT_RUNS:-3}"
CONFIRM="${EXIT_GUARD_CONFIRM_SECONDS:-3}"
SETTLE="${EXIT_GUARD_SETTLE_SECONDS:-10}"
LOCK_WAIT="${EXIT_GUARD_LOCK_WAIT_SECONDS:-180}"
case "$LOCK_WAIT" in ''|*[!0-9]*) LOCK_WAIT=180 ;; esac
ST="$CHARTER_OPS_STATE"
mkdir -p "$ST"
ALERT="${CHARTER_ALERT:-$here/charter-alert.sh}"
[ -x "$ALERT" ] || ALERT=/usr/local/bin/charter-alert.sh
act=0
[ "${1:-}" = "--act" ] && act=1
ts() { date -u +%Y-%m-%dT%H:%M:%SZ; }
note() { echo "$(ts) $*" >> "$ST/exit-guard.log"; }
# Serialise --act runs on the state files (see the header): hold the lock from before the
# probe until exit, so a run sleeping in the confirm wait cannot write back a stale count
# over a reset a second run made meanwhile. A run without --act changes nothing, no lock.
# The lock path is never opened blind: a FIFO there would hang the open before flock
# and a symlink would lock its target, so a non-regular lock file is removed first,
# like the count and stamp files; if it cannot be removed the run proceeds unlocked
# with a warning rather than opening it. The wait is bounded for the same reason a
# FIFO read is refused: a holder that never exits must not hang every timer run.
if [ "$act" = 1 ] && command -v flock >/dev/null 2>&1; then
  if [ -L "$ST/exit-guard.lock" ] || { [ -e "$ST/exit-guard.lock" ] && [ ! -f "$ST/exit-guard.lock" ]; }; then
    rm -f "$ST/exit-guard.lock" 2>/dev/null || true
  fi
  if [ -L "$ST/exit-guard.lock" ] || { [ -e "$ST/exit-guard.lock" ] && [ ! -f "$ST/exit-guard.lock" ]; }; then
    echo "exit-guard: $ST/exit-guard.lock is not a regular file and could not be removed; proceeding unlocked" >&2
    note "exit-guard.lock is not a regular file and could not be removed; proceeding unlocked" || echo "exit-guard: could not write $ST/exit-guard.log either" >&2
  else
    exec 9>>"$ST/exit-guard.lock"
    if ! flock -w "$LOCK_WAIT" 9; then
      echo "exit-guard: could not take $ST/exit-guard.lock within ${LOCK_WAIT}s; another --act run may be stuck, this run did nothing" >&2
      note "could not take exit-guard.lock within ${LOCK_WAIT}s; this run did nothing" || echo "exit-guard: could not write $ST/exit-guard.log either" >&2
      exit 1
    fi
  fi
fi
say() { # say ok|fail <title> <detail>
  echo "$1 anon-exit $2: $3"
  [ "$act" = 1 ] || return 0
  if [ -x "$ALERT" ]; then "$ALERT" anon-exit "$1" "$2" "$3" 9>&-; else echo "exit-guard: no charter-alert.sh, not sent"; fi
}

# The code and content type of the answer, "000 -" when there was none.
probe() {
  if [ -n "${EXIT_GUARD_PROBE:-}" ]; then $EXIT_GUARD_PROBE 9>&-; return; fi
  local out
  # A fixed SOCKS username keeps the probe on one circuit (anon isolates by SOCKS auth).
  out=$(curl -sS -o /dev/null -m 60 --connect-timeout 45 \
    ${SOCKS:+--proxy "socks5h://charter-exit-guard:probe@$SOCKS"} \
    -H 'x-goog-api-key: charter-exit-guard-not-a-key' \
    -w '%{http_code} %{content_type}' "$URL" 2>/dev/null 9>&-) || true
  echo "${out:-000 -}"
}

# ok, blocked or unknown, from "<code> <content type>".
classify() {
  local code="${1%% *}" type
  type=$(printf '%s' "${1#* }" | tr '[:upper:]' '[:lower:]')
  case "$type" in
    application/json*) echo ok ;;
    text/html*) case "$code" in 403|429) echo blocked ;; *) echo unknown ;; esac ;;
    *) echo unknown ;;
  esac
}

# SIGHUP to anon, as charter-host does it: the pid from the pid file, and only if it is anon.
reload() {
  if [ -n "${EXIT_GUARD_RELOAD:-}" ]; then $EXIT_GUARD_RELOAD 9>&-; return; fi
  local pid comm
  pid=$(tr -d '[:space:]' < "$PIDFILE" 2>/dev/null) || pid=""
  case "$pid" in ''|*[!0-9]*) echo "no pid in $PIDFILE"; return 1 ;; esac
  comm=$(cat "/proc/$pid/comm" 2>/dev/null) || comm=""
  [ "$comm" = anon ] || { echo "pid $pid from $PIDFILE is ${comm:-not running}, not anon"; return 1; }
  kill -HUP "$pid" 2>&1 9>&-
}

got=$(probe); verdict=$(classify "$got")
if [ "$verdict" = blocked ]; then
  sleep "$CONFIRM"
  again=$(probe); again_verdict=$(classify "$again")
  if [ "$again_verdict" != blocked ]; then
    if [ "$again_verdict" = unknown ]; then
      if [ "$act" = 1 ]; then
        echo "flake anon-exit: $got, then $again on the same circuit; treating it as unknown"
      else
        echo "flake anon-exit: $got, then $again on the same circuit; nothing done"
      fi
    elif [ "$act" = 1 ]; then
      echo "flake anon-exit: $got, then $again on the same circuit; treating it as ok"
    else
      echo "flake anon-exit: $got, then $again on the same circuit; nothing done"
    fi
    [ "$act" = 1 ] && note "flake: $got, then $again"
    verdict="$again_verdict"; got="$again"
  fi
fi

case "$verdict" in
  ok)
    if [ "$act" = 1 ] && ! rm -f "$ST/exit-guard.runs" 2>/dev/null; then
      echo "exit-guard: could not clear $ST/exit-guard.runs; the blocked count may survive" >&2
      note "could not clear $ST/exit-guard.runs; the blocked count may survive" || echo "exit-guard: could not write $ST/exit-guard.log either" >&2
      exit 1
    fi
    say ok "Google answers through charter-anon" "$got from $URL with a bogus key" ;;
  unknown)
    if [ "$act" = 1 ]; then
      # A reset worth logging is a count the blocked path itself wrote (a plain
      # positive integer) or a corrupt runs file (junk, a leading-zero or implausibly
      # long count, empty, not a regular file): clearing either
      # breaks state the log should explain. An absent file or a plain 0 is nothing.
      # Only a regular file is read, bounded to 16 bytes so a corrupt huge file is
      # never buffered whole: cat on a FIFO would hang the timer run, and a
      # digit string longer than any real streak is corrupt, never echoed whole.
      had_runs=0; reset_why=""
      if [ -L "$ST/exit-guard.runs" ] || { [ -e "$ST/exit-guard.runs" ] && [ ! -f "$ST/exit-guard.runs" ]; }; then
        had_runs=1; reset_why="a corrupt blocked run count file (not a regular file)"
      elif [ -e "$ST/exit-guard.runs" ]; then
        if prev=$(head -c 16 "$ST/exit-guard.runs" 2>/dev/null); then
          case "$prev" in
            0) ;;
            '') had_runs=1; reset_why="a corrupt blocked run count file (empty)" ;;
            *[!0-9]*) had_runs=1; reset_why="a corrupt blocked run count file (junk)" ;;
            0?*) had_runs=1; reset_why="a corrupt blocked run count file (leading zero)" ;;
            ??????????*) had_runs=1; reset_why="a corrupt blocked run count file (implausibly long)" ;;
            *) had_runs=1; reset_why="the blocked run count (was $prev)" ;;
          esac
        else
          # Present but unreadable: clearing it still breaks a count we cannot
          # read, so the reset is logged like any other cleared count.
          had_runs=1; reset_why="an unreadable blocked run count file"
        fi
      fi
      if ! rm -f "$ST/exit-guard.runs" 2>/dev/null; then
        echo "unknown anon-exit: $got from $URL; not a Google block"
        echo "exit-guard: could not clear $ST/exit-guard.runs; the blocked count may survive" >&2
        note "could not clear $ST/exit-guard.runs; the blocked count may survive" || echo "exit-guard: could not write $ST/exit-guard.log either" >&2
        exit 1
      fi
      # Log the reset, like a reload, so a streak that restarted can be explained from the log.
      if [ "$had_runs" = 1 ]; then note "unknown ($got), cleared $reset_why" || echo "unknown anon-exit: $got, cleared $reset_why but the reset could not be logged" >&2; fi
    fi
    echo "unknown anon-exit: $got from $URL; not a Google block" ;;
  blocked)
    if [ "$act" = 0 ]; then echo "blocked anon-exit: Google's error page ($got) through charter-anon; without --act nothing is done"; exit 0; fi
    # Read the count through the same validation as the unknown path: only a
    # regular file holding a plain decimal within a sane length is a streak.
    # Anything else (a FIFO cat would hang on, a leading-zero count bash
    # arithmetic reads as octal, junk it treats as a variable, an implausibly
    # long digit string) is corrupt: the streak restarts at this run and the
    # reset is logged by kind, never echoing the file.
    prev=0; corrupt=""
    if [ -L "$ST/exit-guard.runs" ] || { [ -e "$ST/exit-guard.runs" ] && [ ! -f "$ST/exit-guard.runs" ]; }; then
      corrupt="not a regular file"
    elif [ -e "$ST/exit-guard.runs" ]; then
      if prev=$(head -c 16 "$ST/exit-guard.runs" 2>/dev/null); then
        case "$prev" in
          '') corrupt=empty ;;
          *[!0-9]*) corrupt=junk ;;
          0?*) corrupt="leading zero" ;;
          ??????????*) corrupt="implausibly long" ;;
        esac
      else
        corrupt=unreadable
      fi
    fi
    if [ -n "$corrupt" ]; then
      note "blocked ($got), cleared a corrupt blocked run count file ($corrupt); the streak restarts" || echo "blocked anon-exit: cleared a corrupt blocked run count file ($corrupt) but the reset could not be logged" >&2
      prev=0
    fi
    runs=$(( prev + 1 ))
    # The reload stamp gets the same validation as the count: only a regular
    # file holding a plain decimal epoch is a last-reload time. A FIFO cat
    # would hang the timer run, a leading-zero value hits the octal trap in
    # the arithmetic below, and junk is read as a variable name; a non-regular
    # stamp is removed, never read or written through, and anything unreadable
    # or corrupt counts as no reload yet. A stamp in the future (9999999999,
    # say) is corrupt the same way: taken at face value it would hold the
    # reload throttle shut until that epoch arrived.
    now=$(date +%s); last=0; stamp_corrupt=""
    if [ -L "$ST/exit-guard.reload.at" ] || { [ -e "$ST/exit-guard.reload.at" ] && [ ! -f "$ST/exit-guard.reload.at" ]; }; then
      if ! rm -f "$ST/exit-guard.reload.at" 2>/dev/null; then
        # A directory (say) cannot be removed: the stamp stays non-regular, the
        # throttle below reads it as just-reloaded, and that suppression must
        # not be silent or the log shows held reloads with no reason.
        echo "exit-guard: could not remove the non-regular $ST/exit-guard.reload.at; reloads stay held until it is removed" >&2
        note "could not remove the non-regular exit-guard.reload.at; reloads stay held until it is removed" || echo "exit-guard: could not write $ST/exit-guard.log either" >&2
      fi
    fi
    if [ -e "$ST/exit-guard.reload.at" ] && [ ! -f "$ST/exit-guard.reload.at" ]; then
      last=$now
    elif [ -f "$ST/exit-guard.reload.at" ]; then
      stamp_corrupt=1
      raw=$(head -c 16 "$ST/exit-guard.reload.at" 2>/dev/null) || raw=""
      case "$raw" in
        ''|*[!0-9]*|0?*|???????????*) ;;
        *) if [ "$raw" -le "$now" ]; then last=$raw; stamp_corrupt=""; fi ;;
      esac
    fi
    if [ $(( now - last )) -ge $(( RELOAD_MINUTES * 60 )) ]; then
      if why=$(reload); then
        # A corrupt stamp is removed, never written through, like the runs
        # file: writing to an unreadable (mode 000) regular stamp fails, the
        # corrupt stamp survives, and every later blocked run reads it as no
        # reload yet, bypassing the throttle indefinitely. The write itself
        # is checked for the same reason.
        if [ -n "$stamp_corrupt" ]; then rm -f "$ST/exit-guard.reload.at" 2>/dev/null; fi
        if ! echo "$now" > "$ST/exit-guard.reload.at" 2>/dev/null; then
          echo "exit-guard: could not write $ST/exit-guard.reload.at; the reload throttle may not hold" >&2
          note "could not write $ST/exit-guard.reload.at; the reload throttle may not hold" || echo "exit-guard: could not write $ST/exit-guard.log either" >&2
        fi
        sleep "$SETTLE"
        after=$(probe)
        if [ "$(classify "$after")" = ok ]; then
          note "blocked ($got), reloaded charter-anon, cleared ($after)"
          echo "reloaded anon-exit: blocked ($got), reloaded charter-anon, now $after"
          if ! rm -f "$ST/exit-guard.runs" 2>/dev/null; then
            echo "exit-guard: could not clear $ST/exit-guard.runs; the blocked count may survive" >&2
            note "could not clear $ST/exit-guard.runs; the blocked count may survive" || echo "exit-guard: could not write $ST/exit-guard.log either" >&2
            exit 1
          fi
          say ok "Google answers through charter-anon" "$after after a reload"
          exit 0
        fi
        if [ "$(classify "$after")" = unknown ]; then
          if ! rm -f "$ST/exit-guard.runs" 2>/dev/null; then
            echo "unknown anon-exit: $after after a reload; not a Google block"
            echo "exit-guard: could not clear $ST/exit-guard.runs; the blocked count may survive" >&2
            note "could not clear $ST/exit-guard.runs; the blocked count may survive" || echo "exit-guard: could not write $ST/exit-guard.log either" >&2
            exit 1
          fi
          if [ "$prev" -gt 0 ]; then
            note "blocked ($got), reloaded charter-anon, then unknown ($after), cleared the blocked run count (was $prev)" || echo "unknown anon-exit: $after after a reload, cleared the blocked run count (was $prev) but the reset could not be logged" >&2
          else
            note "blocked ($got), reloaded charter-anon, then unknown ($after), no blocked run count to clear" || echo "unknown anon-exit: $after after a reload, no blocked run count to clear, but that could not be logged" >&2
          fi
          echo "unknown anon-exit: $after after a reload; not a Google block"
          exit 0
        fi
        note "blocked ($got), reloaded charter-anon, still $after"
        did="reloaded charter-anon, still $after"
      else
        note "blocked ($got), reload failed: $why"
        did="reload failed: $why"
      fi
    else
      did="last reload $(( (now - last) / 60 )) min ago, the next in $(( RELOAD_MINUTES - (now - last) / 60 )) min at the soonest"
      note "blocked ($got), $did"
    fi
    # A corrupt runs file is removed, never written through: opening a FIFO
    # for write would hang the timer run just like reading it, and writing to
    # an unreadable (mode 000) regular file fails, leaving every later blocked
    # run repeating run 1 so the streak never reaches the alert.
    if [ -n "$corrupt" ] && ! rm -f "$ST/exit-guard.runs" 2>/dev/null; then
      echo "exit-guard: could not clear $ST/exit-guard.runs; the blocked count was not kept" >&2
      note "could not clear $ST/exit-guard.runs; the blocked count was not kept" || echo "exit-guard: could not write $ST/exit-guard.log either" >&2
    elif [ ! -L "$ST/exit-guard.runs" ] && { [ ! -e "$ST/exit-guard.runs" ] || [ -f "$ST/exit-guard.runs" ]; }; then
      echo "$runs" > "$ST/exit-guard.runs" || echo "exit-guard: could not write $ST/exit-guard.runs; the blocked count was not kept" >&2
    else
      echo "exit-guard: could not replace $ST/exit-guard.runs; the blocked count was not kept" >&2
    fi
    echo "blocked anon-exit: Google's error page ($got), run $runs; $did"
    if [ "$runs" -ge "$ALERT_RUNS" ]; then
      say fail "Google refuses charter-anon's exits" "Gemini calls from homes get Google's HTML error page ($got) in $runs runs in a row; $did. A home's agent may report it as a rejected sign-in. By hand: sudo systemctl reload charter-anon, then a bogus key should get JSON 400."
    fi ;;
esac
exit 0
