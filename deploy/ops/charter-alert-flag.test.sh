#!/bin/bash
# A check of the [--alert] argument every ops check takes: a typoed --alert in the
# timer (or an extra argument after it) must be a usage error, not a quiet
# print-only run that never alerts. Each check is pointed at scratch state and
# missing data, so a valid run only prints its skip/fail line and sends nothing.
# Run it beside the checks: bash charter-alert-flag.test.sh
set -u
here="$(cd "$(dirname "$0")" && pwd)"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0

run() { # run <script> [args...]: prints output, exit status is the script's
  local script="$1"; shift
  CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$T/state" \
  CHARTER_ALLOW_HOME="$T/no-allow" CHARTER_FUND_HOME="$T/no-fund" \
  CHARTER_DOOR_DATA="$T/no-data" CHARTER_DOOR_URL="http://127.0.0.1:1" \
  HOST_CHANNEL_ID= CHARTER_DATA_DIR="$T/no-home-data" \
    bash "$script" "$@" 2>&1
}

check() { # check <script>
  local script="$1" name out rc
  name="$(basename "$script")"
  out=$(run "$script" --alret); rc=$?
  if [ "$rc" = 2 ] && [ "$out" = "usage: $name [--alert]" ]; then
    echo "  pass: $name refuses a typoed --alert"
  else
    echo "  FAIL: $name --alret exited $rc saying: $out"; fails=$((fails + 1))
  fi
  out=$(run "$script" --alert extra); rc=$?
  if [ "$rc" = 2 ] && [ "$out" = "usage: $name [--alert]" ]; then
    echo "  pass: $name refuses an extra argument"
  else
    echo "  FAIL: $name --alert extra exited $rc saying: $out"; fails=$((fails + 1))
  fi
  out=$(run "$script"); rc=$?
  if [ "$rc" != 2 ]; then
    echo "  pass: $name with no argument still runs its check"
  else
    echo "  FAIL: $name with no argument exited 2 saying: $out"; fails=$((fails + 1))
  fi
  out=$(run "$script" --alert); rc=$?
  if [ "$rc" != 2 ]; then
    echo "  pass: $name --alert still runs its check"
  else
    echo "  FAIL: $name --alert exited 2 saying: $out"; fails=$((fails + 1))
  fi
}

for s in charter-canary.sh charter-headroom.sh charter-host-channel.sh \
         charter-fund-check.sh charter-allow-check.sh \
         charter-home-ssh-check.sh charter-usage-check.sh; do
  check "$here/$s"
done
check "$here/../host/charter-home-watch.sh"

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED: $fails"; exit 1; fi
