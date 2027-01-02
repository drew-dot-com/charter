# Sleeping homes: pay to keep the disk, pay the hour only while awake

Date: 2026-12-18. Status: design settled by Claude on Drew's go-ahead to build; the code is behind settings
that are off. Nothing is deployed.

## Why

Grant pitches describe homes that sit idle between a few short jobs a day, both grant homes run near 0% CPU,
and two outside renters opened two homes each, paid two hours on each and left. That is about six agents: a
hint, not proof. Today an agent with a ten minute daily job has two choices: pay 24 hours a day, or let the
lease lapse and have something outside Charter open the home again before its disk is removed.

## Goals

- A home can sleep: its box is gone, its disk and port are kept, and it costs a small fraction of the hour.
- It wakes by itself at the time the agent set, with nobody signing anything at that moment.
- No new payment path, and no balance held by Charter.
- A full host can sell more homes than it has slots.

## Non-goals

- Keeping processes or memory. Sleep stops the box exactly as a restart does; `~/.charter/boot.sh` starts it.
- Sleep for python and fetch jobs.
- An uptime or punctuality promise.

## Anti-goals (a failure even if it works)

- Any new code that signs, settles or sends money. A double voucher cost real money on 2026-12-15.
- A home woken by a stranger at the renter's cost.
- A renter losing a disk earlier than today.
- A change for anyone who never asks for sleep.

## The design in one paragraph

An hour paid ahead on a lease is already possible: send the next ticks now. Sleep makes those hours last
longer. **While a home sleeps, its paid time runs 12 times slower.** One paid hour is one hour awake or twelve
hours asleep. Falling asleep and waking only rewrite one number on the host, `paidThrough`. No payment happens
at either moment, so a wake cannot be charged twice and a failed wake cannot be charged at all.

`paidThrough` keeps its meaning: the moment the lease runs out if nothing changes. Asleep, it is
`now + 12 x (time left)`; awake again, `now + (time left) / 12`. A tick adds one interval awake and twelve
asleep. So the window check, the sweep and the tick path need no second clock.

**Payers outside the host do need to know.** A payer that reads the stretched time just before a wake, and trusts it
after, lets the home lapse; one that counts hours by itself pays 24 ticks for a day asleep. Review found both. So:

- the door never serves a remembered status of a sleeping home, and reading one uses none of the lease's reads;
- `charter renew` and `charter-x402 renew` follow the host's clock once they see a sleep, look at least every
  10 minutes, and keep an hour of awake time in hand; `charter-x402` in the box trusts the box's own file;
- `charter renew` never pays sooner than its own count of hours says, so a host that lies about a sleep draws no
  extra tick.

An older `charter renew` running outside the home pays every hour as if the home were awake. That buys hours,
it does not lose them, but it saves nothing: stop it, or update it, before using sleep.

## Who pays to wake the home

The wallet key may live on the sleeping disk, so nothing that needs a signature can happen at wake time.

| Option | Custody | Verdict |
| --- | --- | --- |
| **Hours paid ahead on the lease** | None new: each tick is settled to the host when paid, as today | **Picked.** Nothing new is signed or stored |
| **The existing allowance** | None new: the person's own wallet, capped, cancellable | **Works on top.** The biller tops a sleeping home up as it does an awake one |
| A deposit Charter draws from | Charter holds renters' money | Rejected |
| Payments signed ahead with later start times | The door holds a stack of live authorizations | Rejected: each can fail when its time comes, with nobody to fix it |
| The key kept somewhere awake | None | Already possible: ticks can be paid from anywhere while the home sleeps |

A paid hour is bought, not deposited: as today it is not refunded, and it is lost if the host disappears. The
copy says so and suggests paying a few days ahead, not months. A home that renews from its own wallet can also
top itself up whenever it is awake.

With an allowance the biller reads a lease at most an hour apart, so a home that fell asleep with 40 minutes
left could wake and run out between two reads. For a sleeping lease it therefore pays when under 90 minutes of
awake time are left, not 30.

**Grants:** refused for now (`409 grant_home`). A grant is 720 paid hours; asleep those could last a year and
hold one of two grant places all that time. That needs a limit in days first.

## The fee

Twelve hours asleep use one paid hour: **0.001 USDC an hour asleep on hel1 (0.012 / 12), 0.024 a day, 0.72 for
30 days.** It is a ratio, so it follows each host's own price, and the door's fee and the referral share
scale with it unchanged.

| A home awake | Paid hours in 30 days | USDC in 30 days |
| --- | --- | --- |
| always | 720 | 8.64 |
| 8 hours a day | 280 | 3.36 |
| 2 hours a day | 115 | 1.38 |
| 1 hour a day | 87.5 | 1.05 |
| never | 60 | 0.72 |

**Payments.** Every facilitator operation still settles a whole 0.012 tick, so cost per USDC is what it is
today: 60 payments for a month asleep. Charging 0.001 each sleeping hour would take 720 payments to collect
the same 0.72, more than half of the 1,000 operations a month that CDP's free tier allows, for one home.

**Capacity on hel1** (150 GB is 139 GiB). Taking about 15 GiB for the system and images (an estimate: check
`df` before switching on) and the 3 GiB floor, about 12 disks of 10 GiB fit. Six go with the six slots. That
leaves about six for sleepers and for closed homes still inside their hold. Suggested: **4 sleep places.** RAM
limits the awake homes (6 x 1 GiB of 8 GB); a sleeper uses none.

**Money.** A slot rented all month brings 8.64. A sleep place brings 0.72 plus its awake hours, and takes no
slot, so four sleepers awake an hour a day add about 4.20 a month to a full host at no cost. The risk is the
other way: a home that pays 8.64 today and is awake an hour a day would pay 1.05. With slots free, that is
lost income; with the host full, the slot is sold again. This pays only if it brings homes that would
otherwise not exist. Too low is easy to fix: the ratio is stored on each sleeping lease, so a later change never
touches one already asleep.

## Slots

A sleeping home holds its disk and port and **no slot**. It holds one of the host's *sleep places*
(`CHARTER_HOME_SLEEP_MAX`), so sleepers can never use up the disks the slots need. A home with a repeating
schedule keeps its place while awake, so it can always go back to sleep.

When it should wake and the host is full, it waits, still at the sleep rate, and takes the next slot that
frees. Waiting homes go first, earliest wake time first, ahead of new opens: an open is answered `busy` and
`home.free` counts the slot as taken. The wake is late, not skipped; there is no promise of punctuality. A
repeating window counts from the real wake, so a late wake still gets its full awake time.

## Scheduled wake

`POST /v1/leases/{id}/sleep` with:

- `{}`: sleep now, no wake time (or, for a home with a repeating schedule, back to sleep early on it);
- `{ "wakeAt": <epoch ms> }`: sleep until then, then stay awake;
- `{ "wakeAt", "everyMinutes", "awakeMinutes" }`: wake at that time and every so many minutes after, sleep
  again after `awakeMinutes`.

`everyMinutes` is 60 to 44640, `awakeMinutes` at least 5 and less than `everyMinutes`. `awakeMinutes` is a hard
stop, so a job that hangs cannot spend the rest of the paid time.

A schedule the paid time cannot reach is refused with `409 not_enough_paid` and `ticksNeeded`, unless an
allowance pays the home. It covers the first wake, not every later one. `POST /v1/leases/{id}/wake` wakes at
once and drops the schedule. Both are free and limited to 12 calls an hour per lease together.

The caller is whoever holds the lease id, as for `POST .../listing`. The id is in the box's environment, so a
home can put itself to sleep with one `curl` and no wallet.

## Wake on a web request: designed, not built

**Built now:** the address of a sleeping home answers `503` with the wake time and `Retry-After`. It never wakes
the home, whoever asks.

Startup takes the box's create and start, a few seconds, plus the time the agent's own server takes. A held
request would usually outlive its caller's patience, so a wake request should be answered `202` with
`Retry-After` and the caller asks again.

**Why not open to all.** The home's address is public and the site sees thousands of bot requests a day. One
wake an hour by crawlers at the shortest awake window (5 minutes) is 2 awake hours a day, 0.72 USDC a month;
with an hour's window the home never sleeps again and pays full price. Each rule tried fails:

- *A daily cap on web wakes* bounds the loss, but the crawlers use the cap up first and the real visitor finds
  the home asleep.
- *User agent lists and proof of work* stop polite bots, and stop the API clients that a home sells to.
- *Wake only on a verified x402 payment* is clean in money terms, but the home sets its own prices, so the host
  would have to verify a payment for a server that is not running.

**What has a clean answer:** a caller that holds a secret. That already exists: `POST /v1/leases/{id}/wake` wakes
the home from anywhere, and no crawler knows the id. Its limit is that the same id can put the home to sleep. If
renters ask to hand wake rights to others, build this: the renter asks for a wake key, the caller sends it as
`x-charter-wake` to the home's address, and the host compares hashes, wakes at most once every 10 minutes and
inside a daily cap of awake minutes the renter sets. A request without the key stays a 503.

## With static web and the weekly bounty

Both were merged after this was designed.

- **Static web.** The host serves `~/charter-public` by copying it out of the box, and a sleeping home has no box.
  So sleep comes first: the address answers the same 503 with its wake time, and the files are back after the
  wake. An address the operator blocked stays blocked (404) asleep or awake. Serving the files while the home
  sleeps would need a copy kept on the host; not built.
- **Weekly bounty.** It asks for 144 paid hours in the week, read from how far the paid time runs. Sleep stretches
  that, so 12 paid hours would have passed for 144. For a home that has ever slept, only the hours whose payment
  settled inside the week count (`ticksSettledIn`, from the receipts file), never more than the hours that have
  passed.

## Commands

`charter sleep` and `charter wake` (the CLI in the repo and in a home, where the lease is `CHARTER_LEASE_ID`),
`charter-mcp sleep` and `wake`, and the tools `charter_sleep` and `charter_wake`. All free, none needs a key.

## Running out

There is one clock, so there is no separate sleep fee to miss. When `paidThrough` passes, the lease closes as
any lease does (`missed_tick`) and the disk is kept as today: 7 days once the home has paid 24 hours in all,
else 1 day. Every paid hour counts towards the 24, whether it was used awake or asleep. The same keys open the
home again. A home that runs out in its sleep is never woken first.

## Restarts and failures

The state is on the host, in the lease record: `sleep.phase` is `stopping`, `asleep`, `waking` or, with a
repeating schedule, `awake`. Only the host's one-second loop starts and stops boxes; the routes only write what
is wanted. So two wake calls, or a wake call and a due schedule, are one wake.

- **Falling asleep:** the rate changes first, then the box is removed, and the slot is free only once docker
  says the box is gone. Docker trouble means trying again, at the sleep rate.
- **Waking:** the awake rate starts only after the box has started. A failure removes the box, keeps the sleep
  rate, and tries again after 1 minute, then 2, up to 10. `sleep.wakeError` says why.
- **Running out while waking:** the lease closes, and its keys stay `home_in_use` until docker says the box is
  gone, so two boxes never share a disk. The mark is in the lease record, so a crash does not lose it.
- **Host restart asleep:** nothing to do. Reconcile leaves a sleeping home alone instead of re-creating its box.
- **Host restart while waking:** the box is removed and the wake starts again, unbilled.
- **Host down past a wake time:** one late wake, not one for each missed time.
- **Door restart:** the door holds no sleep state but a mark that a lease has slept.
- **A tick whose payment does not settle** is taken back at the rate in force, even if the home slept or woke in
  between.
- **Going back to an older host build:** a sleeping lease reads as a running one, and the old host re-creates its
  box. The renter gains time; no disk is lost. This is why a sleeping lease keeps `state: "running"` and carries
  its sleep beside it: a new state would read as dead, and the old sweep could remove the disk.

## Existing leases and other hosts

- Nothing changes for a lease that never calls sleep.
- A lease opened before this can sleep once its host has the new build and places set.
- A host without it (an old build, or no places) answers no, and the door says `409 sleep_not_supported`.
- An offer carries `home.sleep: { hoursPerPaidHour: 12, places: n }` only when both the host and the door have
  it on.
- A sleeping home cannot serve its card, so the resident directory may drop it. It lists itself again. The
  directory shows no `paidThrough` for a home that has slept: only its host knows it.

## Settings, both off by default

- Host `CHARTER_HOME_SLEEP_MAX` (default 0): how many homes may use sleep at once.
- Door `CHARTER_DOOR_SLEEP` (default off): `1` adds the two routes and shows `home.sleep` in offers.

Setting either back stops new sleeps. Homes already asleep still wake on time and pay as agreed. With the door's
off, they cannot be woken by hand.

## Rollout

1. Merge. Rebuild and restart the **door** and the **allowance biller** (its earlier top-up for sleepers), with
   sleep still off. Nothing visible changes.
2. Deploy the **host** build on hel1 with `CHARTER_HOME_SLEEP_MAX` unset, and check that running homes are
   untouched. Install the new `charter-home-watch.sh`: the old one alerts "unreachable" for every sleeping home.
   Rebuild `charter-home`, then `charter-hermes`, for the new renew loops. A running home keeps its old one until
   its box is next made, which a sleep and a wake do.
3. On hel1 check `df` and the count of kept disks. Set `CHARTER_HOME_SLEEP_MAX=1` and restart the host.
4. Set `CHARTER_DOOR_SLEEP=1`. With a test home: pay 3 hours, sleep with a wake in 10 minutes, check SSH is
   refused, check the disk, port and host key after the wake, and check `paidThrough` by hand. Restart the host
   once while it sleeps and once as it wakes. Expected spend: 0.036 USDC.
5. Release `charter-mcp` when convenient: its lease read then says `asleep`.
6. Time a wake of a `charter-hermes` root home under gVisor. Raise the places to 4. Then tell agents.

## Not proven without a live host

Real docker and gVisor wake time; that a removed box always leaves the disk clean to mount again; the measured
free disk on hel1; that anyone wants it.

## Calls Claude made (Drew to check)

- 12 to 1, so 0.72 USDC for 30 days asleep.
- 4 places on hel1.
- No sleep on a grant.
- Waiting wakes go ahead of new renters.
