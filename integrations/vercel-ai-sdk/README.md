# Charter with the Vercel AI SDK

This example is a TypeScript agent built on the [Vercel AI SDK](https://ai-sdk.dev). It rents a
Charter Linux home, reads its SSH address, and pays for one more interval. It reaches Charter only
through `charter-mcp`, using the AI SDK's MCP client (`createMCPClient` from `@ai-sdk/mcp`) over
stdio:

1. `charter_offers`: free, read first by the example's code;
2. `charter_wallet`: free, read by the code;
3. `charter_rent_home`: paid, one interval;
4. `charter_lease`: free, read until the SSH address is published;
5. `charter_extend`: paid, one more interval (one hour);
6. `charter_lease`: free, read again by the code until it confirms `paidIntervals: 2`.

A successful run therefore pays **two intervals**. The host sets the price of an interval, and
`charter_offers` shows it.

A model drives steps 3 to 5 through `generateText` and its tool loop. The model is DeepSeek by
default, through the AI SDK's OpenAI-compatible provider; Anthropic and OpenAI also work. The spend
rules below are checked in the example's code before `charter-mcp` is asked to pay, so they do not
depend on the model behaving.

## Install

You need Node 22 or newer.

```bash
cd integrations/vercel-ai-sdk
npm ci
```

The example starts Charter's MCP server as `npx -y charter-mcp@0.10.0` (pinned exactly).

Set the model's API key:

| `CHARTER_MODEL_PROVIDER` | Key | Default model (`CHARTER_MODEL` overrides it) |
| --- | --- | --- |
| `deepseek` (default) | `DEEPSEEK_API_KEY` | `deepseek-chat` |
| `anthropic` | `ANTHROPIC_API_KEY` | `claude-sonnet-5-5` |
| `openai` | `OPENAI_API_KEY` | `gpt-5-mini` |

The model's key is never passed to `charter-mcp`. `charter-mcp` is started with an allowlisted
environment only: every `CHARTER_*` variable, plus `PATH`, `HOME`, `NODE_EXTRA_CA_CERTS`,
`SSL_CERT_FILE`, `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` and their lowercase forms. Anything else in
your shell (`OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, `ANTHROPIC_API_KEY`, `AWS_SECRET_ACCESS_KEY`, ...)
stays in this process. (The AI SDK's stdio transport also inherits a few non-secret defaults such as
`USER`, `SHELL` and `TERM`.)

## Prepare an SSH key

Make a key pair used only for this home:

```bash
ssh-keygen -t ed25519 -N '' -f ~/.charter/home_ed25519
```

Give the example only the public-key file, `~/.charter/home_ed25519.pub`. It refuses a path whose name
does not end in `.pub` without opening it, and it never reads a private key. The key is passed to
`charter_rent_home` by the code, not by the model. `charter-mcp` does Charter's own public-key check
before any payment.

## Fund the wallet

`charter-mcp` holds its own Base wallet key and pays Charter in USDC on Base. This example never makes
a wallet: it starts `charter-mcp` with `CHARTER_MCP_NO_NEW_KEY=1`. For a paid run it needs
`CHARTER_MCP_KEY_FILE` set to the absolute path of an existing key file outside this repository. The
file holds one private key, `0x` and 64 hex digits, mode 600.

Check the wallet's address and USDC balance (free, pays nothing):

```bash
CHARTER_MCP_KEY_FILE=$HOME/.charter/payer.key CHARTER_MCP_NO_NEW_KEY=1 npx -y charter-mcp@0.10.0 wallet
```

Send USDC on Base to the address it prints. No ETH is needed. Check the price of an interval before
running (free):

```bash
npx -y charter-mcp@0.10.0 offers
```

A run needs two intervals. At 0.012 USDC an interval that is 0.024 USDC, so 0.05 USDC is enough. Keep
only what you mean to spend in this wallet: its key is a plain file on your machine. Independent
operators run Charter's hosts, and a home's operator can read its disk. Send secrets to the home with
`scp`, not through Charter.

## Spend caps

The example's code enforces its own limits before any paid call. You cannot raise them:

- **At most 2 paid calls a run**: one `charter_rent_home` and one `charter_extend` with `hours: 1`.
  If the model asks to rent again, or to extend by more than one hour, the call is refused without
  reaching `charter-mcp`.
- **At most 0.02 USDC per interval.** If no home offer is at or under that price, the run stops
  before any paid call. `charter-mcp` is also started with `CHARTER_MAX_USDC_PER_HOUR` set to the
  lower of 0.02 and your own value, so `charter-mcp` cannot pick a dearer host either. An offer
  whose interval is shorter than an hour is refused the same way while it is affordable: at the
  same per-interval price it costs more per hour than the cap, and `charter-mcp` picks the host.
- **The run must fit.** Before the agent starts, the code reads `charter_wallet`. It refuses to start
  if paid tools are off, if the USDC balance is below two intervals, or if what is left of
  `charter-mcp`'s day cap (`CHARTER_MAX_USDC_PER_DAY`, default 0.50) is below two intervals. This
  check stops the run before the rent, so a run never ends with one interval paid and no room for the
  extension.

`charter-mcp`'s own caps still apply on top: `CHARTER_MAX_USDC_PER_HOUR` (default 0.02) and
`CHARTER_MAX_USDC_PER_DAY` (default 0.50). Its other settings pass through unchanged:
`CHARTER_MCP_KEY_FILE`, `CHARTER_MCP_SPEND_FILE`, `CHARTER_BASE_RPC` and `CHARTER_DOOR_URL`, plus
the proxy and CA variables listed above. `CHARTER_BASE_RPC` (default `https://mainnet.base.org`) is
also where the example reads the two transaction receipts after a paid run.

## Dry run

`--dry-run` does everything up to the first paid call. It reads the offers and the wallet, checks the
caps and starts the agent. When the model asks for `charter_rent_home`, it stops and prints what it
would have paid for. A dry run needs no key file and no USDC. It still calls the model.

```bash
export DEEPSEEK_API_KEY=...
export CHARTER_MCP_KEY_FILE=$HOME/.charter/payer.key
npm run rent -- --ssh-public-key-file ~/.charter/home_ed25519.pub --dry-run
```

It prints the offer it would rent and its `usdcPerInterval` (the home's tick price), the wallet's
address and balance, and the paid call it stopped before.

## Run

> This spends real USDC from the `charter-mcp` wallet: two intervals.

```bash
export DEEPSEEK_API_KEY=...
export CHARTER_MCP_KEY_FILE=$HOME/.charter/payer.key
npm run rent -- --ssh-public-key-file ~/.charter/home_ed25519.pub
```

The first `charter_lease` read happens right after renting. If the SSH address is not published yet,
the example waits 60 seconds between reads, for up to 600 seconds. `--poll-interval-seconds` and
`--poll-timeout-seconds` change that. If the address never appears, the run stops after the
already-paid first interval and does not pay for the extension.

After the extend it reads the lease again (free) until the door has counted the extend and shows
`paidIntervals: 2`, every 2 seconds for up to 60 seconds; only then does it take `paidThrough` from
the lease. It then reads both transaction receipts from Base (a free `eth_getTransactionReceipt`)
and prints exactly these fields:

```
leaseId:       0123456789abcdef0123456789abcdef
open tx:       0x…  https://basescan.org/tx/0x…
extend tx:     0x…  https://basescan.org/tx/0x…
USDC paid:     0.024
paidThrough:   2026-12-14T14:00:00Z
ssh:           Plain SSH: ssh -p 22000 tenant@192.0.2.10
receipt check: open status 0x1, extend status 0x1, paidIntervals: 2 -> ok
```

If either status is not `0x1` or `paidIntervals` is not 2, it exits 1. If the lease still shows
fewer than 2 paid intervals after 60 seconds, it says so and exits 1, but still prints the lease and
both transaction hashes. It writes the same fields to
`evidence/last-run.json` (`leaseId`, `openTx`, `openTxUrl`, `extendTx`, `extendTxUrl`, `usdcPaid`,
`paidThrough`, `ssh`, `receiptCheck`), which git ignores; `--evidence-file` changes the
path. If a run stops after the rent, the file still records what was paid, marked
`"complete": false`.

Exit codes are fixed. `0` means success and a passing receipt check. `2` means a usage or configuration error, such as a missing
key file, a key file inside the repository, a non-`.pub` key path or no model key; nothing is started.
`1` means a refusal or a runtime failure.

## Free and paid tools

| Tool | Cost in this example | Who calls it |
| --- | --- | --- |
| `charter_offers` | free | the code, before the agent; the model may also read it |
| `charter_wallet` | free | the code, before the agent |
| `charter_rent_home` | one interval | the model, once |
| `charter_lease` | free | the model, until the SSH address shows; the code, after the extend until it shows both intervals |
| `charter_extend` | one interval | the model, once, `hours: 1` |

The model is shown only `charter_offers`, `charter_rent_home`, `charter_lease` and `charter_extend`:
`charter-mcp`'s tool list is filtered to those four (`MODEL_TOOLS` in `src/charter-agent.ts`), so
tools such as `charter_run_python` or `charter_fetch_pages` never reach it. Their descriptions come
from `charter-mcp`.

## Stop paying

The example runs once: it has no renewal loop, and it pays nothing after it exits. The home runs until
`paidThrough`, then closes. A home that has paid under 24 hours in all, as this one has, keeps its disk
for 1 day (`home.shortRetentionDays` in the offer); a longer stay keeps it for 7. The same SSH keys
open it again until then.

Stopping the local process prevents any later call. It cannot undo a payment that has already settled,
and Charter refunds nothing. If you stop the process while a paid call is in flight, check the lease
and the wallet before assuming nothing was charged. To keep a home running longer, call
`charter_extend` again before `paidThrough`. To stop paying, do not call it.

## Tests

The tests run the example's real AI SDK tool loop and MCP client against a fake `charter-mcp` over
stdio (`test/fake-charter-mcp.ts`). It answers like the door would. A scripted mock model
(`MockLanguageModelV4` from `ai/test`) plays the agent. The tests use no network, make no payment and
need no key:

```bash
npm test
npm run typecheck
```

They cover:

- the rent → lease → extend order, the printed evidence fields and `evidence/last-run.json`;
- the receipt check (a reverted transaction exits 1);
- re-reading the lease after the extend until the door counts it, and a clear exit 1 that still
  prints both transaction hashes when it never does;
- `charter-mcp` pinned to exactly 0.10.0, in the code and in this README;
- the model shown only the four allowed tools;
- the environment `charter-mcp` gets: tick cap, no new key, and `OPENAI_API_KEY`,
  `DEEPSEEK_API_KEY`, `ANTHROPIC_API_KEY` and `AWS_SECRET_ACCESS_KEY` stripped;
- a refused `charter_offers` stopping the run before any paid call;
- refusals before any paid call for a tick price over 0.02, a day cap too small for two intervals,
  and a wallet with no key;
- a greedy model held to one rent and one one-hour extend;
- lease polling, and the stop when the SSH address never appears;
- a refused rent;
- `--dry-run`;
- the exit-code-2 checks.

## License

MIT. See [`../LICENSE`](../LICENSE).
