#!/usr/bin/env bash
# Checks what a host may say in CHARTER_RATTLE, on the host itself and in the sandbox its renters get.
#
#   deploy/rattle/check.sh run <program>    a compiled Rattle program that copies stdin to stdout
#   deploy/rattle/check.sh prove            the charter-job-rattle image, with no network
#
# Passing is the condition for setting the word. It opens no lease and pays nothing.
set -euo pipefail

die() { echo "check: FAILED: $*" >&2; exit 1; }
box=(docker run --rm -i --runtime "${CHARTER_RUNTIME:-runsc}" --network none --read-only --cap-drop ALL
  --security-opt no-new-privileges --pids-limit 1024)
[ "$(uname -m)" = x86_64 ] || die "Rattle programs are x86-64 only"
grep -qw avx2 /proc/cpuinfo || die "this CPU has no AVX2"

case ${1:-} in
  run)
    program=$(realpath "${2:?usage: check.sh run <program>}")
    got=$(echo hello | "${box[@]}" --memory 1024m --cpus 1 --entrypoint /program \
      -v "$program:/program:ro" "${CHARTER_HOME_IMAGE:-charter-home}") || die "the program did not run in a home's sandbox"
    [ "$got" = hello ] || die "the program answered '$got'"
    ;;
  prove)
    work=$(mktemp -d)
    trap 'rm -rf "$work"' EXIT
    # job <what is expected> <what two() claims to return>: the same crate and proof each time, so only the claim
    # decides. The false one must not be called proved, and must fail on its own goal and not on something else.
    job() {
      out=$(mktemp -d -p "$work")
      chmod 777 "$out"
      "${box[@]}" --memory "${CHARTER_JOB_MEMORY_MIB:-4096}m" --memory-swap "${CHARTER_JOB_MEMORY_MIB:-4096}m" \
        --cpus "${CHARTER_JOB_CPU:-4}" --tmpfs /tmp:size=4g,exec -v "$out:/out" -e PROVE=1 \
        -e "FILES=$(python3 -c 'import json, sys; print(json.dumps({"src/main.rt": sys.argv[1], "proofs/Lib.antt": sys.argv[2]}))' \
          "fn two() -> u8
    ensures { result ≡ $2 }
{
    2
}

fn main() {
    two();
}
" "pub from Rattle.core.specs.Lemmas.Auto use auto as default_tactic
")" charter-job-rattle || die "the job wrapper failed: $(cat "$out/error.txt" 2>/dev/null)"
      python3 -c 'import json, sys; r = json.load(open(sys.argv[1])); print(r["log"], file=sys.stderr)
want, claim = sys.argv[2:]
ok = r["status"] == want and (want == "proved" and r["run"]["exitCode"] == 0 or want == "failed" and f"result ≡ {claim}" in r["log"])
sys.exit(0 if ok else "the job said " + r["status"])' "$out/result.json" "$1" "$2" || die "expected $1 for a claim of $2"
    }
    job proved 2
    job failed 3
    ;;
  *) die "usage: check.sh run <program> | prove" ;;
esac
echo "check: $1 passed"
