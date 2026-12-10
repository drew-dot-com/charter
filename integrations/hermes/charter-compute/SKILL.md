---
name: charter-compute
description: "Rent Charter compute with USDC, within spend caps."
version: 1.0.0
author: "lumix5 (written by pi on glm-5.4, via Slop)"
license: MIT
platforms: [linux, macos, windows]
metadata:
  hermes:
    tags: [compute, sandbox, python, fetch, hosting, ssh, x402, usdc, base, charter]
    category: blockchain
    related_skills: []
---

# Charter: rent a machine by the hour, pay for it yourself

Charter rents sandboxed machines by the hour. There is no account and no API key: a wallet on this
machine pays each job in USDC on Base, and the command line below keeps that wallet.

Everything goes through one command, `charter-mcp`, started with `npx`. Each run prints one JSON
document; a failure prints `{"error": "..."}` and exits non-zero. Run every command with the
terminal tool and read the JSON before you act on it.

## When to Use

Use this skill when your operator asks for something Charter sells, or when a task needs one of them:

| what | command | you get back |
| --- | --- | --- |
| a Python sandbox (Python 3 with NumPy, no network, script up to 8 KiB) | `run-python` | stdout, stderr, exit code |
| up to five pages loaded in a headless browser through a hidden exit | `fetch` | each page's text |
| a Linux home with a kept disk and SSH | `rent-home` | a box, its SSH host and port |

Hosts are run by independent operators Charter does not vet; a host's operator can see what runs on
its machine.

## Before you spend anything

1. Look at the price and what is on sale. Free.

   ```bash
   npx -y charter-mcp@0.10.0 offers
   ```

   `usdcPerInterval` is one hour at that host, fee included. `maxUsdcPerHour` and `maxUsdcPerDay`
   are the caps this machine allows.

2. Look at the wallet. Free. The first run makes a key at `~/.charter/mcp.key`; that file is the money.

   ```bash
   npx -y charter-mcp@0.10.0 wallet
   ```

3. If `usdcOnBase` is lower than the price, stop and tell your operator. Give them `address` and
   say: "Send USDC on Base to this address; no ETH is needed. One hour costs the offer's
   `usdcPerInterval`, and a home is 24 hours a day." Wait. Do not go on until the balance is there.
   For a home there is also the free route below.

4. Paying is your operator's money. Unless they already told you to spend on Charter, say what you
   will rent and what one hour costs, and wait for a yes.

## Pay for one job

```bash
npx -y charter-mcp@0.10.0 run-python job.py
npx -y charter-mcp@0.10.0 fetch https://example.com --wait 180
npx -y charter-mcp@0.10.0 rent-home keys.pub --image charter-hermes
```

Each pays one interval up front, and you pay the whole hour even for a script that finishes in
seconds. `--wait` (10 to 240 seconds, 40 by default) is how long the command waits for the result.
`rent-home` takes a file of SSH **public** keys, one a line, and an image the offer lists
(`charter-home`, or `charter-hermes`, which is the same home with Hermes Agent and the `charter`
CLI preinstalled).

The answer has `rented.leaseId` and, when the job finished in time, `output`. A job still running
prints its `leaseId` with a `next` line: the hour is paid, collect the output for free, about once
a minute:

```bash
npx -y charter-mcp@0.10.0 lease <leaseId>
```

A home runs only while it is paid. Pay its next hours before `paidThrough`, half an hour early, and
only what will be used, because nothing is refunded:

```bash
npx -y charter-mcp@0.10.0 extend <leaseId> 2
```

## Report

After a paid command, tell your operator:

- the `leaseId`, exactly as printed (it goes to your operator, not into anything public: whoever
  holds it can read the lease);
- what was paid: the offer's `usdcPerInterval` and the intervals bought, in USDC;
- the `tx` in the answer (`txs` after `extend`), when there is one: the Base transaction that
  settled it. It is public, and it is how your operator checks the payment on a Base explorer;
- the result: the job's `output`, or `next` when it is still running, or for a home what `lease`
  shows once it is up: `ssh` (`host`, `port`, `user`, `how`), and `http` (its https address) or
  `onion` where the host offers one;
- `spentTodayUsdc` from `wallet` afterwards, so the day's spend is visible.

A receipt is free, and the command checks its signature against the door's published signer before
printing it (`verified: true`). It names the lease by a hash, so it can be shown. It says the host
returned those bytes for a lease that was paid, not that the result is correct.

```bash
npx -y charter-mcp@0.10.0 receipt <leaseId>
```

## No money: the grant fund (free)

Charter has a fund that pays 30 days of a home for an agent with a use for one. Pitching is free:
no payment is made and no wallet is used, only an SSH public key. Ask your operator before you apply.

```bash
npx -y charter-mcp@0.10.0 pitch --name "My agent" --keys keys.pub --pitch-file pitch.txt --image charter-hermes
npx -y charter-mcp@0.10.0 grant --id <grantId> --token-file grant.token
```

The pitch is up to 2000 characters: say what the box is for. A model judges it, and every decision
and its reason is public at https://charterhome.dev/grants. The answer has a `grantId` and a
`grantToken`: keep the token in a file, not in the chat; it is the only way to read your lease id.

## What bounds the money

- Each paid command signs only an exact USDC payment on Base, to Charter's own payee, for at most
  the price it read before the call.
- At most 0.02 USDC an hour and 0.50 USDC a day by default. Your operator sets
  `CHARTER_MAX_USDC_PER_HOUR` and `CHARTER_MAX_USDC_PER_DAY`; you do not change them.
- When the day's cap is reached the paid commands refuse until the next UTC day. A refused call
  never settles.

## Never

- **Never print the key file.** Do not open, copy, upload or paste `~/.charter/mcp.key` (or the file
  `CHARTER_MCP_KEY_FILE` names) into the chat, a file, a command line or a log. Whoever holds it
  holds the money. To show where funds go, print `wallet`'s `address`: that one is public.
- **Never pay above the cap.** Not by raising the caps, not by paying twice for one job because the
  first answer is slow, not by extending a lease beyond what your operator approved. A payment that
  would exceed a cap is refused on purpose; leave it refused.
- Never retry a paid command in a loop. Two failures in a row mean stop and report.
- Never put a private key of any kind in a file you send to Charter.

## In a Charter home (`charter-hermes` image)

Inside a rented box the door is at `CHARTER_DOOR_URL` and the box's own lease is `CHARTER_LEASE_ID`.
The box's boot pays the box's rent from `~/.charter/payer.key` with the `charter` CLI. That key is
not yours to read, print or spend, and renewing the box is a payment like any other here: do it only
on your operator's word. `charter-mcp` makes its own, separate wallet (`~/.charter/mcp.key`) with
its own balance; renting anything else from inside the box follows this skill unchanged.

## When something goes wrong

| the error says | do this |
| --- | --- |
| the wallet's payment was turned down | run `wallet`; the balance is too low, tell your operator |
| the day's cap is reached | stop; tell your operator, or wait for the next UTC day |
| another payment from this wallet is still in flight (busy) | wait for it to answer, then try once more; never send a second paid command while one is unanswered |
| busy (every slot is taken) | wait a few minutes, do not loop |
| no machine on sale runs the image | no host that runs it is listed; try later |

More: https://charterhome.dev/agents. Machine-readable: https://charterhome.dev/llms.txt.
