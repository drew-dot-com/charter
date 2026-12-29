# charter-core

Answers several kinds of question; today thirteen: what the door may sign for one tick (kind 1), whether one more voucher
keeps a tick at one price over all of a host's channels (kind 2), how much the door deposits into a host's channel
(kind 3), whether a deposit lost to a timeout stays inside the day's cap (kind 4), and for the grant fund whether a grant's
spend today stays inside its day cap (kind 5) and whether its balance covers a new grant (kind 6), and for the allowance
biller how much it pulls from a person's spend permission (kind 7), and for the door what one referral payout may send
(kind 8) and how much the daily sweep sends (kind 9), for a host the paid time after a paid tick (kind 10), for the door what it has at risk with its hosts (kind 11), and for the
allowance biller what it sends back when an allowance ends (kind 12), and for the door the paid time a payer is shown (kind 13). A small [Rattle](https://github.com/anthropics/rattle)
program: a service writes a question on a line, and it writes the answer on a line. The first number of a line is its kind,
and a kind it has no rule for is answered `1 0 no unreadable`, as is any line it cannot read or over 512 bytes.
Services ask it through `src/core/client.ts`, whose `RULES` (`src/core/rules.ts`) lists each kind: the door asks kinds 1 to 4, 8, 9, 11 and 13, the
grant fund runs its own copy and asks kinds 5 and 6, the allowance biller its own and asks kinds 7 and 12, and a host its own and asks
kind 10 (`src/core/service.ts`).

```
$ printf '1 7 5000 5000 50000 50000 0\n1 8 5000 5000 50000 55000 0\n' | core/bin/charter-core
1 7 sign 55000
1 8 no charged
$ printf '2 9 5000 0 50000 55000 0 0\n2 10 5000 0 60000 65000 0 1 50000 55000\n' | core/bin/charter-core
2 9 take 5000
2 10 no price
$ printf '3 11 100000 1000000 900000 0\n3 12 100000 1000000 100000 100000\n' | core/bin/charter-core
3 11 give 100000
3 12 no host
$ printf '4 13 95000 5000 100000\n4 14 95001 5000 100000\n' | core/bin/charter-core
4 13 ok
4 14 no cap
$ printf '5 15 245000 1 7000 7000\n6 16 6467999 840 7000\n' | core/bin/charter-core
5 15 ok
6 16 no cap
$ printf '7 17 0 7000 5208000\n7 18 0 7000 6999\n' | core/bin/charter-core
7 17 pull 168000
7 18 pull 0
$ printf '8 19 200000 5000000 100000 100000000 5000000\n8 20 200000 5000000 100000 5199999 5000000\n' | core/bin/charter-core
8 19 pay 200000
8 20 no short
$ printf '9 21 40000000 15000000 3000000\n9 22 15000000 15000000 0\n' | core/bin/charter-core
9 21 send 22000000
9 22 no nothing
$ printf '10 23 1000 3600000 12\n10 24 1000 3600000 0\n' | core/bin/charter-core
10 23 until 43201000
10 24 no rate
$ printf '11 25 0 500000 13000 5000 9000\n12 26 161000 1 0\n12 27 161000 1 1\n' | core/bin/charter-core
11 25 risk 487000
12 26 refund 161000
12 27 no sent
```

The numbers of kind 1 are: kind, id, price, amount asked, charged when this tick first signed, charged now, highest voucher booked
without an answer. The second line is the theft of 2026-12-15. The numbers of kind 2 are: kind, id, price, what the tick owns in
the host's other channels, the most a voucher on this channel is signed on top of, the voucher, 1 when a later tick of the
lease is on record, the number of the tick's parts of this channel, and each part's from and to. The last line is a second
price for a tick that owns (50000, 55000] already. It answers `take <what the tick then owns here>`, or `no late`, `no price`,
`no order`, `no many` (over 8 parts) or `no too_big`. The numbers of kind 3 are: kind, id, the deposit for the host's standing
(passed a probe, or not), that standing's cap, what the door has at risk with all hosts of that standing, and what it has at
risk with this host. It answers `give <deposit>`, or `no host` (the host has a deposit at risk already, as in the last line),
`no cap` or `no too_big`. The numbers of kind 4 are: kind, id, what deposits lost to timeouts have cost the door so far
that UTC day, what this one may have cost, and the day's cap. It answers `ok`, `no cap` or `no too_big`. The numbers of kind 5
are: kind, id, what the fund has paid on the grant so far that UTC day, the live grants the cap is for (the fund sends 1), the
tick, and what it would pay now; it answers `ok`, `no cap` (past `live` x 24 x tick x 1.5), `no input` (no live grant or no
price) or `no too_big`. The numbers of kind 6 are: kind, id, the fund's balance, the hours it has promised (every live grant's
hours left and 720 for the new one, counted by the fund) and the tick; it answers `ok`, `no cap` (the balance does not cover
the hours at the tick with a tenth more), `no input` (no price) or `no too_big`. In kinds 5 and 6 every step of every product
must fit in 64 bits, or the answer is `no too_big`. The numbers of kind 7 are: kind, id, the credit the biller holds for the
allowance, the tick, and what the permission has left this period (sent as 2^64 - 1 when it has more). It answers
`pull <amount>` (0 when the credit covers a tick, or when what is left does not make one) or `no too_big` (24 x tick past 64
bits). The numbers of kind 8 are: kind, id, what the referrer is owed, what the day's cap on payouts has left (at least 0),
the least a payout may be, the wallet's balance as re-read before the send, and what the wallet must keep. It answers
`pay <amount>` (the lesser of what is owed and what the cap has left), `no min` (that is nothing or under the least) or
`no short` (the wallet would keep less). The numbers of kind 9 are: kind, id, the wallet's balance, the float it keeps, and
what referrers are owed, which stays in the wallet too. It answers `send <amount>` (the balance less the other two),
`no nothing` (the balance is at or under them) or `no too_big` (the two together past 64 bits). The numbers of kind 10 are:
kind, id, the lease's paid time so far (or the time of its first tick), the interval in milliseconds, and the hours one paid
hour lasts at the rate in force (1 awake, 12 asleep). It answers `until <paid time>` (the paid time plus the interval times
the rate), `no rate` (the rate is 0) or `no too_big` (the product or the sum past 64 bits). The numbers of kind 11 are:
kind, id, the total of the hosts counted before, and for each host counted now what the door has deposited with it and not
withdrawn, and what it has charged. It answers `risk <total>`, where a host that has charged more counts as 0, or `no too_big`.
The numbers of kind 12 are: kind, id, the credit the biller holds, 1 when the permission is closed, and 0 when no refund is
out whose outcome is not known. It answers `refund <credit>`, `no open`, `no sent` or `no nothing` (no credit). The numbers of kind 13 are:
kind, id, when the door opened the lease, the interval in milliseconds, the ticks the door has paid the host on it, how long the home
slept before the sleep being counted, when that sleep began, its first wake, the period of its schedule and the awake part of it (0 for
each that there is none of), the time now, 1 when the home is shown asleep, and the paid time the host names (0 for none). It answers
`show <time>` or `no too_big` (a product or a sum past 64 bits). The time is the later of the host's and the door's: the opening, plus the
interval times the ticks, plus eleven twelfths of the time asleep, and when the home is shown asleep what is left of that lasts twelve
times as long. It runs on x86-64 Linux with AVX2
only.

| Path | What it is |
|---|---|
| `src/main.rt` | The program and its contracts: it reads a line, and its kind says which rule answers |
| `src/rules/` | A rule for each kind, and its contracts. `tick.rt` is kind 1, `ranges.rt` kind 2, `deposit.rt` kind 3, `timeout.rt` kind 4, `grant.rt` kinds 5 and 6, `pull.rt` kind 7, `payout.rt` kind 8, `sweep.rt` kind 9, `paid.rt` kind 10, `risk.rt` kind 11, `refund.rt` kind 12, `floor.rt` kind 13 |
| `specs/` | What the contracts mean. **To know what is promised, read these.** `specs/Tick.antt` is kind 1's rule, `specs/Ranges.antt` kind 2's, `specs/Deposit.antt` kind 3's, `specs/Timeout.antt` kind 4's, `specs/Grant.antt` kinds 5 and 6, `specs/Pull.antt` kind 7, `specs/Payout.antt` kind 8, `specs/Sweep.antt` kind 9, `specs/Paid.antt` kind 10, `specs/Risk.antt` kind 11, `specs/Refund.antt` kind 12, `specs/Floor.antt` kind 13. |
| `proofs/` | Why it holds. Rattle checks these, so you need not. `Guarantee.antt` has worked examples. |
| `bin/` | The proved program, and what it was built from |
| `build.sh` | Proves it, checks that broken versions are refused, and writes `bin/` |

**What Rattle checked:** whatever it is sent, every byte that this program writes is part of the right answer to a line that
it read, in order; it asks for no more input while it owes an answer; its own code does nothing but read its input and
write its output; no voucher it allows is over `max(start, unanswered) + price` (kind 1); and given the numbers it is sent,
it answers `take` only when no later tick is on record, the tick's parts are well ordered and at most 8, and what the tick
then owns, with what it owns elsewhere, is at most its price (kind 2); and given the numbers it is sent, it answers `give` only
when this host has less than one deposit at risk and the standing's total with the deposit is at most its cap, and the amount
is that deposit (kind 3); and given the numbers it is sent, it answers `ok` only when the day's losses to timeouts with
this one are at most the cap (kind 4); and given the numbers it is sent, it answers `ok` only when the grant's spend that day
with this cost, times two, is at most `live` x 24 x tick x 3 (kind 5), and only when the balance times ten is at least the
hours times the tick times eleven (kind 6); and given the numbers it is sent, every pull it answers is at most what the
permission has left, at most 24 ticks, and when it is more than 0 leaves the credit with at least a tick (kind 7); and given
the numbers it is sent, every payout it answers is more than 0, at least the least, at most what is owed and what the day's
cap has left, and with what the wallet must keep at most the balance (kind 8); and given the numbers it is sent, every sweep
it answers is more than 0 and, with the float and what is owed, exactly the balance (kind 9); and given the numbers it is
sent, it answers `until` only when the rate is more than 0, and then with exactly the paid time plus the interval times the
rate (kind 10); and given the numbers it is sent, every total it answers is exactly the total before and, for each host, its
deposits less its charges or 0 (kind 11); and given the numbers it is sent, it answers `refund` only when the permission is
closed and no refund is out, and then with exactly the credit, more than 0 (kind 12); and given the numbers it is sent,
every paid time it answers is at least the opening plus one interval for each tick and eleven twelfths of the time asleep, with what
is left stretched twelve times while the home is shown asleep, and at least what the host named (kind 13).

**What that does not say:** that the process makes only those system calls, since Rattle's runtime makes its own to start, to get
memory and to exit; that the door sends true numbers, or obeys; that the door's book of which tick owns each part
(`src/door/tick-ranges.ts`, `ticks.json`) is kept truly, or that the totals it sends are its sums, which is TypeScript, tested and not
proved; that what the door has at risk with a host or a standing (`capitalAllocator`, the capital book) is true, or the day's losses to
timeouts in the ledger; that what the fund has paid on a grant that day (its `state.json`), its balance (read from the chain),
or the hours it counts for its live grants are true; that the biller's credit (its `state.json`) or what the chain says a
permission has left are true; that what a referrer is owed (the referral store), what the day's payouts have taken (the
payout log) or the wallet's balance (read from the chain) are true, or which address is paid, or swept to; that the paid time,
interval and rate a host sends are those of its lease (TypeScript reads them from its own lease record), or what the door does
with a tick the host held back; that the program is fast, or answers at all; or that
Rattle, a research preview, has no bugs. See `docs/superpowers/specs/2026-12-21-charter-core-design.md`.

## Changing it

`src/door/tick-voucher.ts` (kind 1), `src/door/tick-range-rule.ts` (kind 2), `src/door/deposit-rule.ts` (kinds 3 and 4) and
`src/fund/grant-rule.ts` (kinds 5 and 6), `src/allow/pull-rule.ts` (kind 7), `src/door/payout-rule.ts` (kind 8), `sweepAmount` in `src/door/sweep.ts` (kind 9) and
`paidThroughAfter` in `src/lease.ts` with `src/host/paid-rule.ts` (kind 10), `src/door/risk-rule.ts` (kind 11) and
`src/allow/refund-rule.ts` (kind 12) and `src/door/floor-rule.ts` (kind 13) hold the same rules: change both sides. The program is proved on the Rattle server, in a minute or two:

```sh
tar cf - --exclude bin core | ssh root@<server> 'rm -rf /root/charter-core/core && mkdir -p /root/charter-core && tar xf - -C /root/charter-core && /root/charter-core/core/build.sh'
scp 'root@<server>:/root/charter-core/core/bin/*' core/bin/
```

A test fails when `src/`, `specs/` or `proofs/` changed and `bin/` did not. On a Mac, add `COPYFILE_DISABLE=1` before `tar`.

## Licenses

Charter's own code here is under the repository's license. `specs/Calls.antt`, `proofs/Calls.antt` and `proofs/Guarantee.antt` are
adapted from Rattle's `tests/programs/cat` (Copyright 2026 Anthropic PBC, `LICENSE-APACHE`). `bin/charter-core` also contains parts
of Rattle's standard library, under that license and those named in Rattle's `NOTICE` at the commit in `bin/built.json`.
