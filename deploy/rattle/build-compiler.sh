#!/usr/bin/env bash
# Builds Rattle's compiler from source on an x86-64 Linux server, proves one of Rattle's own programs with it,
# and records the commands that proof took. Takes hours. Run as an ordinary user, inside tmux:
#
#   deploy/rattle/build-compiler.sh /srv/rattle
#
# It installs nothing: it names what is missing and stops.
set -euo pipefail

# Pinned: Rattle is an unmaintained preview, so what we ship is what we checked. Move it on purpose.
COMMIT=3237c1496bb7566637d2bacf51c67d8c984d4e56
dir=${1:?usage: build-compiler.sh <empty or earlier folder>}

die() { echo "build-compiler: $*" >&2; exit 1; }
[ "$(uname -sm)" = "Linux x86_64" ] || die "Rattle builds on x86-64 Linux only"
grep -qw avx2 /proc/cpuinfo || die "this CPU has no AVX2"
for tool in git gcc rustup bazel sha256sum; do command -v "$tool" >/dev/null || die "$tool is missing"; done
mem_gib=$(awk '/^(MemTotal|SwapTotal):/ { s += $2 } END { print int(s / 1048576) }' /proc/meminfo)
# The README says 32 GiB; one outside build was reported to peak at 48.
[ "$mem_gib" -ge 48 ] || die "$mem_gib GiB of memory and swap: use 48 or more"
mkdir -p "$dir"
[ "$(df -Pk "$dir" | awk 'NR == 2 { print int($4 / 1048576) }')" -ge 60 ] || die "less than 60 GiB free under $dir"

src=$dir/src
if [ ! -d "$src/.git" ]; then
  git init -q "$src"
  git -C "$src" remote add origin https://github.com/anthropics/rattle.git
fi
git -C "$src" fetch -q --depth 1 origin "$COMMIT"
git -C "$src" checkout -q --detach "$COMMIT"
[ "$(git -C "$src" rev-parse HEAD)" = "$COMMIT" ] || die "the checkout is not $COMMIT"

if [ ! -x "$src/rattle/build/rattle" ]; then
  (cd "$src/antt" && rustup target add x86_64-unknown-linux-musl)
  (cd "$src/rattle" && time ./bootstrap.sh)
fi

out=$dir/evidence
mkdir -p "$out"
cd "$src/rattle"
sha256sum build/rattle | tee "$out/compiler.sha256"
# A proof of a program that copies its input, and the steps Bazel ran for it: jobs/rattle/driver replays these.
bazel build //tests/programs/cat
bazel aquery 'deps(//tests/programs/cat)' --output=text > "$out/cat.actions.txt"
bazel cquery //tests/programs/cat --output=files > "$out/cat.files.txt"
[ "$(echo hello | bazel run //tests/programs/cat 2>/dev/null)" = hello ] || die "the proved program did not copy its input"
echo "built and proved; evidence in $out"
