# OpenAI Agents SDK: an agent that rents from Charter

`rent.mjs` is a small agent built on the [OpenAI Agents SDK](https://openai.github.io/openai-agents-js/) (`@openai/agents`) that rents a Linux home on [Charter](https://charterhome.dev/agents) and pays for it itself, through the [`charter-mcp`](../../mcp/README.md) server it starts. No account, no API key for Charter: the server holds a wallet key on your machine and signs a USDC payment on Base only when a tool you asked for needs one.

In one run the agent makes exactly three tool calls:

1. `charter_rent_home` with your SSH public key (paid: one interval, the host's hourly price).
2. `charter_lease` with the new lease id (free) to read the lease's SSH address, and quotes its `how` line so you can log in.
3. `charter_extend` with that lease id and `hours: 1` (paid: one more hour).

It then reports the lease id, the `ssh` line, and from each paid answer the USDC spent and the Base transaction hash.

```bash
$ node integrations/openai-agents/rent.mjs

[charter_rent_home] {"leaseId":"<32 hex>","offerId":"...","paidUsdc":"0.01","paidThrough":"...","tx":"0x…"}
[charter_lease] {"lease":{"leaseId":"<32 hex>","state":"running","ssh":{"host":"…","port":22,"user":"tenant","how":"Plain SSH: ssh -p 22 tenant@…"}}}
[charter_extend] {"leaseId":"<32 hex>","hoursPaid":1,"paidUsdc":"0.01","paidThrough":"...","txs":["0x…"]}

Your home is open. Log in with: ssh -p 22 tenant@…
```

## Install

Node 22 or newer.

Inside this repository, nothing to install beyond the root dependencies, which already include `@openai/agents`:

```bash
npm install
node integrations/openai-agents/rent.mjs
```

In your own project:

```bash
npm install @openai/agents
```

and copy `rent.mjs` next to your code. The agent starts `charter-mcp` with `npx -y charter-mcp`, so the first paid run downloads it; set `CHARTER_MCP` to override the command (see below).

The model is whatever you pass to `buildAgent`: by default the SDK's default model, which reads `OPENAI_API_KEY`. That key pays the model, not Charter.

## Fund the wallet

The first run of `charter-mcp` makes a wallet key at `~/.charter/mcp.key` (mode 600). It never leaves the machine, and nothing in this integration ever reads it.

1. Run the agent once with the prompt `Call charter_wallet and show me the address` (the model still needs `OPENAI_API_KEY`; nothing is paid).
2. Send USDC on Base (chain id 8453, token `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`) to that address. No ETH is needed: Charter's facilitator submits each transfer.
3. Run the example. Each hour costs the host's price (`usdcPerInterval` in `charter_offers`); under the default caps below anything dearer than 0.02 USDC an hour is refused.

Until the wallet is funded the free tools work and the paid ones answer with the reason, most often that the wallet holds too little USDC on Base (`charter_wallet` shows the balance). A transfer of USDC the wallet does not hold cannot settle, so it costs nothing.

## Spend caps

Three layers bound what one run can spend, and the first two are on the machine, not in the prompt:

| layer | where | default |
| --- | --- | --- |
| `CHARTER_MAX_USDC_PER_HOUR` | `charter-mcp`: a dearer interval is never signed | `0.02` USDC |
| `CHARTER_MAX_USDC_PER_DAY` | `charter-mcp`: the most one UTC day may cost, counted in `~/.charter/mcp-spend.json` under a lock, so a restart changes nothing | `0.50` USDC |
| `CHARTER_MAX_EXTEND_HOURS` | this agent: a tool input guardrail refuses any `charter_extend` above it before the tool, and any payment, runs | `1` |

On top of these, the run is limited to 8 model turns, which is enough for the three calls and the final answer, and the agent is told never to rent a second home. To lower a cap for one run:

```bash
CHARTER_MAX_USDC_PER_DAY=0.05 CHARTER_MAX_EXTEND_HOURS=1 node integrations/openai-agents/rent.mjs
```

## Free and paid tools

The agent exposes five of `charter-mcp`'s tools, through `toolFilter`, and nothing else:

| tool | cost | used for |
| --- | --- | --- |
| `charter_offers` | free | the machines on sale now, with price, size and images |
| `charter_wallet` | free | the wallet address, its USDC balance, the caps, today's spend |
| `charter_rent_home` | one interval | opening the home with your SSH public key |
| `charter_lease` | free | the lease's state, time paid for, and SSH address |
| `charter_extend` | one interval each | paying the next hours of a running lease |

A free tool never signs anything. A paid tool signs only an `exact` USDC transfer on Base, to the payee Charter's door names at `GET /v1/door`, after the door has answered 402 with that amount; the test below asserts that a door that asks for nothing gets no signature at all.

## How to stop paying

Nothing here is recurring. A home is paid up to its `paidThrough` time and then stops; no tool renews it on its own, and the process ends after one run.

- **Stop after this run:** do nothing. The lease runs out at `paidThrough` (one or two hours).
- **Keep the home, stop extending:** ask the agent for the first two steps only (`Rent me a home and show me the ssh line, do not extend`), or set `CHARTER_MAX_EXTEND_HOURS=0`, which makes every extend refused.
- **Make paying impossible on this machine:** delete `~/.charter/mcp.key` (keep a copy if the wallet has USDC you want back), or run with `CHARTER_MCP_NO_NEW_KEY=1` and no key file: the free tools work, the paid ones stay off.
- **See what was spent:** ask for `charter_wallet`, or read `~/.charter/mcp-spend.json`.

## Settings

| variable | default | meaning |
| --- | --- | --- |
| `OPENAI_API_KEY` | | the model's key; pays the model, never Charter |
| `CHARTER_SSH_PUBKEY` | first usable line in `~/.ssh/*.pub` | the public key the home is opened with (the public key only; a private key is never read) |
| `CHARTER_MCP` | `npx -y charter-mcp` | how to start the server. Use `node --import tsx mcp/src/main.ts` to run the server in this repository |
| `CHARTER_MAX_EXTEND_HOURS` | `1` | the most this agent may extend by, per call |
| `CHARTER_MAX_USDC_PER_HOUR`, `CHARTER_MAX_USDC_PER_DAY` | `0.02`, `0.50` | `charter-mcp`'s caps |
| `CHARTER_MCP_KEY_FILE`, `CHARTER_MCP_SPEND_FILE`, `CHARTER_MCP_NO_NEW_KEY`, `CHARTER_DOOR_URL`, `CHARTER_BASE_RPC` | | `charter-mcp`'s other settings, passed through unchanged |

The server is started with a filtered environment: `PATH`, `HOME`, the locale, and `CHARTER_*`, `npm_*`, `NODE_*` only. Nothing else from your shell reaches it.

## Test

```bash
node --test --import tsx integrations/openai-agents/rent.test.mjs
```

No network and no payment: the server is pointed at an in-memory door on `127.0.0.1` and at a throwaway wallet key with 0 USDC, and the model is a script that asks for the three calls in order. The test checks the order of the tools, the `ssh` line the agent quotes, that exactly one tick was bought, and that no request to the door carried a payment or authorization header. A second test asks for a 3-hour extend and checks the guardrail refuses it before the tool runs. `npm test` at the root runs it with the rest.

## License

MIT, like the rest of `integrations/` (see [`../LICENSE`](../LICENSE)).
