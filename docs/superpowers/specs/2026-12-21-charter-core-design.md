# charter-core, first rule: one tick signs at most one tick's price

Status: agreed by Drew and built, 2026-12-21. In shadow on the door since 2026-12-21 11:00Z; `CHARTER_CORE=on` is built (see "In charge"). Plan and gates: `docs/superpowers/plans/2026-12-20-rattle.md`, Part 2.

## Why

On 2026-12-15 a hostile host got the door to sign two vouchers for one tick and took about 11.7 USDC. The fix is TypeScript
(`src/door/host-http.ts`), held by tests. This moves that one decision into a small Rattle program whose rule is proved for
every input, not only the inputs the tests try. Shadow first: the program is asked, and the TypeScript answer is used.

## The rule

A voucher is cumulative: it lets the host claim everything up to its number, so only the highest one counts. One attempt at a
tick may ask for a signature more than once, because the x402 client signs again after a "mismatch" answer. For each one:

| Number (micro-USDC) | Meaning |
|---|---|
| `price` | The tick price the door agreed to |
| `amount` | What the host's 402 asks now |
| `start` | What the channel had charged when this attempt first signed (at the first signature, `start` = `now`) |
| `now` | What the channel record says is charged now. A hostile host can move this one |
| `unanswered` | The highest earlier voucher that got no answer, already booked as spent. 0 if none |

Sign only if `0 < amount <= price` **and** `now <= max(start, unanswered)`. The voucher is then exactly `now + amount`.

So every voucher of one attempt is at most `max(start, unanswered) + price`, however many times the host makes the door ask.
This is the rule the TypeScript follows today, not a new one: the two must decide the same.

## Three ways to build it

1. **One long-running program that remembers nothing; each line carries all five numbers. Recommended.** A restart loses
   nothing, there is no second copy of the state to disagree with the first, and the proof is small.
2. A program that remembers each channel. It would trust the TypeScript a little less, but it needs its own saved state,
   and a restart with old state could refuse honest hosts or, worse, allow too much.
3. A new process for each question. Nothing to keep alive, but starting one costs more than asking, on every tick.

## The lines

```
ask      1 <id> <price> <amount> <start> <now> <unanswered>
answer   1 <id> sign <voucher>
         1 <id> no amount        (amount is 0 or over the price)
         1 <id> no charged       (the host claims more than was booked)
         1 <id> no too_big       (the sum does not fit)
         1 0 no unreadable       (anything else)
```

ASCII, one line feed at the end, single spaces, decimals from 0 to 2^64 - 1 with no leading zeros, at most 160 bytes. `1` is the
version. A line over 160 bytes is unreadable. `id` counts up, so a late answer is never taken for another question's. The program answers in order, and exits when
its input closes. It gets no key, address, host name or environment, and opens no file or connection.

The program returns the voucher's number, not just yes. Once it is in charge, the TypeScript refuses to sign any other number,
at the last step before the key. In shadow, a voucher signed with a different number is logged as a difference.

## What the proof covers, and what it does not

Covered, for the source we ship:

- For any line, the answer is the one the rule gives, and a line that does not parse is never answered `sign`.
- Any set of `sign` answers with the same `price`, `start` and `unanswered` stays within `max(start, unanswered) + price`.
- No overflow, no memory fault, no panic.
- The same for the whole program: all it ever writes is the answers to the lines it read, in order, and it asks for no more input
  while it owes an answer. Its own code makes no other system call; Rattle's runtime makes some to start, get
  memory and exit. (This was a goal when the design was agreed. It proved.)

Not covered:

- **That the TypeScript sends true numbers.** If it misreads the channel record, forgets an unanswered voucher, or calls one
  attempt two, the program gives a right answer to a wrong question. Tests cover that part, not the proof.
- That the TypeScript obeys the answer, and everything it checks alone: network, token, pay address, channel and time limits.
- How large a deposit is. That is the capital rule, a later piece.
- Speed, or that it always answers. A proved program can still be killed or run out of memory.
- Rattle itself: a research preview whose authors list known holes and say not to deploy it. They assume Linux 6.18; the door's server
  runs 7.0 and the proving server 6.8. The tests and seven days in shadow are there because of this.

What we may say: "Rattle checked this rule." Never "verified by Charter", "secure" or "the door is proved".

## Build and ship

- Source, contract and proof in `core/`. Compiler pinned to Rattle commit `3237c1496bb7566637d2bacf51c67d8c984d4e56`.
- Proved on `charter-rattle-hel1` in the existing `charter-job-rattle` image, with no network. It takes 6 s and
  makes a 151 KB program; two builds are identical, byte for byte.
- The door's server (2 CPUs, 4 GB) cannot prove anything. So the proved program is committed with a file naming its hash,
  the source's hash and the compiler commit, and the door's image copies it in. A test fails if the source changed and the
  program did not. `core/build.sh` proves and builds again, and must give the same bytes.
- It also checks that broken versions are refused: one without the `now` check (the 12-15 bug), one that allows `price + 1`, and one
  that answers `sign` to an unreadable line.
- The door's server is x86-64 with AVX2, which the program needs.

## In the door

One setting, `CHARTER_CORE`: unset or `off` (default) starts nothing, `shadow` asks and logs. Any other value stops the door at start,
like its other bad settings. `on` puts it in charge.

**Shadow** can never touch a payment:

- The door asks and does not wait. The TypeScript answer is used at once.
- If the program is missing, dies, answers late (over 250 ms) or answers nonsense, it is counted, logged and restarted, at most once
  every 30 s. Questions meanwhile are dropped and counted, never queued without limit.
- Each question, both answers and any difference go to `core-shadow.jsonl` in the door's data folder, so a redeploy does not lose
  them. If that file cannot be written, the door carries on. An hourly line gives totals, so seven clean days can be shown.
- A request the TypeScript refuses before this point (a price too high, a wrong address) never reaches the program.

**In charge** (`on`; Drew chose on 2026-12-21 not to wait for the seven days): both must allow, and the number must match.

- The door asks when a payment is about to be made and waits up to 3 s, asking again as the program is restarted (at once, then
  less and less often). A refusal or another number is final. What it allowed is one voucher, for one channel, once: the last
  step before the key compares the number about to be signed with it, and refuses any other.
- Otherwise nothing is signed or booked, the host is not blamed, and the renter gets 503 `retry_later` for the same tick.
- Every 10 s it is asked two questions with known answers, so a stop is seen with no payment waiting. `core-state.json` says how
  it stands, and `charter-core-watch` on the server turns that into a Telegram message.
- Unsetting the setting, or `shadow`, goes back. Nothing else depends on it.

With no saved record for a channel, the client used to read the chain after our check and could sign a higher number than the
program was asked about. Now the record is read and saved first, in every mode.

## Many attempts at one tick

The rule and its proof cover **one attempt**. On 2026-12-21 a test showed what that leaves open: a host fails the tick and keeps
its voucher, claims it on chain, and the door restarts (or finds a first deposit landed) and brings its record up to the chain.
The next attempt at that tick starts from the higher number, and both rules allow another full price, once per restart.

So the door also writes down, before each voucher is signed, which tick each part of a channel's total is for
(`src/door/tick-ranges.ts`, `ticks.json` beside the channel records). No tick ever owns more than its price over all of a host's
channels, so all that is signed for a host is at most one price for each tick it was asked for, whatever a record is moved to, and
across restarts and new channels.
A tick found to have had its price is booked as the host's loss and its lease is stopped. This holds in every mode.

The decision is also in `charter-core` as kind 2, which Rattle checked given the numbers it is sent; the book itself (`ticks.json`, and the totals the door sends) is still TypeScript, held by tests and **not proved**. What it does not do: when a host claims for a tick it failed and
nobody tries that tick again, the price is lost and not booked against the host. It is still one price for that tick.
And a host that changes its receiver authorizer between two attempts at one tick, after a first deposit that never landed, is refused
and blamed for that tick, though it was never paid.

## Tests

- The TypeScript decision becomes one small function, unchanged in effect, so both sides can be asked the same thing.
- Random numbers, edges (0, the price, one over, 2^64 - 1) and broken lines go to both. They must agree every time.
- The existing hostile-host test (60 hosts, 15 ticks, restarts) runs with the program alongside, and every decision must match.
- The program missing, dying, slow, or writing nonsense: every payment result is the same as with it off.
- Tests that need the program run on x86-64 Linux and are reported as skipped elsewhere, so on the Mac they do not count as passed.
- Time per tick, off against shadow, and the time of one question, measured on x86-64 Linux.
