#!/bin/bash
# A check of the system pick in install-host.sh: the systems it takes (Ubuntu 24.04 and Debian 12, on
# amd64 and arm64), what each gets (Docker's ubuntu or debian repository, anon's suite, anon's version
# and the sha256 of its .deb for the suite and the architecture, anon-geoipdb's), and the line each other
# system or architecture stops with. No root, no apt, nothing installed: the constants, picks(), the
# architecture's pick and the die they call are read out of the script and run against written os-release
# files, with a fake dpkg naming the architecture. Needs Linux bash, beside install-host.sh:
#   bash install-host.test.sh
# Prints ok or exits 1.
# shellcheck disable=SC2016,SC2030,SC2031,SC2154
set -u
here="$(cd "$(dirname "$0")" && pwd)"
script="$here/install-host.sh"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin"
printf '#!/bin/sh\necho "$FAKE_ARCH"\n' > "$T/bin/dpkg"
chmod +x "$T/bin/dpkg"
# The constants, picks(), the architecture's pick, and the say and die they call, as the script
# defines them; nothing else of the script runs here.
eval "$(sed -n '/^ANON_[A-Za-z0-9_]*=/p; /^say() /p; /^die() /p; /^picks() {/,/^}/p' "$script")"
eval "arch_pick() { $(sed -n '/^arch=\$(dpkg --print-architecture)$/,/^esac$/p' "$script"); }"
fails=0

# os <id> <codename> <pretty name> <version id>: a written os-release, as the one picks() is given on a machine.
os() {
  printf 'PRETTY_NAME="%s"\nNAME="%s"\nID=%s\nVERSION_ID="%s"\nVERSION_CODENAME=%s\n' "$3" "$3" "$1" "${4:-}" "$2" > "$T/os-release"
}
# take <arch> <want: codename distro anon version anon sha256 geoipdb sha256> <label>: picks(), then the
# architecture's pick, as the script runs them one after the other.
take() {
  local out
  out=$(export FAKE_ARCH=$1 PATH="$T/bin:$PATH"; picks "$T/os-release" >/dev/null && arch_pick \
    && echo "$codename $distro $ANON_VERSION $ANON_DEB_SHA256 $ANON_GEOIPDB_SHA256")
  if [ "$out" = "$2" ]; then echo "  pass: $3"; else echo "  FAIL: $3, got: $out"; fails=$((fails + 1)); fi
}
# refuse <arch> <the line after "install-host: "> <label>
refuse() {
  local out rc
  out=$( { export FAKE_ARCH=$1 PATH="$T/bin:$PATH"; picks "$T/os-release" && arch_pick; } 2>&1 >/dev/null); rc=$?
  if [ "$rc" = 1 ] && [ "$out" = "install-host: $2" ]; then echo "  pass: $3"
  else echo "  FAIL: $3, exit $rc, got: $out"; fails=$((fails + 1)); fi
}
# uses <label> <a line the script has>: the repository lines take the suite from picks().
uses() {
  if grep -qF -- "$2" "$script"; then echo "  pass: $1"; else echo "  FAIL: $1 (no line with: $2)"; fails=$((fails + 1)); fi
}

# Ubuntu 24.04: what main pins today, unchanged.
N_V=0.4.11.1-live-1~noble+1 N_AMD=67d68c053d1f9eb4faa57e7f0275bc845b64a3db917b37ef18becfc98be37e1b
N_ARM=711d31f8701966a7b810bdb437601a821b038ef0d72059e37b148c2a50df324e N_GEO=74d3bf029e7190dbb74d630a7810fe6baf2ed1ee50cc1ba1f638a11118f77e4e
# Debian 12: the anon-live-bookworm suite's own pins.
B_V=0.4.11.1-live-1~d12.bookworm+1 B_AMD=a8898285c0d7ae46843232a44dd463247d1066069fdeb49d410e32b27452eada
B_ARM=3ac6e3b100be1fd44c7fbb48b4b80bc3cb7fef4bb5e383c57e9a7cdf348708c5 B_GEO=30105dee46be84f243ec4e747a7a1213edaaa0071ccb98bf012e3791f882ccf4

echo "== Ubuntu 24.04 (noble): Docker's ubuntu repository, anon-live-noble, the pins as before"
os ubuntu noble 'Ubuntu 24.04.5 LTS' 24.04
take amd64 "noble ubuntu $N_V $N_AMD $N_GEO" "noble amd64"
take arm64 "noble ubuntu $N_V $N_ARM $N_GEO" "noble arm64"

echo "== Debian 12 (bookworm): Docker's debian repository, anon-live-bookworm, its own pins"
os debian bookworm 'Debian GNU/Linux 12 (bookworm)' 12
take amd64 "bookworm debian $B_V $B_AMD $B_GEO" "bookworm amd64"
take arm64 "bookworm debian $B_V $B_ARM $B_GEO" "bookworm arm64"

echo "== picks() says what it took (the line the install log starts with)"
want="install-host: Debian GNU/Linux 12 (bookworm): Docker's debian repository, anon-live-bookworm, anon $B_V"
got=$(PATH="$T/bin:$PATH" picks "$T/os-release" 2>&1)
if [ "$got" = "$want" ]; then echo "  pass: $got"; else echo "  FAIL: got: $got"; fails=$((fails + 1)); fi

echo "== one pin per suite and architecture: the four anon .deb pins and the two geoipdb pins differ"
set -- "$N_AMD" "$N_ARM" "$B_AMD" "$B_ARM"
if [ "$(printf '%s\n' "$@" | sort -u | wc -l)" = 4 ] && [ "$N_GEO" != "$B_GEO" ]; then echo "  pass: 4 + 2 distinct pins"
else echo "  FAIL: pins collide"; fails=$((fails + 1)); fi

echo "== any other system is refused, by name"
os debian trixie 'Debian GNU/Linux 13 (trixie)' 13
refuse amd64 "made for Ubuntu 24.04 (noble) and Debian 12 (bookworm), this is Debian GNU/Linux 13 (trixie)" "Debian 13"
os ubuntu jammy 'Ubuntu 22.04.5 LTS' 22.04
refuse amd64 "made for Ubuntu 24.04 (noble) and Debian 12 (bookworm), this is Ubuntu 22.04.5 LTS" "Ubuntu 22.04"
os rocky "" "Rocky Linux 9.5"
refuse amd64 "made for Ubuntu 24.04 (noble) and Debian 12 (bookworm), this is Rocky Linux 9.5" "Rocky Linux"

echo "== any other architecture is refused, on both systems"
os ubuntu noble 'Ubuntu 24.04.5 LTS' 24.04
refuse s390x "made for amd64 and arm64, this is s390x" "noble s390x"
os debian bookworm 'Debian GNU/Linux 12 (bookworm)' 12
refuse ppc64el "made for amd64 and arm64, this is ppc64el" "bookworm ppc64el"

echo "== the repository lines take their suite from picks(), nothing names one"
uses 'Docker: repository, suite and key from picks()' '"download.docker.com/linux/$distro" "$codename stable"'
uses 'Docker: its key from picks()' 'https://download.docker.com/linux/$distro/gpg'
uses "anon: its suite from picks()" 'deb.en.anyone.tech "anon-live-$codename main"'
if grep -v '^[[:space:]]*#' "$script" | grep -q -e 'linux/ubuntu ' -e '"noble stable"' -e 'anon-live-noble'; then
  echo "  FAIL: a line still names noble's repository or suite"; fails=$((fails + 1))
else echo "  pass: no line names noble's repository or suite"; fi

echo
if [ "$fails" = 0 ]; then echo ok; else echo "FAILED: $fails"; exit 1; fi
