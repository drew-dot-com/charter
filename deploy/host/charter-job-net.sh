#!/bin/bash
# The job bridge's firewall: a job container may not connect to a private,
# link-local or metadata address, whatever its DNS says. Run as root.
#   charter-job-net.sh   (charter-job-net.service, before docker): every rule
#                        below. Safe to run any number of times, before or
#                        after docker: the rules match on the bridge's name,
#                        which need not exist yet.
#
# Why: the fetch job's SSRF guard (jobs/fetch/guard.mjs) resolves a name and
# refuses private addresses, but Chromium resolves again at connect time, so
# a name whose answers alternate (TTL 0 rebinding) can pass the guard with a
# public address and connect to a private one: cloud metadata
# (169.254.169.254), the LAN, another docker bridge, or a service on the
# host itself. The guard cannot pin the connection (that would mean
# replacing Chromium's network stack), so the bridge drops the connection
# instead: forwarded traffic from the job bridge to every range the guard
# blocks is dropped here, and traffic to the host is dropped except the
# gateway services a job is handed (charter-socks, anon's ports for a
# loopback proxy, job DNS). DNS to a public resolver needs no rule (no drop
# below matches it); DNS to a private upstream resolver is let through only
# when the operator names that one resolver (CHARTER_JOB_UPSTREAM_DNS /
# CHARTER_JOB_UPSTREAM_DNS6) — a blanket port-53 accept would hand every job a
# connection to port 53 on any LAN/metadata address.
#
# This is the default-safe form. A host where only Charter's job containers
# use docker0 should prefer charter-job-egress.service, which forwards
# nothing at all; the two coexist (every rule here is a DROP, so whichever
# lands on top, the stricter answer wins) — except the upstream-DNS ACCEPT
# above, which is refused while charter-job-egress is installed: inserted
# at the top of DOCKER-USER it can land above that unit's DROP and reopen
# forwarded port 53 to the named resolver.
#
# Check first, as with charter-job-egress: these rules bind the whole
# bridge, not only Charter's containers. `docker network inspect bridge`
# should list only charter job containers, or the others lose private
# egress and host access too.
#
# Overrides: CHARTER_JOB_BRIDGE (default docker0), CHARTER_JOB_GW (the
# bridge's gateway, default 172.17.0.1, docker's default), CHARTER_JOB_UPSTREAM_DNS
# and CHARTER_JOB_UPSTREAM_DNS6 (one private upstream resolver address each, let
# through on port 53; unset, private DNS is dropped like everything else).
set -euo pipefail

br=${CHARTER_JOB_BRIDGE:-docker0}
gw=${CHARTER_JOB_GW:-172.17.0.1}
dns=${CHARTER_JOB_UPSTREAM_DNS:-}
dns6=${CHARTER_JOB_UPSTREAM_DNS6:-}
egress_unit=${CHARTER_JOB_EGRESS_UNIT:-/etc/systemd/system/charter-job-egress.service}
if [ -e "$egress_unit" ] && { [ -n "$dns" ] || [ -n "$dns6" ]; }; then
  echo "charter-job-net: charter-job-egress is installed, so CHARTER_JOB_UPSTREAM_DNS/DNS6 is refused: its ACCEPT can land above the egress DROP and open forwarded port 53. Unset it (job DNS answers on the gateway), or remove charter-job-egress." >&2
  exit 1
fi

# canon <cmd> <chain> <rule>...: each rule as `<cmd> -S <chain>` would print it, in
# a scratch chain nothing jumps to (so no packet ever sees it), removed after.
# The name is this script's own: charter-home-net.sh canonicalizes in
# CHARTER-CANON, and the two units both run before docker, so a shared
# scratch chain could collide and fail one of them (and docker with it).
canon() {
  local cmd=$1 chain=$2 r
  shift 2
  "$cmd" -N CHARTER-JOB-CANON 2>/dev/null || "$cmd" -F CHARTER-JOB-CANON
  for r in "$@"; do
    # shellcheck disable=SC2086 # each rule is split into its words on purpose
    "$cmd" -A CHARTER-JOB-CANON $r
  done
  "$cmd" -S CHARTER-JOB-CANON | sed -n "s/^-A CHARTER-JOB-CANON /-A $chain /p"
  "$cmd" -F CHARTER-JOB-CANON
  "$cmd" -X CHARTER-JOB-CANON
}
# ordered <cmd> <chain> <rule>...: the rules at the top of the chain, in this
# order. Nothing changes when the chain already starts with exactly them.
# Otherwise all are inserted at the top first and only then are older copies
# below them deleted, so a DROP already in place is never missing, not even
# for a moment.
ordered() {
  local cmd=$1 chain=$2
  shift 2
  local -a want lines
  mapfile -t want < <(canon "$cmd" "$chain" "$@")
  [ "${#want[@]}" = $# ] || { echo "charter-job-net: $cmd could not spell the $chain rules" >&2; exit 1; }
  mapfile -t lines < <("$cmd" -S "$chain" | grep -v -e '^-N ' -e '^-P ')
  if [ "${#lines[@]}" -ge $# ] && [ "$(printf '%s\n' "${lines[@]:0:$#}")" = "$(printf '%s\n' "${want[@]}")" ]; then
    return 0
  fi
  local n=1 i j r
  for r in "$@"; do
    # shellcheck disable=SC2086
    "$cmd" -I "$chain" "$n" $r
    n=$((n + 1))
  done
  mapfile -t lines < <("$cmd" -S "$chain" | grep -v -e '^-N ' -e '^-P ')
  for ((i = ${#lines[@]} - 1; i >= $#; i--)); do
    for ((j = 0; j < $#; j++)); do
      if [ "${lines[i]}" = "${want[j]}" ]; then "$cmd" -D "$chain" $((i + 1)); break; fi
    done
  done
}
# user_chain <cmd>: DOCKER-USER, made if missing and jumped to from FORWARD. dockerd
# makes both itself when it starts; this is for running before it does. dockerd
# keeps an existing DOCKER-USER chain and its rules and only moves its FORWARD
# jump to the top (libnetwork/firewall_linux.go setupUserChain).
user_chain() {
  "$1" -n -L DOCKER-USER >/dev/null 2>&1 || "$1" -N DOCKER-USER
  "$1" -C FORWARD -j DOCKER-USER 2>/dev/null || "$1" -I FORWARD 1 -j DOCKER-USER
}

# Forwarded traffic from the job bridge: nothing to a blocked range, except
# port 53 to the one private resolver the operator named, if any. The ranges
# are jobs/fetch/guard.mjs's V4_BLOCKED, kept in step by hand: unspecified,
# private, CGNAT, loopback, link-local (cloud metadata lives there),
# benchmarking, multicast, reserved. 172.16.0.0/12 covers the other docker
# bridges, charter-home included.
forward=()
[ -z "$dns" ] || forward+=("-i $br -d $dns -p udp --dport 53 -j ACCEPT" "-i $br -d $dns -p tcp --dport 53 -j ACCEPT")
forward+=(
  "-i $br -d 0.0.0.0/8 -j DROP"
  "-i $br -d 10.0.0.0/8 -j DROP"
  "-i $br -d 100.64.0.0/10 -j DROP"
  "-i $br -d 127.0.0.0/8 -j DROP"
  "-i $br -d 169.254.0.0/16 -j DROP"
  "-i $br -d 172.16.0.0/12 -j DROP"
  "-i $br -d 192.0.0.0/24 -j DROP"
  "-i $br -d 192.0.2.0/24 -j DROP"
  "-i $br -d 192.168.0.0/16 -j DROP"
  "-i $br -d 198.18.0.0/15 -j DROP"
  "-i $br -d 198.51.100.0/24 -j DROP"
  "-i $br -d 203.0.113.0/24 -j DROP"
  "-i $br -d 224.0.0.0/4 -j DROP"
  "-i $br -d 240.0.0.0/4 -j DROP"
)
user_chain iptables
ordered iptables DOCKER-USER "${forward[@]}"

# Traffic to the host: replies to connections the host itself opened
# (docker-proxy, probes), then the gateway services a job is handed —
# charter-socks on 9150, anon's SOCKS and HTTP tunnel on 9050/9080 (a
# loopback CHARTER_PROXY is rewritten to host.docker.internal, the gateway),
# and job DNS on 53 — then nothing else from the bridge, on any host address.
# A CHARTER_PROXY on the gateway at another port needs that port added here.
input=(
  "-i $br -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT"
  "-i $br -d $gw -p tcp -m multiport --dports 9150,9050,9080 -j ACCEPT"
  "-i $br -d $gw -p udp --dport 53 -j ACCEPT"
  "-i $br -d $gw -p tcp --dport 53 -j ACCEPT"
  "-i $br -j DROP"
)
ordered iptables INPUT "${input[@]}"

# IPv6, where ip6tables exists: the same shape. The ranges are guard.mjs's
# wholesale-refused forms plus loopback, link-local, unique-local and
# multicast. Every IPv4-carrying form is dropped wholesale — IPv4-compatible
# (::/96, which also covers :: and ::1), IPv4-mapped (::ffff:0:0/96),
# SIIT-translated (::ffff:0:0:0/96) and NAT64 (64:ff9b::/96 and the local-use
# 64:ff9b:1::/48): a firewall rule cannot read the embedded IPv4 to tell a
# public one from metadata, and a job reaching an IPv4 service uses an IPv4
# socket, which the rules above govern. The DOCKER-USER chain is created if missing, as for IPv4: this
# unit runs before docker, so waiting for dockerd to create it would leave
# IPv6 forwarding unprotected on a fresh host (fail-open).
if command -v ip6tables >/dev/null 2>&1; then
  forward6=()
  [ -z "$dns6" ] || forward6+=("-i $br -d $dns6 -p udp --dport 53 -j ACCEPT" "-i $br -d $dns6 -p tcp --dport 53 -j ACCEPT")
  forward6+=(
    "-i $br -d ::/96 -j DROP"
    "-i $br -d ::ffff:0:0/96 -j DROP"
    "-i $br -d ::ffff:0:0:0/96 -j DROP"
    "-i $br -d 64:ff9b::/96 -j DROP"
    "-i $br -d 64:ff9b:1::/48 -j DROP"
    "-i $br -d 100::/64 -j DROP"
    "-i $br -d 2001::/32 -j DROP"
    "-i $br -d 2001:db8::/32 -j DROP"
    "-i $br -d 2002::/16 -j DROP"
    "-i $br -d fe80::/10 -j DROP"
    "-i $br -d fec0::/10 -j DROP"
    "-i $br -d fc00::/7 -j DROP"
    "-i $br -d ff00::/8 -j DROP"
  )
  user_chain ip6tables
  ordered ip6tables DOCKER-USER "${forward6[@]}"
  ordered ip6tables INPUT \
    "-i $br -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT" \
    "-i $br -j DROP"
elif [ -s "${CHARTER_JOB_INET6_FILE:-/proc/net/if_inet6}" ]; then
  # Fail closed: the host has IPv6 but nothing here can drop it, so jobs
  # could still connect to a private/metadata IPv6 address. RequiredBy
  # keeps docker down until ip6tables is installed.
  echo "charter-job-net: no ip6tables on a host with IPv6, refusing (install ip6tables, or disable IPv6)" >&2
  exit 1
else
  echo "charter-job-net: no ip6tables and no IPv6, IPv6 drops skipped"
fi

echo "charter-job-net: $br, gateway $gw, private/metadata egress dropped"
