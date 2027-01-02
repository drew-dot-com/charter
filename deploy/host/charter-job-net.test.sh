#!/bin/bash
# A check of charter-job-net.sh's rules on a fake iptables (a chain is a file):
# no root, no docker, no netfilter touched. Needs Linux bash (mapfile) and GNU sed:
#   bash charter-job-net.test.sh
# Covers a first run, a rerun (nothing changes), and a run over a stale copy of
# the rules lower in the chain (the top copy wins, the stale one is removed).
# Prints ok or exits 1.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
script="$here/charter-job-net.sh"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin"
cat > "$T/bin/fakeipt" <<'FAKE'
#!/bin/bash
# A chain is a file of "-A CHAIN rule" lines under $FAKE/<family>/<chain>; enough of iptables for charter-job-net.sh.
fam=$(basename "$0"); d="$FAKE/$fam"; mkdir -p "$d"; touch "$d/INPUT" "$d/FORWARD"
[ "$1" = -t ] && shift 2
case "$1" in
  -n) shift; [ "$1" = -L ] && shift; [ -e "$d/$1" ] ;;
  -N) [ -e "$d/$2" ] && exit 1; : > "$d/$2" ;;
  -C) c=$2; shift 2; [ -e "$d/$c" ] && grep -qxF -- "-A $c $*" "$d/$c" ;;
  -I) c=$2; shift 2; [ -e "$d/$c" ] || exit 1; n=1; if [[ $1 =~ ^[0-9]+$ ]]; then n=$1; shift; fi
      awk -v n="$n" -v l="-A $c $*" 'NR==n{print l} {print} END{if (NR<n) print l}' "$d/$c" > "$d/$c.t"; mv "$d/$c.t" "$d/$c" ;;
  -D) c=$2; shift 2; if [[ $1 =~ ^[0-9]+$ ]] && [ $# = 1 ]; then sed -i "${1}d" "$d/$c"; else awk -v l="-A $c $*" '!x && $0==l {x=1; next} {print}' "$d/$c" > "$d/$c.t"; mv "$d/$c.t" "$d/$c"; fi ;;
  -A) c=$2; shift 2; [ -e "$d/$c" ] || exit 1; echo "-A $c $*" >> "$d/$c" ;;
  -F) [ -e "$d/$2" ] || exit 1; : > "$d/$2" ;;
  -X) [ -s "$d/$2" ] && exit 1; rm -f "$d/$2" ;;
  -S) [ -e "$d/$2" ] || exit 1; case "$2" in INPUT|FORWARD|OUTPUT) echo "-P $2 ACCEPT" ;; *) echo "-N $2" ;; esac; cat "$d/$2" ;;
  *) echo "fakeipt: unsupported $*" >&2; exit 2 ;;
esac
FAKE
chmod +x "$T/bin/fakeipt"
ln -s fakeipt "$T/bin/iptables"; ln -s fakeipt "$T/bin/ip6tables"
export PATH="$T/bin:$PATH"; fails=0
new() { export FAKE; FAKE=$(mktemp -d -p "$T"); }
run() { bash "$script" >/dev/null || { echo "  FAIL: run exited $?"; fails=$((fails+1)); }; }
check() { # check <what> <file> <want>
  local got; got=$(cat "$2" 2>/dev/null)
  if [ "$got" != "$3" ]; then echo "  FAIL: $1"; diff <(printf '%s\n' "$3") <(printf '%s\n' "$got") | head -20; fails=$((fails+1)); fi
}
B=docker0; GW=172.17.0.1
WANT_DU="-A DOCKER-USER -i $B -d 0.0.0.0/8 -j DROP
-A DOCKER-USER -i $B -d 10.0.0.0/8 -j DROP
-A DOCKER-USER -i $B -d 100.64.0.0/10 -j DROP
-A DOCKER-USER -i $B -d 127.0.0.0/8 -j DROP
-A DOCKER-USER -i $B -d 169.254.0.0/16 -j DROP
-A DOCKER-USER -i $B -d 172.16.0.0/12 -j DROP
-A DOCKER-USER -i $B -d 192.0.0.0/24 -j DROP
-A DOCKER-USER -i $B -d 192.0.2.0/24 -j DROP
-A DOCKER-USER -i $B -d 192.168.0.0/16 -j DROP
-A DOCKER-USER -i $B -d 198.18.0.0/15 -j DROP
-A DOCKER-USER -i $B -d 198.51.100.0/24 -j DROP
-A DOCKER-USER -i $B -d 203.0.113.0/24 -j DROP
-A DOCKER-USER -i $B -d 224.0.0.0/4 -j DROP
-A DOCKER-USER -i $B -d 240.0.0.0/4 -j DROP"
WANT_IN="-A INPUT -i $B -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
-A INPUT -i $B -d $GW -p tcp -m multiport --dports 9150,9050,9080 -j ACCEPT
-A INPUT -i $B -d $GW -p udp --dport 53 -j ACCEPT
-A INPUT -i $B -d $GW -p tcp --dport 53 -j ACCEPT
-A INPUT -i $B -j DROP"
WANT_FW="-A FORWARD -j DOCKER-USER"
# IPv6: DOCKER-USER is created on a fresh host (the unit runs before docker),
# so the forwarding drops are in place before dockerd starts.
WANT_IN6="-A INPUT -i $B -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
-A INPUT -i $B -j DROP"

echo "first run"
new; run
check "DOCKER-USER" "$FAKE/iptables/DOCKER-USER" "$WANT_DU"
check "INPUT" "$FAKE/iptables/INPUT" "$WANT_IN"
check "FORWARD" "$FAKE/iptables/FORWARD" "$WANT_FW"
check "ip6 INPUT" "$FAKE/ip6tables/INPUT" "$WANT_IN6"
check "ip6 FORWARD" "$FAKE/ip6tables/FORWARD" "$WANT_FW"
grep -qxF -- "-A DOCKER-USER -i $B -d fe80::/10 -j DROP" "$FAKE/ip6tables/DOCKER-USER" || { echo "  FAIL: ip6 link-local drop missing on fresh host"; fails=$((fails+1)); }
grep -qxF -- "-A DOCKER-USER -i $B -d 64:ff9b::/96 -j DROP" "$FAKE/ip6tables/DOCKER-USER" || { echo "  FAIL: ip6 NAT64 drop missing"; fails=$((fails+1)); }
# The IPv4-carrying forms the guard refuses when the embedded address is
# private: compatible, mapped and SIIT-translated, dropped wholesale.
for r in "::/96" "::ffff:0:0/96" "::ffff:0:0:0/96"; do
  grep -qxF -- "-A DOCKER-USER -i $B -d $r -j DROP" "$FAKE/ip6tables/DOCKER-USER" || { echo "  FAIL: ip6 $r drop missing"; fails=$((fails+1)); }
done
grep -q -- "--dport 53 -j ACCEPT" "$FAKE/iptables/DOCKER-USER" && { echo "  FAIL: blanket DNS accept present"; fails=$((fails+1)); }
grep -q -- "--dport 53 -j ACCEPT" "$FAKE/ip6tables/DOCKER-USER" && { echo "  FAIL: blanket ip6 DNS accept present"; fails=$((fails+1)); }

echo "rerun changes nothing"
run
check "DOCKER-USER" "$FAKE/iptables/DOCKER-USER" "$WANT_DU"
check "INPUT" "$FAKE/iptables/INPUT" "$WANT_IN"
check "FORWARD" "$FAKE/iptables/FORWARD" "$WANT_FW"

echo "stale copy below is removed when the top is disturbed"
# A foreign rule on top plus a stale copy of one of ours at the bottom: the
# run puts ours back on top in order, the foreign rule stays below them, and
# the stale copy is deleted (a DROP in place is never missing meanwhile).
sed -i '1i -A DOCKER-USER -i docker0 -j ACCEPT' "$FAKE/iptables/DOCKER-USER"
printf '%s\n' "-A DOCKER-USER -i $B -d 169.254.0.0/16 -j DROP" >> "$FAKE/iptables/DOCKER-USER"
sed -i '1i -A INPUT -i docker0 -j ACCEPT' "$FAKE/iptables/INPUT"
printf '%s\n' "-A INPUT -i $B -j DROP" >> "$FAKE/iptables/INPUT"
run
check "DOCKER-USER" "$FAKE/iptables/DOCKER-USER" "$WANT_DU
-A DOCKER-USER -i docker0 -j ACCEPT"
check "INPUT" "$FAKE/iptables/INPUT" "$WANT_IN
-A INPUT -i docker0 -j ACCEPT"

echo "named private resolver is the only DNS accept"
new
CHARTER_JOB_UPSTREAM_DNS=192.168.1.53 CHARTER_JOB_UPSTREAM_DNS6=fd00::53 bash "$script" >/dev/null || { echo "  FAIL: dns run exited $?"; fails=$((fails+1)); }
check "DOCKER-USER first rule" <(head -1 "$FAKE/iptables/DOCKER-USER") "-A DOCKER-USER -i $B -d 192.168.1.53 -p udp --dport 53 -j ACCEPT"
check "ip6 DOCKER-USER first rule" <(head -1 "$FAKE/ip6tables/DOCKER-USER") "-A DOCKER-USER -i $B -d fd00::53 -p udp --dport 53 -j ACCEPT"
grep -qxF -- "-A DOCKER-USER -i $B -d fe80::/10 -j DROP" "$FAKE/ip6tables/DOCKER-USER" || { echo "  FAIL: ip6 link-local drop missing"; fails=$((fails+1)); }
grep -qxF -- "-A DOCKER-USER -i $B -d fc00::/7 -j DROP" "$FAKE/ip6tables/DOCKER-USER" || { echo "  FAIL: ip6 ULA drop missing"; fails=$((fails+1)); }

echo "bridge and gateway overrides"
new
CHARTER_JOB_BRIDGE=br-test CHARTER_JOB_GW=10.9.0.1 bash "$script" >/dev/null || { echo "  FAIL: override run exited $?"; fails=$((fails+1)); }
grep -qxF -- "-A DOCKER-USER -i br-test -d 169.254.0.0/16 -j DROP" "$FAKE/iptables/DOCKER-USER" || { echo "  FAIL: override bridge not used"; fails=$((fails+1)); }
grep -qxF -- "-A INPUT -i br-test -d 10.9.0.1 -p udp --dport 53 -j ACCEPT" "$FAKE/iptables/INPUT" || { echo "  FAIL: override gateway not used"; fails=$((fails+1)); }


echo "upstream DNS is refused while charter-job-egress is installed"
new; : > "$T/egress.service"
if CHARTER_JOB_EGRESS_UNIT="$T/egress.service" CHARTER_JOB_UPSTREAM_DNS=192.168.1.53 bash "$script" >/dev/null 2>&1; then echo "  FAIL: upstream DNS accepted beside charter-job-egress"; fails=$((fails+1)); fi
if CHARTER_JOB_EGRESS_UNIT="$T/egress.service" CHARTER_JOB_UPSTREAM_DNS6=fd00::53 bash "$script" >/dev/null 2>&1; then echo "  FAIL: upstream DNS6 accepted beside charter-job-egress"; fails=$((fails+1)); fi
CHARTER_JOB_EGRESS_UNIT="$T/egress.service" bash "$script" >/dev/null || { echo "  FAIL: egress without upstream DNS refused"; fails=$((fails+1)); }

echo "missing ip6tables fails closed on an IPv6 host, skips without IPv6"
new; mkdir -p "$T/bin-no6"
for c in bash sed grep basename mkdir touch cat mv rm awk; do ln -s "$(command -v "$c")" "$T/bin-no6/$c"; done
ln -s "$T/bin/fakeipt" "$T/bin-no6/iptables"; printf 'fe80::1 eth0\n' > "$T/if_inet6"
if PATH="$T/bin-no6" CHARTER_JOB_INET6_FILE="$T/if_inet6" bash "$script" >/dev/null 2>&1; then echo "  FAIL: no ip6tables on IPv6 host exited 0"; fails=$((fails+1)); fi
: > "$T/if_inet6"
PATH="$T/bin-no6" CHARTER_JOB_INET6_FILE="$T/if_inet6" bash "$script" >/dev/null || { echo "  FAIL: no ip6tables and no IPv6 refused"; fails=$((fails+1)); }

if [ "$fails" = 0 ]; then echo ok; else echo "$fails failure(s)"; exit 1; fi
