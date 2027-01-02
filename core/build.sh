#!/usr/bin/env bash
# Proves charter-core, checks that broken versions of it are refused, and writes bin/. Run it on the Rattle server,
# from a copy of this folder (README.md):
#
#   core/build.sh
#
# It proves inside the image charter-job-rattle (deploy/rattle/build-image.sh), with no network.
set -euo pipefail
cd "$(dirname "$0")"

# The compiler that is allowed to build this. Move both together, with deploy/rattle/build-compiler.sh.
RATTLE=3237c1496bb7566637d2bacf51c67d8c984d4e56
COMPILER=f33002fbf311d44a0c1d4df229dbcbed5bdb06e401a992fb12f615fdc35747e0
image=${CHARTER_RATTLE_IMAGE:-charter-job-rattle}

die() { echo "core/build: $*" >&2; exit 1; }
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT

compiler=$(docker run --rm --network none --entrypoint sha256sum "$image" /opt/rattle/root/rattle | cut -d' ' -f1)
[ "$compiler" = "$COMPILER" ] || die "the image has another compiler: $compiler"

# prove <name> <crate>: Rattle's report in $work/<name>.log, the program in $work/<name>/program.
prove() {
  mkdir -p "$work/$1"
  chmod 755 "$work"; chmod 777 "$work/$1"
  docker run --rm --name "charter-core-$1" --network none --memory 4g --cpus 4 \
    -v "$2:/crate:ro" -v "$work/$1:/out" --entrypoint python3 "$image" \
    /opt/rattle/driver /crate prove /out >"$work/$1.log" 2>&1
}

copy() { mkdir -p "$1"; cp -R src specs proofs "$1/"; chmod -R a+rX "$1"; }

copy "$work/crate"
prove good "$work/crate" || { cat "$work/good.log"; die "the proof failed"; }
[ ! -s "$work/good/axioms" ] || die "the proof uses axioms"
echo "proved"
prove again "$work/crate"
cmp "$work/good/program" "$work/again/program" || die "two builds differ"
echo "two builds are the same"

# swap <name> <file> <old> <new>: that file with one piece of text replaced, which must be there exactly once.
swap() {
  copy "$work/$1-crate"
  python3 - "$work/$1-crate/$2" "$3" "$4" <<'PY'
import sys
path, old, new = sys.argv[1:]
text = open(path, encoding='utf-8').read()
if text.count(old) != 1:
    sys.exit(f'{text.count(old)} places have: {old}')
open(path, 'w', encoding='utf-8').write(text.replace(old, new))
PY
}

# refused <name> <what the report must say> <file> <old> <new>: the change must fail for that reason, and give no program.
refused() {
  swap "$1" "$3" "$4" "$5"
  if prove "$1" "$work/$1-crate"; then die "$1 was proved"; fi
  [ ! -e "$work/$1/program" ] || die "$1 left a program"
  grep -qF -- "$2" "$work/$1.log" || { cat "$work/$1.log"; die "$1 was refused, but its report does not say: $2"; }
  echo "refused: $1"
}

# as_many <command>...: runs it beside the others, three at a time (12 CPUs and 12 GB). One that fails ends the build.
running=0
as_many() {
  if [ "$running" -ge 3 ]; then wait -n; running=$((running - 1)); fi
  ("$@") &
  running=$((running + 1))
}

goals() { echo "error: \`$1\` has goals that its tactic doesn't prove"; }

# An edit that changes nothing still proves, so the ones below are refused for what they change.
swap harmless src/rules/tick.rt 'if ask.charged > booked {' 'if booked < ask.charged {'
prove harmless "$work/harmless-crate" || { cat "$work/harmless.log"; die "a harmless edit was refused"; }
echo "proved: a harmless edit"

as_many refused theft-2026-12-15 "$(goals rules-tick-decide)" src/rules/tick.rt 'if ask.charged > booked {' 'if ask.charged > booked && false {'
as_many refused one-over-the-price "$(goals rules-tick-decide)" src/rules/tick.rt 'ask.amount > ask.price' 'ask.amount - 1 > ask.price'
as_many refused signs-the-unreadable "$(goals unreadable)" src/main.rt 'out.extend_from_slice(b"1 0 no unreadable\n");' 'out.extend_from_slice(b"1 0 sign 1\n");'
as_many refused another-voucher "$(goals rules-tick-decide)" src/rules/tick.rt 'Verdict::Sign(ask.charged + ask.amount)' 'Verdict::Sign(ask.charged)'
as_many refused leading-zeros "$(goals longer)" src/main.rt 'if n == 0 || n > ' 'if n > '
as_many refused hides-a-failure proofs/Lib.antt src/main.rt 'Err(_) => 1,' 'Err(_) => 0,'
# A kind 1 answer that says it is of kind 2.
as_many refused answers-another-kind "$(goals answer_tick)" src/main.rt 'out.extend_from_slice(b"1 ");' 'out.extend_from_slice(b"2 ");'
as_many refused answers-what-it-did-not-read proofs/Lib.antt src/main.rt 'buffer.split_at(count).0' 'buffer.split_at(count).1'
# Kind 2: a second price for one tick, from another channel; a part signed again counted twice; a tick after a later one.
as_many refused two-prices-one-tick "$(goals rules-ranges-decide)" src/rules/ranges.rt 'if elsewhere + owned > price {' 'if owned > price {'
as_many refused forgets-the-overlap "$(goals rules-ranges-left_of)" src/rules/ranges.rt 'let kept = size - overlap;' 'let kept = size;'
as_many refused takes-a-late-tick "$(goals rules-ranges-decide)" src/rules/ranges.rt 'if late != 0 {' 'if late != 0 && false {'
# Kind 3: a deposit that leaves itself out of its standing's total; a second deposit to a host that holds exactly one.
as_many refused over-the-tier-cap "$(goals rules-deposit-decide)" src/rules/deposit.rt 'if tier + deposit > cap {' 'if tier > cap {'
as_many refused second-deposit-one-host "$(goals rules-deposit-decide)" src/rules/deposit.rt 'if locked >= deposit {' 'if locked > deposit {'
# Kind 4: a loss to a timeout weighed against the cap without what the day has spent already.
as_many refused forgets-the-days-spend "$(goals rules-timeout-decide)" src/rules/timeout.rt 'if spent + lost > cap {' 'if lost > cap {'
# Kind 5: a grant's day weighed without what it would pay now; a day cap that wraps past 64 bits.
as_many refused forgets-the-cost "$(goals rules-grant-day_cap)" src/rules/grant.rt 'let Some(twice) = (spent + cost).checked_mul(2)' 'let Some(twice) = spent.checked_mul(2)'
as_many refused wraps-the-day "$(goals rules-grant-day_cap)" src/rules/grant.rt 'let Some(day) = price.checked_mul(3) else { return Granted::GrantBig; };' 'let day = price.wrapping_mul(3);'
# Kind 6: a balance weighed against the hours without the tenth more.
as_many refused forgets-the-margin "$(goals rules-grant-commitment)" src/rules/grant.rt 'let Some(owe) = cost.checked_mul(11)' 'let Some(owe) = cost.checked_mul(10)'
# Kind 7: a pull past what the permission has left; a pull that does not make the tick.
as_many refused pulls-past-the-permission "$(goals rules-pull-decide)" src/rules/pull.rt 'if remaining < want {' 'if remaining < want && false {'
as_many refused pulls-short-of-a-tick "$(goals rules-pull-decide)" src/rules/pull.rt 'if remaining < tick - credit {' 'if remaining < tick - credit && false {'
# Kind 8: a payout past the day's cap; one under the minimum; one that leaves the wallet less than its float.
as_many refused pays-past-the-cap "$(goals rules-payout-decide)" src/rules/payout.rt 'let amount = if owed < left { owed } else { left };' 'let amount = owed;'
as_many refused pays-under-the-minimum "$(goals rules-payout-decide)" src/rules/payout.rt 'if amount == 0 || amount < min {' 'if amount == 0 {'
as_many refused spends-the-float "$(goals rules-payout-decide)" src/rules/payout.rt 'if balance < keep || balance - keep < amount {' 'if balance < amount {'
# Kind 9: a sweep that takes the float; one that takes what referrers are owed; one of nothing.
as_many refused sweeps-the-float "$(goals rules-sweep-decide)" src/rules/sweep.rt 'let held = keep + reserve;' 'let held = reserve;'
as_many refused sweeps-what-is-owed "$(goals rules-sweep-decide)" src/rules/sweep.rt 'let held = keep + reserve;' 'let held = keep;'
as_many refused sweeps-nothing "$(goals rules-sweep-decide)" src/rules/sweep.rt 'if balance <= held {' 'if balance < held {'
# Kind 10: a tick credited twice over; a sleeping home's tick credited at the awake rate.
as_many refused credits-two-intervals "$(goals rules-paid-decide)" src/rules/paid.rt 'let Some(add) = interval.checked_mul(rate) else { return Credited::UntilBig; };' 'let Some(once) = interval.checked_mul(rate) else { return Credited::UntilBig; }; let Some(add) = once.checked_mul(2) else { return Credited::UntilBig; };'
as_many refused sleeps-at-the-awake-rate "$(goals rules-paid-decide)" src/rules/paid.rt 'let Some(add) = interval.checked_mul(rate) else { return Credited::UntilBig; };' 'let Some(add) = interval.checked_mul(1) else { return Credited::UntilBig; };'
# Kind 11: a host charged past its deposit that hides another's risk; a piece that drops the hosts counted before it.
as_many refused hides-another-hosts-risk "$(goals rules-risk-total_of)" src/rules/risk.rt 'let risk = if deposited > charged { deposited - charged } else { 0 };' 'let risk = deposited.wrapping_sub(charged);'
as_many refused forgets-the-hosts-before "$(goals rules-risk-total_of)" src/rules/risk.rt 'let mut sum: u64 = before;' 'let mut sum: u64 = 0;'
# Kind 12: a refund while the permission can be pulled from; a second one; one of another amount.
as_many refused refunds-while-open "$(goals rules-refund-decide)" src/rules/refund.rt 'if closed != 1 {' 'if closed != 1 && false {'
as_many refused refunds-twice "$(goals rules-refund-decide)" src/rules/refund.rt 'if sent != 0 {' 'if sent != 0 && false {'
as_many refused refunds-too-little "$(goals rules-refund-decide)" src/rules/refund.rt 'Refunded::Refund(credit)' 'Refunded::Refund(credit - 1)'
# Kind 13: a host's early time shown as it is; one interval less than was paid for; a host's later time hidden.
as_many refused shows-an-early-time "$(goals rules-floor-decide)" src/rules/floor.rt 'if said > floor {' 'if said > 0 {'
as_many refused forgets-a-tick "$(goals rules-floor-decide)" src/rules/floor.rt 'Shown::Show(floor)' 'Shown::Show(floor - interval)'
as_many refused hides-a-later-time "$(goals rules-floor-decide)" src/rules/floor.rt 'return Shown::Show(said);' 'return Shown::Show(floor);'
# And of a home that sleeps: its awake hours counted as asleep; the time after its last wake counted; an hour asleep that costs
# nothing; the sleep left out; what is left stretched for a home that is awake, and not enough for one asleep; two numbers swapped.
as_many refused sleeps-through-its-wakes "$(goals rules-floor-stretch)" src/rules/floor.rt '.checked_mul(every - awake)' '.checked_mul(every)'
as_many refused sleeps-past-its-wake "$(goals rules-floor-stretch)" src/rules/floor.rt 'return Some(first);' 'return Some(now - since);'
as_many refused sleeps-for-nothing "$(goals rules-floor-decide)" src/rules/floor.rt 'let more = saved / 12;' 'let more = saved / 11;'
as_many refused forgets-the-sleep "$(goals rules-floor-decide)" src/rules/floor.rt 'let more = saved / 12;' 'let more = 0;'
as_many refused stretches-an-awake-hour "$(goals rules-floor-decide)" src/rules/floor.rt 'if resting != 0 && end > now {' 'if end > now {'
as_many refused stretches-too-little "$(goals rules-floor-decide)" src/rules/floor.rt '(end - now).checked_mul(12)' '(end - now).checked_mul(11)'
as_many refused reads-another-number proofs/Lib.antt src/main.rt 'field(numbers, 5), field(numbers, 6)' 'field(numbers, 6), field(numbers, 5)'
# The worked examples and the written-out claim are checked too.
as_many refused a-false-example proofs/Guarantee.antt proofs/Guarantee.antt 'bytes "1 7 sign 55000\n"' 'bytes "1 7 sign 55001\n"'

while [ "$running" -gt 0 ]; do wait -n; running=$((running - 1)); done

mkdir -p bin
install -m 755 "$work/good/program" bin/charter-core
# src/door/core-shadow.test.ts checks this file against the source and the program.
cat >bin/built.json <<JSON
{
  "rattle": "$RATTLE",
  "compiler": "$compiler",
  "source": "$(find src specs proofs -type f | LC_ALL=C sort | xargs sha256sum | sha256sum | cut -d' ' -f1)",
  "program": "$(sha256sum bin/charter-core | cut -d' ' -f1)"
}
JSON
cat bin/built.json
