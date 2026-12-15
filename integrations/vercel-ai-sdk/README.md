# Charter with the Vercel AI SDK

This example uses the [Vercel AI SDK](https://ai-sdk.dev/) (`ai` and
`@ai-sdk/mcp`) to rent a Charter Linux home, read its SSH address, and pay for
one additional interval. The tools are `charter-mcp`'s, over stdio:

1. `charter_offers` — free;
2. `charter_rent_home` — paid, one interval;
3. `charter_lease` — free, polled until the SSH address is published;
4. `charter_extend` — paid, one more interval.

A successful run therefore pays **two intervals**, at the host's price shown by
`charter_offers`. A refused `charter_offers` ends the run before any paid
call, and so does an offers list with no home to spare at or under the hourly
cap.

`generateText` runs the tool loop. The model is a small local implementation
of the AI SDK's `LanguageModelV4` interface, `CharterScriptedModel`, which
deterministically emits the four tool calls above from the tool results it
receives. It makes no model API call, so the example needs no model key. The
same scripted model is used for a real paid run; it is not a test-only
substitute.

## Install

You need Node 22 or newer.

```bash
cd integrations/vercel-ai-sdk
npm ci
```

The example starts Charter's MCP server as `npx -y charter-mcp@0.11.1`.

## Prepare an SSH key

Use an existing SSH key pair, or create one for the home:

```bash
ssh-keygen -t ed25519 -f ~/.ssh/charter_home
```

Pass only the public-key file, `~/.ssh/charter_home.pub`, to the example. The
example never reads a private key: a file that holds one is refused. The
public key is what `charter_rent_home` sends, and `charter-mcp` checks it
before any payment.

## Fund the Charter wallet

`charter-mcp` holds its own Base wallet key and pays Charter in USDC on
Base. Ask it for the wallet address (free):

```bash
npx -y charter-mcp@0.11.1 wallet
```

Send USDC on Base to that address. No ETH is needed: the facilitator submits
each transfer. Check the current interval price before running the example
(free):

```bash
npx -y charter-mcp@0.11.1 offers
```

A run pays two intervals: the open and the extend. Fund the wallet with at
least twice the price, and keep only what the rent needs in this wallet: its
key is a plain file on your machine. Charter hosts are run by independent
operators, and a home's operator can read its disk; send secrets to the home
with `scp`, not through Charter.

Until the wallet is funded the free tools work and the paid ones answer with
the reason: the run stops at `charter_rent_home`, and nothing is paid.

## Spend caps

`charter-mcp` enforces the caps, and this example never sees the key. The two
money caps are `charter-mcp`'s settings, passed on unchanged:

| Setting | Default | What it bounds |
| --- | --- | --- |
| `CHARTER_MAX_USDC_PER_HOUR` | `0.02` | one interval: a dearer one is never signed |
| `CHARTER_MAX_USDC_PER_DAY` | `0.50` | the most one UTC day may cost, counted in `~/.charter/mcp-spend.json` |

```bash
CHARTER_MAX_USDC_PER_HOUR=0.02 CHARTER_MAX_USDC_PER_DAY=0.05 \
  npx tsx rent-home.ts ~/.ssh/charter_home.pub
```

The agent also reads the hourly cap from `charter_offers` and stops before any
paid call when no home is at or under it. For the extend to succeed, the day
cap must cover two intervals at the chosen host's price; a call that would
cross it is refused before payment, and the run stops with the home open and
paid through its first interval.

What the caps do not do: bind a door that lies about a refusal. Against that
the bound is the wallet's balance.

## Run

> This spends real USDC from the `charter-mcp` wallet: two intervals.

```bash
npx tsx rent-home.ts ~/.ssh/charter_home.pub
```

It prints the lease, the SSH line, what each paid call cost and its
transaction hash, then the model's answer:

```text
lease 0123456789abcdef0123456789abcdef: ssh -p 22042 tenant@192.0.2.10 (running)
open: 0.012 USDC through 2026-12-16T10:00:00.000Z, tx 0x...
extend: 1 hour(s) through 2026-12-16T11:00:00.000Z, tx 0x...
Rented lease 0123456789abcdef0123456789abcdef: ssh -p 22042 tenant@192.0.2.10. ...
{"outcome":"extended","leaseId":"0123456789abcdef0123456789abcdef", ...}
```

The last line is the report as one JSON document; `--json` prints it alone:

```json
{
  "outcome": "extended",
  "model": "charter-scripted/rent-home-v1",
  "charterMcp": "0.11.1",
  "calls": ["charter_offers", "charter_rent_home", "charter_lease", "charter_lease", "charter_extend"],
  "leaseId": "0123456789abcdef0123456789abcdef",
  "offerId": "...",
  "state": "running",
  "ssh": "ssh -p 22042 tenant@192.0.2.10",
  "open": { "paidUsdc": "0.012", "paidThrough": "2026-12-16T10:00:00.000Z", "tx": "0x..." },
  "extend": { "hoursPaid": 1, "paidUsdc": "0.012", "paidThrough": "2026-12-16T11:00:00.000Z", "txs": ["0x..."] },
  "text": "Rented lease ..."
}
```

`ssh` is plain SSH: `ssh -p <port> tenant@<host>`, with the host and port from
the lease. Some hosts also publish an Anyone onion address, which needs an
Anyone client; the report shows the plain one.

The first `charter_lease` read happens right after the rent. While the door
publishes no SSH address, the agent reads again every `CHARTER_POLL_MS`
(default 5000; the door caches a status for 5 seconds), at most
`CHARTER_MAX_POLLS` reads (default 60). If the address never appears, the run
stops: the home stays open and paid through its first interval, and nothing
more is paid.

Exit codes are fixed:

- `0`: the home is rented, its SSH address read, and one hour paid;
- `1`: the run stopped, and pays nothing more: a refused `charter_offers`, no
  home at or under the cap, a refused rent or extend, a lease that is over,
  or no SSH address in time. `outcome` is `stopped` and `reason` says which;
- `2`: the run ended with the home open and no final answer (`outcome` is
  `incomplete`).

Settings: `CHARTER_MCP` (a local charter-mcp entry file instead of the
published package), `CHARTER_POLL_MS`, `CHARTER_MAX_POLLS`, and
`CHARTER_SSH_KEY_FILE` (the key file when no argument is given; the default is
`~/.ssh/id_ed25519.pub`). Every `CHARTER_*` setting of `charter-mcp`'s own
(`CHARTER_DOOR_URL`, the two caps, `CHARTER_MCP_KEY_FILE`, ...) is passed on
to it, with what `npx`, Node and TLS need (`PATH`, `HOME`, the proxy and CA
settings); no other variable is.

## Free and paid tools

| Tool | Cost in this example |
| --- | --- |
| `charter_offers` | free |
| `charter_rent_home` | one interval |
| `charter_lease` | free |
| `charter_extend` | one interval each; this example asks for 1 |

The example connects the four tools it needs and no others. `charter-mcp`
itself has more: `charter_wallet` (free) shows the address, the balance, the
caps and today's spend, and `charter-mcp lease <leaseId>` reads a lease from
a shell.

## Stop paying

The example is one-shot: it has no renewal loop and pays nothing after it
exits. The home runs until the last `paidThrough`, then closes; its disk and
port are kept for 7 days, and the same SSH keys open it again.

Stopping the process prevents later calls, but it cannot undo a payment that
has already settled, and Charter refunds nothing. The agent never retries a
refused paid call and never calls `charter_extend` twice. To keep a home
running longer, call `charter_extend` again before `paidThrough`; to stop,
simply do not.

## Tests

The tests run the example through the repository's own `charter-mcp` (its
built `mcp/dist`, or `mcp/src` under tsx) against a fake door: one local
`node:http` server for the door and for the Base RPC. No network, no payment:
the door never asks for one, and a test checks that no request carried a
signed one. The wallet key is a throwaway one made in the test.

```bash
cd integrations/vercel-ai-sdk
npm ci
npm test
```

Build `charter-mcp` first for the default (`npm ci && npm run build` in
`mcp/`), or name an entry file in `CHARTER_MCP`. The tests fix the
offers → rent → lease → lease → extend order and output, that a refused
`charter_offers` (a 503, no free slot, a price over the cap) stops the run
with only the free read made, that a refused rent is neither read nor
extended, the polling limit, a closed lease, the public-key file checks, and
the command's exit codes.

## License

MIT. See [`../LICENSE`](../LICENSE).
