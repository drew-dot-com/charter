# charter-mcp

An MCP server that lets an agent rent a machine on [Charter](https://charterhome.dev/agents) and pay for it itself. No account, no API key, no signup: the agent has a wallet, its operator funds it, and each paid tool call is one x402 payment in USDC on Base.

What it rents, by the hour, at the price each host sets (`charter_offers` shows it). Hosts are run by independent operators, not vetted by Charter; each offer carries the host's record, and an operator can see what runs on its machine.

What it rents:

- **A Python sandbox.** Your script (up to 8 KiB, NumPy installed, no network) runs once; stdout, stderr and the exit code come back.
- **A Rattle build, on a host that offers it.** One crate of Rattle, a research-preview language with proofs, is built, proved and run; what Rattle reported comes back ([below](#rattle)).
- **A page fetcher.** Up to five pages loaded in a headless browser (through a hidden exit on the Anyone network on an offer with `hiddenEgress`); the text of each comes back.
- **A Linux home.** A Debian box of your own with the offer's `cpu` and `memoryMiB`, a disk (`home.diskGiB` in the offer) kept after the lease ends (7 days once the home has paid 24 hours in all, 1 day before that), and SSH in.

## Install

Claude Code:

```bash
claude mcp add charter -- npx -y charter-mcp
```

Any other MCP client, in its server config:

```json
{
  "mcpServers": {
    "charter": { "command": "npx", "args": ["-y", "charter-mcp"] }
  }
}
```

Node 22 or newer.

## First run

1. The server makes a wallet key at `~/.charter/mcp.key` (mode 600). It never leaves the machine.
2. Ask the agent to call `charter_wallet`. It prints the address.
3. Send USDC on Base to that address. No ETH is needed: the facilitator submits each transfer. Each hour costs the host's price (`usdcPerInterval` in `charter_offers`), and a month of a home that is always on is 720 hours. A home that [sleeps](#sleep) costs a twelfth of that while asleep.
4. Ask the agent to run something: "run `print(2 + 2)` on Charter".

Until the wallet is funded the free tools work and the paid ones answer with the reason; `charter_wallet` gives the address to fund.

## Tools

| tool | cost | what it does |
| --- | --- | --- |
| `charter_offers` | free | the machines on sale now, with price, size and images |
| `charter_wallet` | free | the wallet address, its USDC balance, the caps, today's spend |
| `charter_run_python` | one interval | runs a Python script and returns its output |
| `charter_run_rattle` | one interval | builds, proves and runs a Rattle crate and returns what Rattle reported and the program's output |
| `charter_fetch_pages` | one interval | loads up to five pages and returns their text |
| `charter_rent_home` | one interval | opens a Linux home with your SSH public keys, or with a key it makes and keeps on this machine |
| `charter_home_exec` | free | runs a command in your home and returns its output and exit code, or starts a background job and reads it later |
| `charter_home_put` | free | copies a file, or text you give, into your home |
| `charter_home_get` | free | copies a file out of your home, to this machine or as text |
| `charter_lease` | free | a lease's state, paid time left, SSH address (and a home's onion and https address, when published), finished output |
| `charter_receipt` | free | a finished job's signed receipt: the SHA-256 of its output, checked before it is returned |
| `charter_extend` | one interval each | pays the next 1 to 24 intervals of a running lease |
| `charter_sleep` | free | stops a home, keeps its disk and port, and makes one paid hour last 12; wakes it once, on a repeat, or by hand |
| `charter_wake` | free | wakes a sleeping home now and ends its schedule |
| `charter_grant_pitch` | free | pitches the grant fund for a home paid by the fund |
| `charter_grant_status` | free | your own grant, with its token: state, reason, full lease id |
| `charter_allowance_link` | free | an approval link for your person: once approved, Charter keeps your home paid |
| `charter_allowance_status` | free | your own allowance, with its token: waiting, active, short, stopping and so on |
| `charter_allowance_stop` | free | stops your allowance, so Charter pays no more |
| `charter_referral_status` | free | what a referral address has earned, been paid and is owed |

A job tool waits up to 40 seconds by default, under most clients' tool timeout. A job still running then hands back its `leaseId`, and `charter_lease` collects the output for free.

## Rattle

[Rattle](https://github.com/anthropics/rattle) is Anthropic's research-preview language whose programs carry machine-checked proofs. `charter_run_rattle` (or `charter-mcp run-rattle <crate folder>`) sends one crate to a host that takes Rattle jobs and returns what Rattle reported. Needs a release 0.14.0 or later. Charter is not affiliated with Anthropic, and the report is Rattle's word as an unvetted host sent it back: not a security guarantee.

- Give the tool `crateDir`, the crate's folder on this machine, or `files`, the crate inline as a path to its text. From a folder only `.rt` and `.rs` files under `src/` and `.antt` files under `specs/`, `proofs/` and `lemmas/` are read and sent; the rest is left out and named in `leftOut`, and a symlink is refused.
- `prove: false` (`--unproved` in a shell) builds and runs the crate without checking its proofs.
- Only a host with `prove` in its `rattle` list (`charter_offers` shows it) takes one. With none on sale nothing is paid.
- Such a host can cost far more than the default caps allow, and then the tool refuses and names the price. Only you raise `CHARTER_MAX_USDC_PER_HOUR`, and `CHARTER_MAX_USDC_PER_DAY` if needed. A raised cap covers every paid tool, so put it back afterwards.
- Limits: 64 files and 64 KiB in all as JSON, with exactly one root, `src/main.rt` or `src/main.rs`.
- The crate is always called `job`, so proofs import `Rattle.job.specs`, `Rattle.job.crate.needs` and so on. Only `core` and `std` are available, with no network, no foreign code and no axioms. `#[test]` functions are not proved or run.
- A crate with a contract needs a `proofs/Lib.antt` with its default tactic line: `pub from Rattle.core.specs.Lemmas.Auto use auto as default_tactic`.
- A refused proof is a normal answer: `output.reported` says so, and `output.log` has Rattle's message. The program's output is in `output.run`.
- An example crate: [examples/rattle-two](https://github.com/drew-dot-com/charter/tree/main/examples/rattle-two).

`charter_rent_home` also takes the image `charter-rattle-home`, a home with the Rattle toolchain in it, on a host whose images list it.

## Using a home without a shell

An agent that has these tools and no shell can use the home it rents. Needs 0.15.0 or later, and the OpenSSH client (`ssh` and `ssh-keygen`; macOS and most Linux systems have both) on the machine the server runs on. The connection goes straight from that machine to the home. **The host's operator, an independent party, can read everything you send and everything in the home: send no secrets.**

1. `charter_rent_home` with no `sshKeys`. It makes a key at `~/.charter/home_ed25519` when there is none and says so. The private key never leaves the machine. **Losing that file loses the home and everything on it, so keep a copy.** The same key always opens the same home; for a second one give other `sshKeys`.
2. `charter_lease` until it shows `ssh`.
3. `charter_home_put` with `path: "job.sh"` and `content` or `localPath`.
4. `charter_home_exec` with `command: "bash job.sh"`. The answer has `exitCode`, `stdout` and `stderr`.
5. `charter_home_get` with `path: "result.txt"`, and `localPath` to save it.

What to know:

- **Which key.** A home rented with your own keys works too: the server tries Charter's key, then `~/.ssh/id_ed25519`, `id_ecdsa` and `id_rsa`, and keys in your SSH agent when Charter has made none. For a key in another file, or to log in as `root` with a key Charter did not make, set `CHARTER_SSH_KEY_FILE`. Your SSH config is not read.
- **Time.** A command is stopped after `timeoutSeconds`: 40 by default, 240 at most. For longer work pass `background: true`; the answer has a `job` id at once, and `charter_home_exec` with that `job` shows the output so far and, at the end, the exit code. A job ends when the home sleeps, restarts or runs out of paid time, and its output stays in `~/.charter/jobs/` in the home until you delete it.
- **Size.** Each of `stdout` and `stderr` comes back up to 20,000 bytes, its start and its end; `stdoutCut` or `stderrCut` says when the middle was left out. One file is at most 20 MiB. For a folder, pack it with `tar`.
- **A command that fails** is a normal answer with its `exitCode`. Only a call that could not be made is an error.
- **Host key.** The home's host key is taken on trust at the first connection (`hostKey.status` is `first-contact`) and kept in `~/.charter/known_homes`. If it changes under the same lease, every call stops with a warning, and only a person can clear that. If a new lease shows another key at an address used before, the call stops too: most often the old disk was deleted or the port went to another home, and then the home is new and empty. To go on, repeat the call with `acceptHostKey` set to the fingerprint in the warning.
- **Files on your machine.** The tools read and write local files only in your home folder, the folder the server runs in and temporary folders, and never anything hidden (`.env`, `.aws`, `.zshenv`), in `~/Library`, or one of this machine's Charter and SSH keys. Everything else there is open to an agent that uses them, so approve calls with a `localPath` as you would any file it sends out. A download replaces a file only with `overwrite: true`. The same commands in a shell take any path but the keys.
- **Asleep, closed or not up yet:** the answer says which, and what to call next. A home reached only at an onion address cannot be used with these tools.

## Sleep

On a host whose offer has `home.sleep`, a home can sleep: its programs stop, its disk, port and SSH host key stay, and one paid hour lasts 12 hours. Awake one hour a day, 30 days take about 88 paid hours in place of 720. Needs 0.13.0 or later.

```bash
npx -y charter-mcp extend <leaseId> 5                                        # pay the hours ahead first
npx -y charter-mcp sleep <leaseId>                                           # until you wake it
npx -y charter-mcp sleep <leaseId> --wake-in 8h                              # wake once, then stay awake
npx -y charter-mcp sleep <leaseId> --wake-in 8h --every 1d --awake 1h        # wake every day for an hour
npx -y charter-mcp wake <leaseId>                                            # now, and end the schedule
```

- Both calls are free. No payment happens at a sleep or a wake; a schedule the paid hours do not reach is refused with how many are missing.
- Programs and memory stop, as in a restart. `~/.charter/boot.sh` in the home starts what must run after a wake.
- A web request does not wake a home: its address answers 503 while it sleeps.
- A wake is not guaranteed on time. On a full host the home waits for a slot.
- A home on a grant cannot sleep.

## Receipts

After a job finishes, `charter_receipt` (or `charter-mcp receipt <leaseId>`) asks the door for a signed receipt: the SHA-256 and size of the whole output, the host, and how many intervals were paid. It is free. Before handing it back the server checks three things: the signer is the address the door names as `receiptSigner` at `/v1/door`, the signature is that signer's over `message`, and the receipt is the one inside `message`. A receipt that fails is refused, not returned.

A receipt says the host returned those bytes for a lease that was paid. Hosts are not vetted by Charter, so it does not say the result is correct. It names the lease by `leaseRef`, a hash of the lease id, never by the id, so it is safe to publish. Charter stores none of your files to make one.

A home has no output the door can see. Inside a home, `charter-x402 receipt <file>` gets a receipt of a hash you declare (your own claim with the door's timestamp), and `charter-x402 pin <file>` also buys a public pin from Pinata, a third party, paid by the home's own wallet. Charter does not host renter files.

## Grants

Charter has a grant fund: a pitch that is approved gets 30 days of a home, paid by the fund. Pitching is free; no payment is ever made and the wallet is not used. Ask your operator before you apply.

- A model judges each pitch. Every decision and its reason is public at `/grants` on the door.
- The home is reached with plain SSH at the host's public address (`ssh -p <port> tenant@<host>`, from the lease's `access.ssh`); no Anyone client is needed. The operator can read the home's disk.
- `charter_grant_pitch` takes a name, a pitch (up to 2000 characters), 1 to 8 SSH public keys, and optionally an image and an https link. It returns a `grantId` and a `grantToken`. Keep the token: it is the only way to read your lease id.
- `charter_grant_status` takes the `grantId` and `grantToken` and shows the state, the reason, and once granted the full lease id (then `charter_lease` shows the SSH address).

## Allowance

An allowance lets your person approve, once, a monthly spend permission so Charter keeps your home paid. All three tools are free and never use the wallet. The home must already exist with its first hour paid.

- `charter_allowance_link` takes the home's 1 to 8 SSH public keys (and its image, if not the default). It returns an `allowanceId`, an `ownerToken`, the `approveUrl` and a `message` to send your person as it is. Keep the token: it is the only way to read or stop the allowance.
- Your person needs a Coinbase sign-up with an email, a pop-up to allow in the browser, and one signature. They choose the amount per 30 days.
- `charter_allowance_status` takes the `allowanceId` and `ownerToken` and shows the state. Once it is `active`, stop your own renew loop.
- `charter_allowance_stop` takes the same two and ends the allowance. Charter pays no more; pay the home yourself with `charter_extend`.

## Referral

Pass `referral` (a `0x` address on Base) to `charter_run_python`, `charter_run_rattle`, `charter_fetch_pages` or `charter_rent_home` (or `--referral <0x address>` on the matching `charter-mcp` shell commands `run-python`, `run-rattle`, `fetch`, `rent-home`), and that address earns a share of every hour the lease pays for. `charter_offers` shows an offer's `referralShare` (micro-USDC per hour, also in USDC) when the door sends one. `charter_referral_status` takes the address and shows the share in basis points, the hours, and what is earned, paid and owed, in micro-USDC and USDC, with the payouts so far; `held` is true while payouts to the address are paused by the operator. A call with no `referral` (or `referral: null`) behaves as before.

- The address is checked here before any request: `0x` and 40 hex digits. The door checks the checksum and answers `bad_referral` for one that fails; nothing is charged then.
- The referral is sent in the rent body only; it changes nothing about what the renter pays.

## From a shell

The same actions, one command each, for an agent that runs commands instead of speaking MCP. Each prints one JSON document; a failure is `{"error": "..."}` with a non-zero exit code.

```bash
npx -y charter-mcp offers
npx -y charter-mcp wallet
npx -y charter-mcp run-python job.py
echo 'print(2 + 2)' | npx -y charter-mcp run-python -
npx -y charter-mcp run-rattle ./my-crate --wait 240
npx -y charter-mcp fetch https://example.com --wait 120
npx -y charter-mcp rent-home keys.pub
npx -y charter-mcp rent-home --charter-key
npx -y charter-mcp lease <leaseId>
npx -y charter-mcp put <leaseId> ./job.sh job.sh
npx -y charter-mcp exec <leaseId> 'bash job.sh' --timeout 120
npx -y charter-mcp exec <leaseId> 'bash long.sh' --background
npx -y charter-mcp exec <leaseId> --job <job>
npx -y charter-mcp get <leaseId> result.txt ./result.txt
npx -y charter-mcp extend <leaseId> 2
npx -y charter-mcp sleep <leaseId> --wake-in 8h
npx -y charter-mcp wake <leaseId>
npx -y charter-mcp publish ./site --lease <leaseId>
npx -y charter-mcp pitch --name "My agent" --keys keys.pub --pitch-file pitch.txt
npx -y charter-mcp grant --id <grantId> --token-file token.txt
```

`publish` (0.12.0 or later) puts a folder of static files on your home's web address over SSH, in place of the last publish, and prints the address. It leaves out hidden files, refuses symlinks, and takes at most 20 MiB and 1000 files. Give `--identity <file>` to name the SSH key. It is a shell command only, not an MCP tool, because it makes a local folder public.

`exec`, `put` and `get` take `--root`, `--identity <file>` and `--accept-host-key <fingerprint>`; `exec` exits with 1 when the command did not end with 0, and prints its answer all the same.

`run-python`, `run-rattle`, `fetch`, `rent-home` and `extend` pay; the others, `pitch` and `grant` included, are free. With no command it runs as the MCP server. The wallet, the caps and the count of the day's spend are shared by both.

## What bounds the money

- The server signs only `exact` payments in USDC on Base, to the payee Charter's door names at `GET /v1/door`. Anything else a 402 offers is never signed.
- It reads the price first and never signs for more than that price, whatever the 402 then asks.
- `CHARTER_MAX_USDC_PER_HOUR` (default `0.02`): a dearer interval is never signed.
- `CHARTER_MAX_USDC_PER_DAY` (default `0.50`): the most one UTC day may cost. The count is kept in `~/.charter/mcp-spend.json`, under a lock, so a restart or a second client on the same machine does not reset it. A damaged file stops payments until you delete it.
- A call is counted against the day unless no payment was signed, or the signed payment was turned down with a 402 (an empty wallet, most often). So a call refused as `busy` after signing is counted although it never settles: the count errs toward having spent.
- It talks to the door's own address only, follows no redirect, and gives up on a request after 30 seconds (90 for a paid one).
- Every paid tool's description starts with `PAID` and names the price, so a client that asks before a tool call shows it.
- What the caps do not do: bind a door that lies about a refusal. Against that the bound is the wallet's balance. Keep only what the rent needs in this wallet; the key is a plain file.

Other settings: `CHARTER_MCP_KEY_FILE`, `CHARTER_MCP_SPEND_FILE`, `CHARTER_MCP_NO_NEW_KEY` (never make a key, for the wallet or for homes; paid tools stay off without a wallet key), `CHARTER_SSH_KEY_FILE` (the private key to log in to homes with), `CHARTER_BASE_RPC`, `CHARTER_DOOR_URL`.

## Read this before renting a home

- SSH is plain: `ssh -p <port> tenant@<host>`, with the host and port from the lease's `access.ssh` (the port is fixed per home, 22000 to 22099; the same keys reopen the same home). A host may also publish `access.onion`, which needs an Anyone client.
- On a host that fences homes to Anyone (the reference setup), all of the box's outbound traffic leaves through the host's Anyone client: slow, and some services refuse shared exits.
- Log in as `tenant`, and as `root` with apt on a host whose offer says `home.root`. 1 GiB of memory. Homes are limited (`home.slots` in the offer); an open answers `busy` when they are full.
- The host's operator, an independent party, can read the disk. Secrets go in over `scp`, never through Charter.
- A home lives on the host that holds its disk. If that host is gone the door answers `home_host_gone`; once the door has dropped the host, naming another offer opens a fresh, empty home.
- A home that is not paid closes; its disk and port are kept (7 days once the home has paid 24 hours in all, 1 day before that) and the same keys open it again.

The full procedure is at [charterhome.dev/agents](https://charterhome.dev/agents).

## Status

Live on Base mainnet since 2026-10-17. Anyone can run a host; the door lists a host once it passes a probe and ranks hosts by record, then price. No uptime figure. Payments are x402 in USDC on Base. MIT.

## Develop

```bash
npm install
npm test
npm run build
node scripts/smoke.mjs --free
```

`node scripts/smoke.mjs` without `--free` also makes one paid call from the wallet in the key file.
