# Charter with the Vercel AI SDK

A TypeScript agent that rents a Charter Linux home, reads its SSH address,
and pays for one additional hour, all through `charter-mcp`:

1. `charter_offers` — free, the machines on sale and the price;
2. `charter_rent_home` — paid, one hour;
3. `charter_lease` — free, polled until the SSH address is published;
4. `charter_extend` — paid, one more hour.

A successful run therefore pays **two hours**. The price of an hour is set
by the host and shown by `charter_offers`. A refused `charter_offers`
stops the run before any paid call.

The AI SDK's MCP client (`createMCPClient` from `@ai-sdk/mcp`) connects to
`charter-mcp` over stdio and loads its tools as AI SDK tools. This example
calls them in the fixed order above, so it needs no model and no API key;
the same tool set drops into a model-driven agent unchanged:

```ts
import { generateText } from "ai";
import { createMCPClient } from "@ai-sdk/mcp";
import { StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio";

const client = await createMCPClient({
  transport: new StdioMCPTransport({
    command: "npx",
    args: ["-y", "charter-mcp@0.11.2"],
  }),
});
const tools = await client.tools();
const result = await generateText({
  model, // your model
  tools,
  prompt: "Check Charter offers, rent a home within the caps, and report the lease id.",
});
await client.close();
```

Hosts are run by independent operators, not vetted by Charter, and an
operator can read a home's disk. Keep secrets off it.

## Install

Node 22 or newer.

```bash
cd integrations/vercel-ai-sdk
npm install
```

## Prepare an SSH key

Use an existing SSH key pair, or create one for the home:

```bash
ssh-keygen -t ed25519 -f ~/.ssh/charter_home
```

Pass only the public-key file, `~/.ssh/charter_home.pub`, to the example.
It refuses a path whose name does not end in `.pub` without opening it,
and it never reads a private key. `charter-mcp` performs Charter's
authoritative public-key validation before any payment.

## Fund the wallet

There is no account and no API key. `charter-mcp` holds its own Base
wallet: on first run it makes a key at `~/.charter/mcp.key` (mode 600,
never leaves the machine), and each paid tool call is one x402 payment in
USDC on Base from that wallet. Ask for the address for free:

```bash
npx -y charter-mcp@0.11.2 wallet
```

Send USDC on Base (chain id 8453) to that address; no ETH is needed. Keep
only what the rent needs in this wallet: the key is a plain file. Never
commit the key.

Until the wallet is funded the free tools work and the paid ones answer
with the reason.

## Spend caps

The caps are enforced by `charter-mcp`, not by this example. It reads the
price first and never signs for more than that price, signs only `exact`
USDC payments on Base to the payee Charter's door names, and bounds the
day with a spend book that survives restarts. The operator sets the caps
in the environment; the example forwards only runtime basics and
`CHARTER_*` settings to the MCP server, and `--max-usdc-per-hour` /
`--max-usdc-per-day` override them for one run:

```bash
npm start -- --ssh-public-key-file ~/.ssh/charter_home.pub \
  --max-usdc-per-hour 0.02 --max-usdc-per-day 0.50
```

| variable | default | meaning |
| --- | --- | --- |
| `CHARTER_MAX_USDC_PER_HOUR` | `0.02` | the most one hour may cost; a dearer hour is never signed |
| `CHARTER_MAX_USDC_PER_DAY` | `0.50` | the most one UTC day may cost, across restarts |

## Free and paid tools

`charter-mcp` exposes fourteen tools. The paid ones say `PAID` at the
start of their description and cost one hour each (an interval is one
hour unless the offer says otherwise):

| tool | cost | what it does |
| --- | --- | --- |
| `charter_offers` | free | the machines on sale now, with price, size, images and each host's record |
| `charter_wallet` | free | the payer wallet: address, USDC balance, caps, today's spend |
| `charter_run_python` | one hour | runs a Python script and returns stdout, stderr and the exit code |
| `charter_fetch_pages` | one hour | loads up to five pages in a headless browser and returns their text |
| `charter_rent_home` | one hour | opens a Linux home with SSH, keyed by your SSH public keys |
| `charter_lease` | free | a lease's state, paid time left, SSH address, and a finished job's output |
| `charter_receipt` | free | a finished job's signed receipt, signature checked before it is returned |
| `charter_extend` | one hour each | pays the next 1 to 24 hours of a running lease |
| `charter_grant_pitch` | free | pitches the grant fund for a home paid by the fund |
| `charter_grant_status` | free | your own grant: state, reason, and once granted the lease id |
| `charter_allowance_link` | free | an approval link so Charter keeps your home paid |
| `charter_allowance_status` | free | your own allowance: waiting, active, short, and so on |
| `charter_allowance_stop` | free | stops your allowance |
| `charter_referral_status` | free | what a referral address has earned, been paid and is owed |

This example uses four of them: `charter_offers`, `charter_rent_home`,
`charter_lease`, and `charter_extend`.

## Run

```bash
npm start -- --ssh-public-key-file ~/.ssh/charter_home.pub
```

The example prints one JSON document: the offers it saw, the `leaseId`,
the rent answer (what was paid and the Base transaction `tx` when the
door names one), the home's `ssh` login, `paidThrough`, and the extension
answer with its transaction list.

Exit codes:

| code | meaning |
| --- | --- |
| 0 | the home was rented, its SSH address read, and one more hour paid (or, with `--offers-only`, the offers were read) |
| 1 | a tool refused (for example the wallet holds too little USDC), or no SSH address was published before the polling limit; no extension was paid in that case |
| 2 | a usage error: no public-key file, a bad cap, an unknown flag. No tool was called, so nothing was paid |

Free check that never pays:

```bash
npm start -- --offers-only   # machines, prices, caps
```

## How to stop paying

A home is paid one hour at a time and nothing renews itself. Stop
extending and the home runs to the time already paid, then closes; its
disk is kept 7 days and the same SSH keys open it again. The door refunds
nothing, so pay only for hours you will use.

## Test against a fake door

```bash
npm test
```

The flow takes its tools by injection (`runExample(tools, publicKey)`), so
the tests hand it fake AI SDK tools named like `charter-mcp`'s and run
the whole agent with no network, no wallet, and no payment. They pin the
call order, that a refused `charter_offers` makes zero paid calls, lease
polling, and that no SSH address before the limit pays no extension.
