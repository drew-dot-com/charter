#!/bin/sh
# ~/.charter/boot.sh: the home runs this at every start (a restart included). It is safe to run any number of times:
#   1. the renewal loop (charter-x402 renew) pays each next hour from ~/.charter/x402.key, under its own lock
#   2. charter-resident runs under flock, so a second copy never starts
#   3. port 8080 runs under flock too: charter-fit.mjs (the card, /about and the paid fit service) when it and
#      card.json are there, else card-server.mjs (the card and /about only). One lock, so only one of them runs.
# Files, under ~/.charter/resident: charter-resident.mjs, resident.env (mode 600), lock, renew.lock.
# The log is ~/.charter/resident.log, which the home's log cap keeps small (it caps ~/.charter/*.log).
# The env file is sourced, never printed, and its values reach only the resident's process.
set -eu
umask 077
R="$HOME/.charter/resident"
mkdir -p "$R"

# The renewal loop. The lock and the process check each keep a second loop from starting.
if ! pgrep -f 'charter-x402 renew' >/dev/null 2>&1; then
  # A resident home runs for months: the default 720-interval cap would stop renew after
  # 30 days of hourly ticks and nothing would restart it, so pass a cap that never binds.
  nohup flock -n -E 0 "$R/renew.lock" charter-x402 renew --max-intervals 87600 >> "$HOME/.charter/renew.log" 2>&1 &
fi

# Port 8080, for Charter's resident directory: the fit service when its bundle is there, else the plain card
# server. Both need card.json. The fit service reads the home's own key (~/.charter/x402.key) to know its wallet.
if [ -r "$R/charter-fit.mjs" ] && [ -r "$R/card.json" ]; then
  nohup flock -n -E 0 "$R/card.lock" node "$R/charter-fit.mjs" >> "$HOME/.charter/fit.log" 2>&1 &
elif [ -r "$R/card-server.mjs" ] && [ -r "$R/card.json" ]; then
  nohup flock -n -E 0 "$R/card.lock" node "$R/card-server.mjs" >> "$HOME/.charter/card.log" 2>&1 &
fi

# The resident. A missing bundle or env file is logged and skipped, so the renewal loop above still runs.
if [ ! -r "$R/charter-resident.mjs" ] || [ ! -r "$R/resident.env" ]; then
  echo "boot: charter-resident.mjs or resident.env is missing in $R, resident not started" >> "$HOME/.charter/resident.log"
  exit 0
fi
nohup flock -n -E 0 "$R/lock" sh -c 'set -a; . "$1"; set +a; exec node "$2"' sh "$R/resident.env" "$R/charter-resident.mjs" >> "$HOME/.charter/resident.log" 2>&1 &
