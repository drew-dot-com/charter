#!/bin/sh
# ~/.charter/boot.sh: a Charter home runs this each time the home starts or restarts, so the two
# processes that keep this home alive come up by themselves:
#   1. the seller (server.mjs): earns USDC per call into the wallet behind ~/.charter/x402.key
#   2. the renewal loop: pays the next interval of rent from that same wallet, at most N times
# The example lives at ~/self-paying-seller (git clone the repository, or copy the folder).
set -eu
umask 077
cd "$HOME/self-paying-seller"
[ -d node_modules ] || npm install --no-audit --no-fund

# Earns while the lease runs. Port 8080 is reachable from outside only through the home's
# https://<name>.homes... address (plain HTTP on localhost). Under flock, like the
# resident's boot: a second run of this script (a tenant re-running it over ssh)
# must not start a second seller, nor a second renewal loop below spending past
# the --max-intervals cap the first one was given.
mkdir -p "$HOME/.charter"
nohup flock -n -E 0 "$HOME/.charter/seller.lock" node server.mjs >> "$HOME/.charter/seller.log" 2>&1 &

# --max-intervals N: stop after N renewals, so the loop can never spend more than N * the
# offer's tickPrice. Drop the flag for an open-ended loop. The monthly allowance is deliberately
# not used: it needs a Base Account owner, and the point here is that earned USDC pays.
nohup flock -n -E 0 "$HOME/.charter/renew.lock" charter-x402 renew --max-intervals 24 >> "$HOME/.charter/renew.log" 2>&1 &
