#!/bin/bash
# Tests for install-host.sh, of the parts that need no root and change nothing on the machine, on stand-ins
# for what they would call. Beside install-host.sh:
#   bash deploy/host/install-host.test.sh
# Two parts, each printing PASS and FAIL lines; the file exits 1 when one failed.
# 1. `install-host.sh images`, on a stand-in for docker; the job-bridge gate; and that no unit docker needs
#    is restarted or stopped.
# 2. The system pick: the systems it takes (Ubuntu 24.04 and Debian 12, on amd64 and arm64), what each gets
#    (Docker's ubuntu or debian repository, anon's suite, anon's version and the sha256 of its .deb for the
#    suite and the architecture, anon-geoipdb's), and the line each other system or architecture stops with.
#    The constants, picks(), the architecture's pick and the die they call are read out of the script and run
#    against written os-release files, with a stand-in for dpkg naming the architecture.
# shellcheck disable=SC2016,SC2030,SC2031,SC2154
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
script="$here/install-host.sh"
SCRATCH="$(mktemp -d)" || exit 1
T="$(mktemp -d)" || exit 1
trap 'rm -rf "${SCRATCH:?}" "${T:?}"' EXIT
export SCRATCH
fails=0

echo "== install-host.sh images, on a stand-in for docker"
mkdir -p "$SCRATCH"/{bin,images}
cat > "$SCRATCH/bin/docker" <<'X'
#!/bin/bash
echo "$*" >> "$SCRATCH/calls"
case "$1" in
  image) [ -e "$SCRATCH/images/${3//\//_}" ] ;;
  build) while [ $# -gt 0 ]; do [ "$1" = -t ] && name=$2; shift; done; [ ! -e "$SCRATCH/no-$name" ] && touch "$SCRATCH/images/$name" ;;
  pull) touch "$SCRATCH/images/${!#}" ;;
esac
X
chmod +x "$SCRATCH/bin/docker"
run() { : > "$SCRATCH/calls"; printf 'CHARTER_MAX_HOMES=1\nCHARTER_ALLOW_IMAGES="%s"\n' "$1" > "$SCRATCH/env"; out="$(PATH="$SCRATCH/bin:$PATH" CHARTER_ENV_FILE="$SCRATCH/env" bash "$here/install-host.sh" images 2>&1)"; rc=$?; }
# expect <name> <exit> <the calls other than questions> <text>
expect() {
  local calls; calls="$(grep -v '^image' "$SCRATCH/calls" | sed "s|$(cd "$here/../.." && pwd)|.|g" | tr '\n' ';')"
  if [ "$rc" = "$2" ] && [ "$calls" = "$3" ] && grep -q -- "$4" <<<"$out"; then echo "PASS $1"; else echo "FAIL $1: exit $rc, $calls: $out"; fails=1; fi
}
run 'charter-job-python, charter-home,python:3.13-slim'
expect 'it builds ours and pulls others' 0 'build -q --network host -t charter-disk ./jobs/disk;build -q --network host -t charter-job-python ./jobs/python;build -q --network host -t charter-home ./jobs/home;pull -q python:3.13-slim;' 'all there'
run 'charter-job-python,charter-home'; expect 'what is there is left as it is' 0 '' 'all there'
run 'charter-job-python,charter-rattle-home'; expect 'one that needs more says how, and nothing of ours is pulled' 1 '' 'charter-rattle-home.*docs/ops.md'
touch "$SCRATCH/no-charter-job-fetch"; run 'charter-job-fetch'; expect 'a build that fails' 1 'build -q --network host -t charter-job-fetch ./jobs/fetch;' 'charter-job-fetch'
out="$(PATH="$SCRATCH/bin:$PATH" CHARTER_ENV_FILE="$SCRATCH/none" bash "$here/install-host.sh" images 2>&1)"; rc=$?; : > "$SCRATCH/calls"
expect 'no env file: it says which' 1 '' "no env file $SCRATCH/none.*CHARTER_ENV_FILE"

# The job-bridge gate: only charter-<32 hex> is a job; any other charter-* name is foreign.
out="$(printf 'charter-0123456789abcdef0123456789abcdef\ncharter-caddy\ncharter-xyz\nredis\n' | bash "$here/install-host.sh" job-bridge-foreign 2>&1)"; rc=$?
if [ "$rc" = 0 ] && [ "$out" = "$(printf 'charter-caddy\ncharter-xyz\nredis')" ]; then echo "PASS job-bridge-foreign"; else echo "FAIL job-bridge-foreign: exit $rc: $out"; fails=1; fi

# docker Requires these units: a restart or stop of one restarts or stops docker, and every home with it.
bad=''
for unit in $(grep -l '^RequiredBy=.*docker.service' "$here"/*.service); do
  name="$(basename "$unit" .service)"
  bad+="$(grep -nE "^[^#]*systemctl[^#;|&]* (restart|try-restart|reload-or-restart|stop)[^#;|&]* $name(\.service)?([^a-z-]|$)" "$here"/install-*.sh)"
done
if [ -z "$bad" ]; then echo 'PASS no unit that docker needs is restarted or stopped'; else echo "FAIL this restarts docker: $bad"; fails=1; fi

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

if [ "$fails" = 0 ]; then echo ok; else echo "FAILED: $fails"; exit 1; fi
